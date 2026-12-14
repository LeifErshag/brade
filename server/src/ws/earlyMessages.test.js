// Messages a client sends right after its socket opens, while the server is
// still connecting it to the room (issue #288). ws drops messages that have
// no listener, so the server listens from the start, holds these messages
// until the connection has registered, then handles them in order. The
// queue is capped, and dropped when the connect does not register.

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

const { handleConnection, rooms, userConnections, inFlightConnections, MAX_EARLY_MESSAGES, MAX_EARLY_BYTES } =
  await import("./server.js");
const { handleMessage } = await import("./handlers.js");
const { signAccessToken } = await import("../auth/tokens.js");

const ROOM_ID = "ABCD1234";
const WHITE   = "11111111-1111-1111-1111-111111111111";
const BLACK   = "22222222-2222-2222-2222-222222222222";

const room = {
  roomId:    ROOM_ID,
  players:   { white: WHITE, black: BLACK },
  status:    "playing",
  gameState: { turn: "white", phase: "rolling", rollCount: 3 },
};

function fakeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.send  = jest.fn();
  ws.close = jest.fn();
  return ws;
}

const fakeReq = () => ({ url: `/ws?token=${signAccessToken(WHITE)}&room=${ROOM_ID}` });

// The room read the connect awaits, resolved by the test, so messages can
// arrive while the connect is still waiting for it.
function deferredRoomRead() {
  let resolve, reject;
  const read = new Promise((res, rej) => { resolve = res; reject = rej; });
  redisGet.mockImplementationOnce(() => read);
  return { resolve, reject };
}

// What the client sends, as ws hands it to the listener (a Buffer).
function emit(ws, msg) {
  ws.emit("message", Buffer.from(typeof msg === "string" ? msg : JSON.stringify(msg)));
}

const handled = () => handleMessage.mock.calls.map(([args]) => args.msg);

