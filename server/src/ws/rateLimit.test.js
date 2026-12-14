// Per-connection WebSocket message rate limit (issue #292). Every message a
// client sends passes a token bucket before it is handled. Normal play never
// reaches the limit; messages over it are dropped and logged once per burst,
// and a client that keeps flooding is closed with 1008. Also: a socket that
// closes while its connect is still waiting frees its early-message queue at
// once, not when the connect settles.

import { jest } from "@jest/globals";
import { EventEmitter } from "events";

const redisGet = jest.fn();
jest.unstable_mockModule("../db/redis.js", () => ({
  getRedis: () => ({ get: redisGet, expire: async () => 1, set: async () => "OK" }),
  keys: { room: (id) => `room:${id}` },
  TTL:  { room: 86400 },
}));
jest.unstable_mockModule("../db/postgres.js", () => ({
  query: jest.fn(async () => ({ rows: [] })),
}));
jest.unstable_mockModule("./handlers.js", () => ({
  DISCONNECT_FORFEIT_MS:     60_000,
  handleMessage:             jest.fn(async () => {}),
  scheduleDisconnectForfeit: jest.fn(),
  cancelDisconnectForfeit:   jest.fn(),
  triggerAiTurn:             jest.fn(),
}));

process.env.JWT_ACCESS_SECRET = "test-access-secret";

const {
  handleConnection, rooms, userConnections, inFlightConnections,
  WS_RATE_BURST, WS_RATE_PER_SEC, WS_FLOOD_QUIET_MS, WS_FLOOD_CLOSE_DROPS,
} = await import("./server.js");
const { handleMessage } = await import("./handlers.js");
const { signAccessToken } = await import("../auth/tokens.js");

const ROOM_ID = "RATE1234";
const WHITE   = "11111111-1111-1111-1111-111111111111";
const BLACK   = "22222222-2222-2222-2222-222222222222";

const room = {
  roomId:    ROOM_ID,
  players:   { white: WHITE, black: BLACK },
  status:    "playing",
  isAi:      false,
  gameState: { turn: "black", phase: "moving", rollCount: 3 },
};

// Like ws: close() starts the closing handshake (readyState CLOSING); the
// "close" event comes later, when the test emits it.
function fakeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.send  = jest.fn();
  ws.close = jest.fn(() => { ws.readyState = 2; });
  return ws;
}

const fakeReq = () => ({ url: `/ws?token=${signAccessToken(WHITE)}&room=${ROOM_ID}` });

function emit(ws, msg) {
  ws.emit("message", Buffer.from(JSON.stringify(msg)));
}

// The test's clock: Date.now() returns `now`, moved on by advance(ms).
let now;
const advance = (ms) => { now += ms; };

const handledCount = () => handleMessage.mock.calls.length;
const lines = (spy, text) => spy.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(text));
const rateWarnings  = () => lines(warnSpy, "WS messages dropped: rate limit");
const floodWarnings = () => lines(warnSpy, "WS closed: message flood");

// The room read the connect awaits, resolved by the test (returns resolve),
// so messages can arrive and the socket close while the connect still waits.
// The connect holds the room's lock while it waits, so afterEach also
// resolves every such read: a test that fails before resolving its own would
// otherwise leave the lock held, and the next test's connect would hang.
let pendingReads = [];
function deferredRoomRead() {
  let resolve;
  const read = new Promise((res) => { resolve = res; });
  redisGet.mockImplementationOnce(() => read);
  pendingReads.push(resolve);
  return resolve;
}

// handleConnection, with its promise kept so afterEach can wait for it.
let connects = [];
function connect(ws) {
  const connecting = handleConnection(ws, fakeReq());
  connects.push(connecting);
  return connecting;
}

async function connected() {
  redisGet.mockResolvedValue(JSON.stringify(room));
  const ws = fakeWs();
  await connect(ws);
  return ws;
}

