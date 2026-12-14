// Per-user WebSocket connection limits (issue #296). A user may hold at most
// WS_MAX_CONNECTIONS_PER_USER open sockets and start WS_CONNECT_BURST
// connects at once (then WS_CONNECT_PER_SEC). A connect over either limit is
// closed with 1008 before any Redis or Postgres work. The count is given back
// on every way a socket can end, so a user is never locked out. Also: the
// token buckets survive the clock stepping backwards.
//
// The first part drives handleConnection with fake sockets and a fake clock;
// the last part uses a real http + ws server on a random local port, to show
// that ws really fires "close" for each way a socket ends.

import { jest } from "@jest/globals";
import { EventEmitter } from "events";
import http from "http";
import WebSocket from "ws";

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
  handleConnection, initWebSocketServer, rooms, userConnections, inFlightConnections,
  openConnectionCount, userLimitCount, resetUserLimits,
  WS_MAX_CONNECTIONS_PER_USER, WS_CONNECT_BURST, WS_CONNECT_PER_SEC, WS_REFUSAL_LOG_MS, WS_RATE_BURST,
} = await import("./server.js");
const { handleMessage } = await import("./handlers.js");
const { query } = await import("../db/postgres.js");
const { pendingRoomLockCount } = await import("./roomLock.js");
const { signAccessToken, signGuestToken } = await import("../auth/tokens.js");

const ROOMS = ["CONN0001", "CONN0002", "CONN0003", "CONN0004", "CONN0005"];
const WHITE = "11111111-1111-1111-1111-111111111111";
const BLACK = "22222222-2222-2222-2222-222222222222";
const GUEST = "33333333-3333-3333-3333-333333333333";

const roomState = (roomId) => JSON.stringify({
  roomId,
  players:   { white: WHITE, black: BLACK },
  status:    "playing",
  isAi:      false,
  gameState: { turn: "white", phase: "rolling" },
});

let warnSpy;
const lines = (spy, text) => spy.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(text));
const refusals = () => lines(warnSpy, "WS rejected: too many");

// The room read a connect awaits, resolved by the test (returns resolve).
// The connect holds the room's lock while it waits, so afterEach also
// resolves every such read: a test that fails or times out before resolving
// its own would otherwise leave the lock held, and the next test's connect
// to that room would queue behind it and time out too.
let pendingReads = [];
function deferredRoomRead() {
  let resolve;
  const read = new Promise((res) => { resolve = res; });
  redisGet.mockImplementationOnce(() => read);
  pendingReads.push(resolve);
  return resolve;
}

// The fake-socket tests' handleConnection promises, so afterEach can wait
// for them (the real-socket tests' connects are started by the ws server).
let connects = [];
function track(connecting) {
  connects.push(connecting);
  return connecting;
}