let warnSpy, logSpy;
beforeEach(() => {
  redisGet.mockReset();
  handleMessage.mockClear();
  rooms.clear();
  userConnections.clear();
  inFlightConnections.clear();
  jest.spyOn(console, "error").mockImplementation(() => {});
  logSpy  = jest.spyOn(console, "log").mockImplementation(() => {});
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test("a message sent right after the socket opens is handled once the connection is ready", async () => {
  const read = deferredRoomRead();
  const ws = fakeWs();
  const connecting = handleConnection(ws, fakeReq());

  // The client rolls at once, before the server has read the room.
  emit(ws, { type: "ROLL", rollCount: 3 });
  expect(handleMessage).not.toHaveBeenCalled();

  read.resolve(JSON.stringify(room));
  await connecting;

  expect(handleMessage).toHaveBeenCalledTimes(1);
  expect(handleMessage).toHaveBeenCalledWith({
    msg: { type: "ROLL", rollCount: 3 }, userId: WHITE, roomId: ROOM_ID, ws,
  });
  // The client got its first ROOM_STATE before the message was handed on.
  const firstState = ws.send.mock.calls.findIndex(([s]) => JSON.parse(s).type === "ROOM_STATE");
  expect(firstState).toBe(0);
  expect(ws.send.mock.invocationCallOrder[0]).toBeLessThan(handleMessage.mock.invocationCallOrder[0]);
});

test("early messages are handled in the order sent, before later ones", async () => {
  const read = deferredRoomRead();
  const ws = fakeWs();
  const connecting = handleConnection(ws, fakeReq());

  emit(ws, { type: "PLAYER_READY", n: 1 });
  emit(ws, "not json");           // skipped, as after registration
  emit(ws, { type: "ROLL", n: 2 });
  read.resolve(JSON.stringify(room));
  await connecting;
  emit(ws, { type: "MOVE", n: 3 });

  expect(handled()).toEqual([
    { type: "PLAYER_READY", n: 1 },
    { type: "ROLL", n: 2 },
    { type: "MOVE", n: 3 },
  ]);
});

test("a message sent after registration is handled at once", async () => {
  redisGet.mockResolvedValue(JSON.stringify(room));
  const ws = fakeWs();
  await handleConnection(ws, fakeReq());

  emit(ws, { type: "ROLL" });
  expect(handled()).toEqual([{ type: "ROLL" }]);
  expect(ws.listenerCount("message")).toBe(1);
});

test("a handler error is still logged and answered with an ERROR", async () => {
  handleMessage.mockRejectedValueOnce(new Error("boom"));
  const read = deferredRoomRead();
  const ws = fakeWs();
  const connecting = handleConnection(ws, fakeReq());
  emit(ws, { type: "ROLL" });
  read.resolve(JSON.stringify(room));
  await connecting;
  await new Promise((resolve) => setImmediate(resolve));

  expect(ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ERROR", message: "Server error" }));
});

describe("the queue is bounded", () => {
  test(`at ${MAX_EARLY_MESSAGES} messages; the rest are dropped and logged once`, async () => {
    const read = deferredRoomRead();
    const ws = fakeWs();
    const connecting = handleConnection(ws, fakeReq());

    for (let i = 0; i < MAX_EARLY_MESSAGES + 5; i++) emit(ws, { type: "PING", i });
    read.resolve(JSON.stringify(room));
    await connecting;

    expect(handled()).toHaveLength(MAX_EARLY_MESSAGES);
    expect(handled().map((m) => m.i)).toEqual([...Array(MAX_EARLY_MESSAGES).keys()]);
    const fullWarnings = warnSpy.mock.calls.filter(([line]) => line.includes("queue full"));
    expect(fullWarnings).toHaveLength(1);
    expect(fullWarnings[0][0]).toContain(WHITE);
    expect(fullWarnings[0][0]).toContain(ROOM_ID);

    // Once registered, messages are no longer capped.
    for (let i = 0; i < 5; i++) emit(ws, { type: "MOVE", i });
    expect(handled()).toHaveLength(MAX_EARLY_MESSAGES + 5);
  });

  test(`at ${MAX_EARLY_BYTES} bytes`, async () => {
    const read = deferredRoomRead();
    const ws = fakeWs();
    const connecting = handleConnection(ws, fakeReq());

    emit(ws, { type: "ROLL" });
    emit(ws, { type: "CHAT", text: "x".repeat(MAX_EARLY_BYTES) }); // too big: dropped
    emit(ws, { type: "MOVE" });                                     // still fits
    read.resolve(JSON.stringify(room));
    await connecting;

    expect(handled()).toEqual([{ type: "ROLL" }, { type: "MOVE" }]);
    expect(warnSpy.mock.calls.some(([line]) => line.includes("queue full"))).toBe(true);
  });
});

describe("the queue is dropped when the connect does not register", () => {
  test("room not found", async () => {
    const read = deferredRoomRead();
    const ws = fakeWs();
    const connecting = handleConnection(ws, fakeReq());
    emit(ws, { type: "ROLL" });
    read.resolve(null);
    await connecting;

    expect(ws.close).toHaveBeenCalledWith(4003, "Room not found");
    expect(handleMessage).not.toHaveBeenCalled();
    expect(ws.listenerCount("message")).toBe(0);
    expect(logSpy.mock.calls.some(([line]) => line.includes("WS early messages dropped"))).toBe(true);
  });

  test("the connect fails", async () => {
    const read = deferredRoomRead();
    const ws = fakeWs();
    const connecting = handleConnection(ws, fakeReq());
    emit(ws, { type: "ROLL" });
    read.reject(new Error("redis down"));
    await expect(connecting).rejects.toThrow("redis down");

    expect(handleMessage).not.toHaveBeenCalled();
    expect(ws.listenerCount("message")).toBe(0);
  });

  test("the socket closes meanwhile", async () => {
    const read = deferredRoomRead();
    const ws = fakeWs();
    const connecting = handleConnection(ws, fakeReq());
    emit(ws, { type: "ROLL" });
    ws.readyState = 3;
    ws.emit("close");
    read.resolve(JSON.stringify(room));
    await connecting;

    expect(handleMessage).not.toHaveBeenCalled();
    expect(ws.listenerCount("message")).toBe(0);
    expect(rooms.has(ROOM_ID)).toBe(false);
  });
});
