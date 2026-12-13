// ── WebSocket heartbeat (issue #249) ──
// A half-open socket (sleeping laptop, dropped network) must not look
// connected for minutes: the server pings every client each interval and
// terminates one that did not answer the previous ping, so its close handler
// (and with it the disconnect forfeit) runs.

import { jest } from "@jest/globals";
import { EventEmitter } from "events";
import http from "http";

const redisGet = jest.fn();
jest.unstable_mockModule("../db/redis.js", () => ({
  getRedis: () => ({ get: redisGet, expire: jest.fn(async () => 1), set: jest.fn(async () => "OK") }),
  keys: { room: (id) => `room:${id}` },
  TTL:  { room: 86400 },
}));
jest.unstable_mockModule("../db/postgres.js", () => ({
  query: jest.fn(async () => ({ rows: [{ display_name: "Bob", avatar_url: null }] })),
}));
jest.unstable_mockModule("./handlers.js", () => ({
  DISCONNECT_FORFEIT_MS:     60_000,
  handleMessage:             jest.fn(),
  scheduleDisconnectForfeit: jest.fn(),
  cancelDisconnectForfeit:   jest.fn(),
  triggerAiTurn:             jest.fn(),
}));

process.env.JWT_ACCESS_SECRET = "test-access-secret";

const { startHeartbeat, HEARTBEAT_INTERVAL_MS } = await import("./heartbeat.js");
const { initWebSocketServer, handleConnection, rooms, userConnections, inFlightConnections } =
  await import("./server.js");
const { scheduleDisconnectForfeit } = await import("./handlers.js");
const { signAccessToken } = await import("../auth/tokens.js");
const { WebSocketServer, WebSocket } = await import("ws");

const ROOM_ID     = "BEAT1234";
const USER_ID     = "11111111-1111-1111-1111-111111111111";
const OPPONENT_ID = "22222222-2222-2222-2222-222222222222";

// A socket double: terminate() closes it and emits "close" with 1006, as ws does.
function fakeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.send  = jest.fn();
  ws.close = jest.fn();
  ws.ping  = jest.fn();
  ws.terminate = jest.fn(() => {
    ws.readyState = 3;
    ws.emit("close", 1006);
  });
  return ws;
}

// A WebSocketServer double: clients holds the connected sockets.
function fakeWss() {
  const wss = new EventEmitter();
  wss.clients = new Set();
  // Like ws, a socket leaves clients when it closes.
  wss.connect = (ws) => {
    wss.clients.add(ws);
    ws.on("close", () => wss.clients.delete(ws));
    wss.emit("connection", ws);
  };
  return wss;
}