beforeEach(() => {
  redisGet.mockReset();
  redisGet.mockImplementation(async (key) => roomState(key.slice("room:".length)));
  handleMessage.mockClear();
  query.mockClear();
  rooms.clear();
  userConnections.clear();
  inFlightConnections.clear();
  resetUserLimits();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
});
// Runs after the "with real sockets" afterEach, which closes the server.
afterEach(async () => {
  // A read already resolved by its test is not changed by this; one still
  // pending is answered with "room not found", which ends its connect.
  for (const resolve of pendingReads) resolve(null);
  pendingReads = [];
  await Promise.allSettled(connects);
  connects = [];
  // A real socket's connect may still be on its way to releasing the lock.
  for (let i = 0; i < 200 && pendingRoomLockCount() > 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  jest.restoreAllMocks();
  // A lock still held after waiting about a second is a failure.
  expect(pendingRoomLockCount()).toBe(0);
});

describe("with fake sockets", () => {
  // The test's clock: Date.now() returns `now`, moved on by advance(ms).
  let now;
  const advance = (ms) => { now += ms; };
  beforeEach(() => {
    now = 1_700_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    // A fresh record clock too (resetUserLimits read the real Date.now).
    resetUserLimits();
  });

  // Like ws: close() starts the closing handshake (readyState CLOSING); the
  // "close" event comes when the test calls closed().
  function fakeWs() {
    const ws = new EventEmitter();
    ws.readyState = 1;
    ws.send  = jest.fn();
    ws.close = jest.fn(() => { if (ws.readyState === 1) ws.readyState = 2; });
    return ws;
  }
  function closed(ws, code = 1006) {
    ws.readyState = 3;
    ws.emit("close", code);
  }

  const req = (token, roomId) => ({ url: `/ws?token=${token}&room=${roomId}` });
  const tokenOf = (userId) => signAccessToken(userId);

  async function connect(userId = WHITE, roomId = ROOMS[0], token = tokenOf(userId)) {
    const ws = fakeWs();
    await track(handleConnection(ws, req(token, roomId)));
    return ws;
  }
  const refused = (ws) => ws.close.mock.calls.some(([code]) => code === 1008);

  // Polls until check() holds, and throws after about a second of real time
  // (Date.now is the fake clock here). The deadline is well inside Jest's
  // 5 s test timeout, so a wait that never ends fails its own test. After a
  // Jest timeout the test body would go on running during later tests.
  async function until(check, ms = 1_000) {
    const end = performance.now() + ms;
    while (!check()) {
      if (performance.now() > end) throw new Error("timed out");
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  describe("normal use is never refused", () => {
    test("five tabs, each with a reload overlap and a socket left half-open by a sleep", async () => {
      // One game being played, one spectated, the tutorial, and the same
      // game open twice. Each tab: a socket the heartbeat has not yet noticed
      // is dead, the socket from before a reload whose close is still on its
      // way, and the new one.
      const sockets = [];
      for (const roomId of [ROOMS[0], ROOMS[1], ROOMS[2], ROOMS[0], ROOMS[3]]) {
        for (let i = 0; i < 3; i++) sockets.push(await connect(WHITE, roomId));
      }
      expect(sockets.filter(refused)).toHaveLength(0);
      expect(openConnectionCount(WHITE)).toBe(15);
      expect(redisGet).toHaveBeenCalledTimes(15);
      expect(refusals()).toHaveLength(0);
    });

    test("a tab reconnecting as fast as the client ever does, for ten minutes", async () => {
      // useSocket waits at least 1 s between connects (2 s after a 1008).
      // Here every connect opens and is closed by the server right away
      // (e.g. Redis down, 1011), which resets the client's backoff to 1 s.
      for (let i = 0; i < 600; i++) {
        const ws = await connect();
        expect(refused(ws)).toBe(false);
        closed(ws, 1011);
        advance(1000);
      }
      expect(refusals()).toHaveLength(0);
      expect(openConnectionCount(WHITE)).toBe(0);
    });

    test("five tabs reconnecting at once after a server restart, every minute for an hour", async () => {
      let open = [];
      for (let minute = 0; minute < 60; minute++) {
        for (const ws of open) closed(ws, 1006);
        open = [];
        for (let tab = 0; tab < 5; tab++) open.push(await connect(WHITE, ROOMS[tab]));
        expect(open.filter(refused)).toHaveLength(0);
        advance(60_000);
      }
      expect(refusals()).toHaveLength(0);
    });
  });

  describe(`socket ${WS_MAX_CONNECTIONS_PER_USER + 1}`, () => {
    test("is closed with 1008 before any Redis or Postgres work, and logged once with userId and roomId", async () => {
      for (let i = 0; i < WS_MAX_CONNECTIONS_PER_USER; i++) await connect(WHITE, ROOMS[i % ROOMS.length]);
      expect(openConnectionCount(WHITE)).toBe(WS_MAX_CONNECTIONS_PER_USER);
      const reads = redisGet.mock.calls.length;
      const queries = query.mock.calls.length;

      const ws = fakeWs();
      const connecting = track(handleConnection(ws, req(tokenOf(WHITE), ROOMS[1])));
      // Refused synchronously: nothing queued for the room, no inbox.
      expect(ws.close).toHaveBeenCalledWith(1008, "Too many connections");
      expect(redisGet).toHaveBeenCalledTimes(reads);
      expect(inFlightConnections.size).toBe(0);
      expect(ws.listenerCount("message")).toBe(0);
      await connecting;
      expect(redisGet).toHaveBeenCalledTimes(reads);
      expect(query).toHaveBeenCalledTimes(queries);
      expect(openConnectionCount(WHITE)).toBe(WS_MAX_CONNECTIONS_PER_USER);

      expect(refusals()).toHaveLength(1);
      expect(refusals()[0]).toContain("WS rejected: too many connections");
      expect(refusals()[0]).toContain(WHITE);
      expect(refusals()[0]).toContain(ROOMS[1]);
      expect(refusals()[0]).not.toMatch(/eyJ/); // no token

      // Its close does not give back a count it never took.
      closed(ws, 1008);
      expect(openConnectionCount(WHITE)).toBe(WS_MAX_CONNECTIONS_PER_USER);
    });

    test("is let in once one of the user's sockets has closed", async () => {
      const sockets = [];
      for (let i = 0; i < WS_MAX_CONNECTIONS_PER_USER; i++) sockets.push(await connect());
      expect(refused(await connect())).toBe(true);
      closed(sockets[0]);
      expect(refused(await connect())).toBe(false);
      expect(openConnectionCount(WHITE)).toBe(WS_MAX_CONNECTIONS_PER_USER);
    });

    test("refusals in a row are logged at most once per interval, with how many there were", async () => {
      for (let i = 0; i < WS_MAX_CONNECTIONS_PER_USER; i++) await connect();
      for (let i = 0; i < 50; i++) { expect(refused(await connect())).toBe(true); advance(100); }
      expect(refusals()).toHaveLength(1);
      expect(refusals()[0]).toMatch(/refused\W+1\b/);

      advance(WS_REFUSAL_LOG_MS);
      expect(refused(await connect())).toBe(true);
      expect(refusals()).toHaveLength(2);
      expect(refusals()[1]).toMatch(/refused\W+50\b/);
    });

    test("does not affect another user, e.g. a guest", async () => {
      for (let i = 0; i < WS_MAX_CONNECTIONS_PER_USER; i++) await connect();
      expect(refused(await connect())).toBe(true);
      const guest = await connect(GUEST, ROOMS[0], signGuestToken(GUEST, "Gäst"));
      expect(refused(guest)).toBe(false);
      expect(openConnectionCount(GUEST)).toBe(1);
    });
  });

  test("every way a socket ends gives its count back", async () => {
    // Registered in its room, then closed.
    closed(await connect(), 1001);
    expect(openConnectionCount(WHITE)).toBe(0);

    // Rejected after the limits: invalid room (4002) and room not found (4003).
    let ws = await connect(WHITE, "bad-room");
    expect(ws.close).toHaveBeenCalledWith(4002, "Invalid room");
    expect(openConnectionCount(WHITE)).toBe(1);
    closed(ws, 4002);
    expect(openConnectionCount(WHITE)).toBe(0);

    redisGet.mockResolvedValueOnce(null);
    ws = await connect();
    expect(ws.close).toHaveBeenCalledWith(4003, "Room not found");
    closed(ws, 4003);
    expect(openConnectionCount(WHITE)).toBe(0);

    // Closed by the client while its connect waits on the room read.
    const reads = redisGet.mock.calls.length;
    const resolveRead = deferredRoomRead();
    ws = fakeWs();
    const connecting = track(handleConnection(ws, req(tokenOf(WHITE), ROOMS[0])));
    expect(openConnectionCount(WHITE)).toBe(1);
    await until(() => redisGet.mock.calls.length > reads);
    closed(ws, 1001);
    expect(openConnectionCount(WHITE)).toBe(0);
    resolveRead(roomState(ROOMS[0]));
    await connecting;
    expect(openConnectionCount(WHITE)).toBe(0);
    expect(rooms.has(ROOMS[0])).toBe(false);

    // The connect throws (Redis down): initWebSocketServer then closes the
    // socket with 1011.
    redisGet.mockRejectedValueOnce(new Error("Redis down"));
    ws = fakeWs();
    await expect(track(handleConnection(ws, req(tokenOf(WHITE), ROOMS[0])))).rejects.toThrow("Redis down");
    closed(ws, 1011);
    expect(openConnectionCount(WHITE)).toBe(0);

    // Terminated by the heartbeat (1006).
    closed(await connect(), 1006);
    expect(openConnectionCount(WHITE)).toBe(0);

    // Nothing leaked: the user can fill the cap again.
    const sockets = [];
    for (let i = 0; i < WS_MAX_CONNECTIONS_PER_USER; i++) sockets.push(await connect());
    expect(sockets.filter(refused)).toHaveLength(0);
  });

  test("a bad token is rejected without counting against anyone", async () => {
    const ws = await connect(WHITE, ROOMS[0], "not-a-token");
    expect(ws.close).toHaveBeenCalledWith(4001, "Invalid token");
    expect(userLimitCount()).toBe(0);
  });

  describe("connect attempts", () => {
    test(`${WS_CONNECT_BURST} at once are let in; the next is refused with 1008 before any Redis work`, async () => {
      for (let i = 0; i < WS_CONNECT_BURST; i++) {
        const ws = await connect();
        expect(refused(ws)).toBe(false);
        closed(ws, 1000);
      }
      const reads = redisGet.mock.calls.length;
      const ws = await connect();
      expect(ws.close).toHaveBeenCalledWith(1008, "Too many connects");
      expect(redisGet).toHaveBeenCalledTimes(reads);
      expect(refusals()).toHaveLength(1);
      expect(refusals()[0]).toContain("WS rejected: too many connects");
      expect(refusals()[0]).toContain(WHITE);
      expect(refusals()[0]).toContain(ROOMS[0]);

      // The bucket refills at WS_CONNECT_PER_SEC.
      advance(1000 / WS_CONNECT_PER_SEC);
      expect(refused(await connect())).toBe(false);
      expect(refused(await connect())).toBe(true);
    });

    test("refused for the cap do not use up the bucket", async () => {
      const sockets = [];
      for (let i = 0; i < WS_MAX_CONNECTIONS_PER_USER; i++) sockets.push(await connect());
      for (let i = 0; i < 2 * WS_CONNECT_BURST; i++) expect(refused(await connect())).toBe(true);
      for (const ws of sockets) closed(ws);
      // What is left of the burst is still there.
      for (let i = 0; i < WS_CONNECT_BURST - WS_MAX_CONNECTIONS_PER_USER; i++) {
        const ws = await connect();
        expect(refused(ws)).toBe(false);
        closed(ws);
      }
      expect(refused(await connect())).toBe(true);
    });
  });

  test("a user's record is forgotten once they have no socket and a full bucket", async () => {
    // Last close with the bucket already full again: forgotten at once.
    const ws = await connect();
    advance(1000 / WS_CONNECT_PER_SEC);
    closed(ws);
    expect(userLimitCount()).toBe(0);

    // Last close with the bucket still refilling: kept, then swept by a
    // later connect (of anyone) once it has refilled.
    const sockets = [];
    for (let i = 0; i < 10; i++) sockets.push(await connect());
    for (const s of sockets) closed(s);
    expect(userLimitCount()).toBe(1);
    advance(60_000);
    await connect(GUEST, ROOMS[0], signGuestToken(GUEST, "Gäst"));
    expect(openConnectionCount(WHITE)).toBe(0);
    expect(userLimitCount()).toBe(1); // only the guest
  });

  describe("the clock stepping backwards", () => {
    test("does not make the message rate limit drop messages", async () => {
      const ws = await connect();
      emit(ws, { type: "ROLL" });
      advance(-60 * 60_000); // an hour back (NTP step, VM migration, resume)
      for (let i = 0; i < WS_RATE_BURST - 1; i++) emit(ws, { type: "MOVE", i });
      expect(handleMessage).toHaveBeenCalledTimes(WS_RATE_BURST);
      expect(lines(warnSpy, "WS messages dropped")).toHaveLength(0);

      // Time then goes on normally from the new reading.
      advance(1000);
      for (let i = 0; i < 5; i++) emit(ws, { type: "MOVE", i });
      expect(handleMessage).toHaveBeenCalledTimes(WS_RATE_BURST + 5);
    });

    test("and forwards does not overfill the bucket", async () => {
      const ws = await connect();
      advance(60 * 60_000);
      for (let i = 0; i < WS_RATE_BURST + 1; i++) emit(ws, { type: "MOVE", i });
      expect(handleMessage).toHaveBeenCalledTimes(WS_RATE_BURST);
    });

    test("does not lock a user out of connecting", async () => {
      closed(await connect());
      advance(-60 * 60_000);
      for (let i = 0; i < 10; i++) {
        const ws = await connect();
        expect(refused(ws)).toBe(false);
        closed(ws);
        advance(1000);
      }
      expect(refusals()).toHaveLength(0);
    });
  });

  function emit(ws, msg) {
    ws.emit("message", Buffer.from(JSON.stringify(msg)));
  }
});

describe("with real sockets", () => {
  let httpServer, wss, port, clients;

  beforeEach(async () => {
    clients = [];
    httpServer = http.createServer();
    wss = initWebSocketServer(httpServer);
    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    port = httpServer.address().port;
  });

  // In afterEach, so it runs even after a test times out. A room read the
  // test held back is answered by the top-level afterEach, which runs next.
  afterEach(async () => {
    for (const c of clients) c.terminate();
    for (const ws of wss.clients) ws.terminate();
    await new Promise((resolve) => wss.close(resolve));
    httpServer.closeAllConnections(); // also sockets still in the handshake
    await new Promise((resolve) => httpServer.close(resolve));
  });

  function open(roomId = ROOMS[0], userId = WHITE) {
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${signAccessToken(userId)}&room=${roomId}`);
    clients.push(client);
    client.on("error", () => {}); // the close code is what the tests check
    const closed = new Promise((resolve) => client.on("close", (code, reason) => resolve({ code, reason: String(reason) })));
    const opened = new Promise((resolve) => client.on("open", resolve));
    const state = new Promise((resolve) => client.on("message", (data) => {
      if (JSON.parse(data).type === "ROOM_STATE") resolve();
    }));
    return { client, closed, opened, state };
  }

  // Polls until check() holds (the server sees a close a moment after the
  // client). The deadline is well inside Jest's 5 s test timeout, so a wait
  // that never ends fails its own test; after a Jest timeout the test body
  // would go on running during later tests.
  async function until(check, ms = 1_000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const serverSockets = () => [...wss.clients];

  test(`socket ${WS_MAX_CONNECTIONS_PER_USER + 1} is closed with 1008; closing the others lets the user in again`, async () => {
    const tabs = [];
    for (let i = 0; i < WS_MAX_CONNECTIONS_PER_USER; i++) tabs.push(open(ROOMS[i % ROOMS.length]));
    await Promise.all(tabs.map((t) => t.state));
    const reads = redisGet.mock.calls.length;

    const extra = open(ROOMS[0]);
    expect(await extra.closed).toEqual({ code: 1008, reason: "Too many connections" });
    expect(redisGet).toHaveBeenCalledTimes(reads);
    expect(refusals()).toHaveLength(1);

    // Closed in different ways: by the client, by the server, and
    // terminated as the heartbeat does.
    tabs.slice(0, 7).forEach((t) => t.client.close(1001));
    tabs.slice(7, 14).forEach((t) => t.client.terminate());
    await until(() => openConnectionCount(WHITE) <= 6);
    serverSockets().slice(0, 3).forEach((ws) => ws.close(1000));
    serverSockets().slice(3).forEach((ws) => ws.terminate());
    await until(() => openConnectionCount(WHITE) === 0);

    const again = [];
    for (let i = 0; i < WS_MAX_CONNECTIONS_PER_USER; i++) again.push(open(ROOMS[i % ROOMS.length]));
    await Promise.all(again.map((t) => t.state));
    expect(openConnectionCount(WHITE)).toBe(WS_MAX_CONNECTIONS_PER_USER);
  });

  test("sockets rejected or closed during their connect give their count back", async () => {
    // Invalid room (4002) and room not found (4003).
    expect((await open("bad-room").closed).code).toBe(4002);
    redisGet.mockResolvedValueOnce(null);
    expect((await open().closed).code).toBe(4003);

    // The connect throws (Redis down): 1011.
    redisGet.mockRejectedValueOnce(new Error("Redis down"));
    expect((await open().closed).code).toBe(1011);

    // Closed by the client while its connect waits on the room read.
    const reads = redisGet.mock.calls.length;
    const resolveRead = deferredRoomRead();
    const waiting = open();
    await waiting.opened;
    await until(() => redisGet.mock.calls.length > reads);
    waiting.client.close(1001);
    await until(() => openConnectionCount(WHITE) === 0);
    resolveRead(roomState(ROOMS[0]));

    await until(() => openConnectionCount(WHITE) === 0 && wss.clients.size === 0);
    const again = [];
    for (let i = 0; i < WS_MAX_CONNECTIONS_PER_USER; i++) again.push(open());
    await Promise.all(again.map((t) => t.state));
    expect(openConnectionCount(WHITE)).toBe(WS_MAX_CONNECTIONS_PER_USER);
  });
});