let warnSpy, logSpy;
beforeEach(() => {
  now = 1_700_000_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  redisGet.mockReset();
  handleMessage.mockClear();
  rooms.clear();
  userConnections.clear();
  inFlightConnections.clear();
  jest.spyOn(console, "error").mockImplementation(() => {});
  logSpy  = jest.spyOn(console, "log").mockImplementation(() => {});
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  // A read already resolved by its test is not changed by this; one still
  // pending is answered with "room not found", which ends its connect.
  for (const resolve of pendingReads) resolve(null);
  await Promise.allSettled(connects);
  pendingReads = [];
  connects = [];
  jest.restoreAllMocks();
});

describe("normal play never reaches the limit", () => {
  test("a whole match against the AI, clicking as fast as a person can", async () => {
    const ws = await connected();
    let sent = 0;
    const send = (msg) => { emit(ws, msg); sent += 1; };

    // Seven games of 60 turns each. The human rolls (Space) the moment the
    // AI's reply arrives, and plays four MOVEs (doubles every turn), each two
    // clicks at 8 clicks a second. The AI answers at once, so the next turn
    // starts right after. Between games: "play again" against the AI.
    for (let game = 0; game < 7; game++) {
      for (let turn = 0; turn < 60; turn++) {
        send({ type: "ROLL", rollCount: turn * 2 });
        for (let m = 0; m < 4; m++) {
          advance(250);
          send({ type: "MOVE", from: 1, to: 5, die: 4 });
        }
        advance(100);
      }
      advance(300);
      send({ type: "REMATCH" });
      advance(500);
    }

    expect(handledCount()).toBe(sent);
    expect(rateWarnings()).toHaveLength(0);
    expect(ws.close).not.toHaveBeenCalled();
  });

  test("a whole turn sent at once, every turn, for half an hour", async () => {
    const ws = await connected();
    let sent = 0;
    // ROLL and four MOVEs in the same millisecond (faster than any click),
    // with the opponent's turn taking one second.
    for (let turn = 0; turn < 1800; turn++) {
      emit(ws, { type: "ROLL" }); sent += 1;
      for (let m = 0; m < 4; m++) { emit(ws, { type: "MOVE", from: 1, to: 5, die: 4 }); sent += 1; }
      advance(1000);
    }

    expect(handledCount()).toBe(sent);
    expect(rateWarnings()).toHaveLength(0);
  });

  test(`a burst of ${WS_RATE_BURST} messages at once, e.g. a full early queue plus clicks`, async () => {
    const ws = await connected();
    for (let i = 0; i < WS_RATE_BURST; i++) emit(ws, { type: "MOVE", i });
    expect(handledCount()).toBe(WS_RATE_BURST);
    expect(rateWarnings()).toHaveLength(0);

    // The bucket refills: a second later there is room for another second's worth.
    advance(1000);
    for (let i = 0; i < WS_RATE_PER_SEC; i++) emit(ws, { type: "MOVE", i });
    expect(handledCount()).toBe(WS_RATE_BURST + WS_RATE_PER_SEC);
    expect(rateWarnings()).toHaveLength(0);
  });
});