beforeEach(() => {
  jest.useFakeTimers();
  redisGet.mockReset();
  scheduleDisconnectForfeit.mockClear();
  rooms.clear();
  userConnections.clear();
  inFlightConnections.clear();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("startHeartbeat", () => {
  test("defaults to a 30 s interval", () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(30_000);
    const wss = fakeWss();
    const ws = fakeWs();
    wss.connect(ws);
    const stop = startHeartbeat(wss);
    jest.advanceTimersByTime(HEARTBEAT_INTERVAL_MS - 1);
    expect(ws.ping).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    stop();
  });

  test("a client that answers every ping is kept", () => {
    const wss = fakeWss();
    const ws = fakeWs();
    ws.ping.mockImplementation(() => ws.emit("pong"));
    wss.connect(ws);
    const stop = startHeartbeat(wss, { intervalMs: 1000 });
    jest.advanceTimersByTime(10_000);
    expect(ws.ping).toHaveBeenCalledTimes(10);
    expect(ws.terminate).not.toHaveBeenCalled();
    stop();
  });

  test("a client that misses a pong is terminated on the next sweep", () => {
    const wss = fakeWss();
    const ws = fakeWs();
    const onTimeout = jest.fn();
    wss.connect(ws);
    const stop = startHeartbeat(wss, { intervalMs: 1000, onTimeout });
    jest.advanceTimersByTime(1000); // first ping, no pong
    expect(ws.ping).toHaveBeenCalledTimes(1);
    expect(ws.terminate).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    expect(onTimeout).toHaveBeenCalledWith(ws);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    expect(ws.ping).toHaveBeenCalledTimes(1); // not pinged again
    stop();
  });

  test("a client that stops answering later is terminated too", () => {
    const wss = fakeWss();
    const ws = fakeWs();
    let answering = true;
    ws.ping.mockImplementation(() => { if (answering) ws.emit("pong"); });
    wss.connect(ws);
    const stop = startHeartbeat(wss, { intervalMs: 1000 });
    jest.advanceTimersByTime(3000);
    answering = false;
    jest.advanceTimersByTime(1000); // ping, unanswered
    expect(ws.terminate).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    stop();
  });

  test("a client connected after the heartbeat started is covered", () => {
    const wss = fakeWss();
    const stop = startHeartbeat(wss, { intervalMs: 1000 });
    const alive = fakeWs();
    alive.ping.mockImplementation(() => alive.emit("pong"));
    const dead = fakeWs();
    wss.connect(alive);
    wss.connect(dead);
    jest.advanceTimersByTime(2000);
    expect(alive.terminate).not.toHaveBeenCalled();
    expect(dead.terminate).toHaveBeenCalledTimes(1);
    stop();
  });

  test("a ping that throws does not stop the sweep", () => {
    const wss = fakeWss();
    const bad = fakeWs();
    bad.ping.mockImplementation(() => { throw new Error("not open"); });
    const good = fakeWs();
    wss.connect(bad);
    wss.connect(good);
    const stop = startHeartbeat(wss, { intervalMs: 1000 });
    expect(() => jest.advanceTimersByTime(1000)).not.toThrow();
    expect(good.ping).toHaveBeenCalledTimes(1);
    stop();
  });

  test("an onTimeout that throws does not stop the terminate", () => {
    const wss = fakeWss();
    const ws = fakeWs();
    wss.connect(ws);
    const stop = startHeartbeat(wss, { intervalMs: 1000, onTimeout: () => { throw new Error("x"); } });
    jest.advanceTimersByTime(2000);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    stop();
  });

  test("the returned stop function clears the interval", () => {
    const wss = fakeWss();
    const ws = fakeWs();
    wss.connect(ws);
    const stop = startHeartbeat(wss, { intervalMs: 1000 });
    stop();
    jest.advanceTimersByTime(5000);
    expect(ws.ping).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  test("closing the server clears the interval", () => {
    const wss = fakeWss();
    const ws = fakeWs();
    wss.connect(ws);
    startHeartbeat(wss, { intervalMs: 1000 });
    expect(jest.getTimerCount()).toBe(1);
    wss.emit("close");
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(5000);
    expect(ws.ping).not.toHaveBeenCalled();
  });
});

describe("terminating a silent player runs the close handler", () => {
  test("a player in a playing game gets a disconnect forfeit scheduled", async () => {
    redisGet.mockResolvedValue(JSON.stringify({
      players:    { white: OPPONENT_ID, black: USER_ID },
      playerInfo: { white: { display_name: "Eve" }, black: { display_name: "Bob" } },
      status:     "playing",
      gameState:  { turn: "white", phase: "rolling" },
    }));
    const wss = fakeWss();
    const ws = fakeWs();
    wss.connect(ws);
    await handleConnection(ws, { url: `/ws?token=${signAccessToken(USER_ID)}&room=${ROOM_ID}` });
    expect(rooms.get(ROOM_ID)?.size).toBe(1);

    const onTimeout = jest.fn();
    const stop = startHeartbeat(wss, { intervalMs: 1000, onTimeout });
    jest.advanceTimersByTime(2000);
    expect(ws.terminate).toHaveBeenCalledTimes(1);

    // The close handler awaits a Redis read before scheduling.
    await jest.advanceTimersByTimeAsync(0);
    expect(rooms.has(ROOM_ID)).toBe(false);
    expect(userConnections.has(USER_ID)).toBe(false);
    expect(scheduleDisconnectForfeit).toHaveBeenCalledWith(ROOM_ID, "black", USER_ID, expect.any(Number));
    stop();
  });
});

describe("initWebSocketServer", () => {
  test("starts the heartbeat and stops it when the server closes", async () => {
    jest.useRealTimers();
    const setSpy   = jest.spyOn(global, "setInterval");
    const clearSpy = jest.spyOn(global, "clearInterval");
    const wss = initWebSocketServer(http.createServer());
    expect(setSpy).toHaveBeenCalledWith(expect.any(Function), HEARTBEAT_INTERVAL_MS);
    const timer = setSpy.mock.results[0].value;
    expect(clearSpy).not.toHaveBeenCalledWith(timer);
    await new Promise((resolve) => wss.close(resolve));
    expect(clearSpy).toHaveBeenCalledWith(timer);
  });

  test("logs a timed-out socket with its room and user, or bare if it never joined a room", async () => {
    process.env.LOG_FORMAT = "json";
    redisGet.mockResolvedValue(JSON.stringify({
      players:    { white: OPPONENT_ID, black: USER_ID },
      playerInfo: { white: { display_name: "Eve" }, black: { display_name: "Bob" } },
      status:     "waiting",
      gameState:  null,
    }));
    // A fake HTTP server: no port is opened. Sockets are added to the
    // server's clients by hand, as ws does on an upgrade.
    const wss = initWebSocketServer(new EventEmitter());
    try {
      const joined = fakeWs();
      const stranger = fakeWs();
      wss.clients.add(joined);
      wss.clients.add(stranger);
      await handleConnection(joined, { url: `/ws?token=${signAccessToken(USER_ID)}&room=${ROOM_ID}` });
      expect(rooms.get(ROOM_ID)?.size).toBe(1);

      jest.advanceTimersByTime(2 * HEARTBEAT_INTERVAL_MS);
      expect(joined.terminate).toHaveBeenCalledTimes(1);
      expect(stranger.terminate).toHaveBeenCalledTimes(1);

      const timeouts = console.log.mock.calls
        .map(([line]) => JSON.parse(line))
        .filter((e) => e.msg === "WS heartbeat timeout");
      expect(timeouts).toHaveLength(2);
      expect(timeouts[0]).toMatchObject({ roomId: ROOM_ID, userId: USER_ID });
      expect(timeouts[1]).not.toHaveProperty("roomId");
      expect(timeouts[1]).not.toHaveProperty("userId");
    } finally {
      delete process.env.LOG_FORMAT;
      wss.clients.clear();
      wss.close();
      jest.runAllTicks();
      expect(jest.getTimerCount()).toBe(0);
    }
  });
});

describe("with a real ws server and clients", () => {
  test("a client that does not answer pings is terminated; one that does stays", async () => {
    jest.useRealTimers();
    const wss = new WebSocketServer({ port: 0 });
    await new Promise((resolve) => wss.once("listening", resolve));
    const stop = startHeartbeat(wss, { intervalMs: 50 });
    const url = `ws://127.0.0.1:${wss.address().port}`;

    const open = (opts) => new Promise((resolve, reject) => {
      const c = new WebSocket(url, opts);
      c.once("open", () => resolve(c));
      c.once("error", reject);
    });
    const alive  = await open();
    const silent = await open({ autoPong: false });

    const code = await new Promise((resolve) => silent.once("close", resolve));
    expect(code).toBe(1006); // terminated, no close frame
    expect(alive.readyState).toBe(WebSocket.OPEN);

    alive.close();
    await new Promise((resolve) => alive.once("close", resolve));
    stop();
    await new Promise((resolve) => wss.close(resolve));
  });
});