describe("a flood", () => {
  test("is dropped and logged once per burst, with userId and roomId", async () => {
    const ws = await connected();

    for (let i = 0; i < WS_RATE_BURST + 20; i++) emit(ws, { type: "PLAYER_READY", i });
    expect(handledCount()).toBe(WS_RATE_BURST);
    expect(handleMessage.mock.calls.map(([args]) => args.msg.i)).toEqual([...Array(WS_RATE_BURST).keys()]);
    expect(rateWarnings()).toHaveLength(1);
    expect(rateWarnings()[0]).toContain(WHITE);
    expect(rateWarnings()[0]).toContain(ROOM_ID);

    // Still the same burst: a second later, a second's worth gets through
    // and the rest is dropped without another warning.
    advance(1000);
    for (let i = 0; i < WS_RATE_PER_SEC + 10; i++) emit(ws, { type: "PLAYER_READY" });
    expect(handledCount()).toBe(WS_RATE_BURST + WS_RATE_PER_SEC);
    expect(rateWarnings()).toHaveLength(1);

    // After a quiet spell with nothing dropped, the next flood is a new burst.
    advance(WS_FLOOD_QUIET_MS);
    for (let i = 0; i < WS_RATE_BURST + 1; i++) emit(ws, { type: "PLAYER_READY" });
    expect(handledCount()).toBe(2 * WS_RATE_BURST + WS_RATE_PER_SEC);
    expect(rateWarnings()).toHaveLength(2);
    expect(ws.close).not.toHaveBeenCalled();
  });

  test("that keeps on is closed with 1008, once, and nothing after it is handled", async () => {
    const ws = await connected();

    for (let i = 0; i < WS_RATE_BURST + WS_FLOOD_CLOSE_DROPS - 1; i++) emit(ws, { type: "ROLL" });
    expect(ws.close).not.toHaveBeenCalled();
    emit(ws, { type: "ROLL" });
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalledWith(1008, "Too many messages");
    expect(floodWarnings()).toHaveLength(1);
    expect(floodWarnings()[0]).toContain(WHITE);
    expect(floodWarnings()[0]).toContain(ROOM_ID);
    expect(rateWarnings()).toHaveLength(1);

    // Messages still in flight while the socket closes are ignored, even
    // once the bucket has refilled.
    advance(60_000);
    for (let i = 0; i < 50; i++) emit(ws, { type: "ROLL" });
    expect(handledCount()).toBe(WS_RATE_BURST);
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(rateWarnings()).toHaveLength(1);
  });

  test("at twice the allowed rate is closed after about ten seconds", async () => {
    const ws = await connected();
    const perSec = 2 * WS_RATE_PER_SEC;
    let closedAt = null;
    for (let ms = 0; ms <= 60_000 && closedAt === null; ms += 1000 / perSec) {
      emit(ws, { type: "ROLL" });
      if (ws.close.mock.calls.length > 0) closedAt = ms;
      advance(1000 / perSec);
    }
    // The first WS_RATE_BURST go through, then half of every second's worth
    // is dropped until WS_FLOOD_CLOSE_DROPS have been.
    expect(closedAt).toBeGreaterThan(5_000);
    expect(closedAt).toBeLessThan(20_000);
    expect(ws.close).toHaveBeenCalledWith(1008, "Too many messages");
    expect(rateWarnings()).toHaveLength(1);
  });

  test("before the connection has registered is limited too, and frees the queue", async () => {
    const resolveRead = deferredRoomRead();
    const ws = fakeWs();
    const connecting = connect(ws);

    for (let i = 0; i < WS_RATE_BURST + WS_FLOOD_CLOSE_DROPS; i++) emit(ws, { type: "ROLL" });
    expect(ws.close).toHaveBeenCalledWith(1008, "Too many messages");
    expect(ws.listenerCount("message")).toBe(0);
    expect(lines(logSpy, "WS early messages dropped")).toHaveLength(1);

    resolveRead(JSON.stringify(room));
    await connecting;
    expect(handleMessage).not.toHaveBeenCalled();
    expect(rooms.has(ROOM_ID)).toBe(false);
  });
});

test("a socket that closes while its connect waits frees its early queue at once", async () => {
  const resolveRead = deferredRoomRead();
  const ws = fakeWs();
  const connecting = connect(ws);

  emit(ws, { type: "ROLL" });
  emit(ws, { type: "REMATCH" });
  ws.readyState = 3;
  ws.emit("close", 1001);

  // Freed before the connect settles: the queue is gone and nothing listens.
  expect(ws.listenerCount("message")).toBe(0);
  expect(ws.listenerCount("close")).toBe(0);
  const dropped = lines(logSpy, "WS early messages dropped");
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).toContain(WHITE);
  expect(dropped[0]).toContain(ROOM_ID);

  resolveRead(JSON.stringify(room));
  await connecting;
  expect(handleMessage).not.toHaveBeenCalled();
  expect(rooms.has(ROOM_ID)).toBe(false);
  // Not logged a second time when the connect settles.
  expect(lines(logSpy, "WS early messages dropped")).toHaveLength(1);
});
