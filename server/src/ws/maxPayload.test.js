// The WebSocket server's maxPayload (issue #292). A real client's largest
// message is well under 1 KiB; ws's default limit is 100 MiB. A message over
// WS_MAX_PAYLOAD closes the socket with 1009 and is never handled, whether
// the connection has registered in its room yet or not, and without an
// unhandled "error" event taking the process down. Real http + ws server on
// a random local port; Redis, Postgres and the handlers are fakes.

import { jest } from "@jest/globals";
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

const { initWebSocketServer, rooms, userConnections, inFlightConnections, WS_MAX_PAYLOAD } =
  await import("./server.js");
const { handleMessage } = await import("./handlers.js");
const { pendingRoomLockCount } = await import("./roomLock.js");
const { signAccessToken } = await import("../auth/tokens.js");

const ROOM_ID = "SIZE1234";
const WHITE   = "11111111-1111-1111-1111-111111111111";
const BLACK   = "22222222-2222-2222-2222-222222222222";

const room = {
  roomId:    ROOM_ID,
  players:   { white: WHITE, black: BLACK },
  status:    "waiting",
  gameState: null,
};

let httpServer, wss, port, clients, warnSpy;
// Resolvers of room reads a test holds back (see deferredRoomRead).
let pendingReads = [];

// The "WS error" warnings logged, as text.
const wsErrors = () => warnSpy.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("WS error"));

beforeEach(async () => {
  redisGet.mockReset();
  handleMessage.mockClear();
  rooms.clear();
  userConnections.clear();
  inFlightConnections.clear();
  jest.spyOn(console, "log").mockImplementation(() => {});
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  clients = [];
  httpServer = http.createServer();
  wss = initWebSocketServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  port = httpServer.address().port;
});

// Cleanup is here rather than in the tests, so it also runs after a test that
// failed or timed out (a timed-out test's body never gets further), and the
// open server and sockets cannot keep Jest from exiting (#294).
afterEach(async () => {
  // A connect waiting on a held-back read holds the room's lock; answer it
  // ("room not found") so the next test's connect does not queue behind it.
  for (const resolve of pendingReads) resolve(null);
  pendingReads = [];
  for (const c of clients ?? []) c.terminate();
  if (wss) {
    for (const ws of wss.clients) ws.terminate();
    await new Promise((resolve) => wss.close(resolve));
  }
  if (httpServer) {
    httpServer.closeAllConnections(); // also sockets still in the handshake
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await until(() => pendingRoomLockCount() === 0);
  jest.restoreAllMocks();
  // until() gives up after about a second; a lock still held is a failure.
  expect(pendingRoomLockCount()).toBe(0);
});

function open(token = signAccessToken(WHITE)) {
  const client = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}&room=${ROOM_ID}`);
  clients.push(client);
  const closed = new Promise((resolve) => client.on("close", (code) => resolve(code)));
  client.on("error", () => {}); // the close code is what the test checks
  const messages = [];
  const firstState = new Promise((resolve) => client.on("message", (data) => {
    const msg = JSON.parse(data);
    messages.push(msg);
    if (msg.type === "ROOM_STATE") resolve(msg);
  }));
  const opened = new Promise((resolve) => client.on("open", resolve));
  return { client, closed, firstState, opened, messages };
}

// A JSON message of exactly `bytes` bytes.
function messageOf(bytes) {
  const head = '{"type":"MOVE","pad":"';
  const tail = '"}';
  return head + "x".repeat(bytes - head.length - tail.length) + tail;
}

// The room read the connect awaits, resolved by the test (returns resolve).
function deferredRoomRead() {
  let resolve;
  const read = new Promise((res) => { resolve = res; });
  redisGet.mockImplementationOnce(() => read);
  pendingReads.push(resolve);
  return resolve;
}

const until = async (check) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
};

test("the limit leaves ample room above a real client's largest message", () => {
  const invite = JSON.stringify({ type: "INVITE_PLAYER", targetUserId: BLACK });
  const move   = JSON.stringify({ type: "MOVE", from: "bar", to: "off", die: 6 });
  expect(WS_MAX_PAYLOAD).toBeGreaterThanOrEqual(100 * Math.max(invite.length, move.length));
  expect(WS_MAX_PAYLOAD).toBeLessThanOrEqual(64 * 1024);
});

test("a message at the limit is handled", async () => {
  redisGet.mockResolvedValue(JSON.stringify(room));
  const { client, firstState } = open();
  await firstState;

  client.send(messageOf(WS_MAX_PAYLOAD));
  await until(() => handleMessage.mock.calls.length > 0);
  expect(handleMessage).toHaveBeenCalledTimes(1);
  expect(client.readyState).toBe(WebSocket.OPEN);
});

test("a larger message after registration closes the socket with 1009, unhandled", async () => {
  redisGet.mockResolvedValue(JSON.stringify(room));
  const { client, closed, firstState } = open();
  await firstState;
  expect(rooms.get(ROOM_ID)?.size).toBe(1);

  client.send(messageOf(WS_MAX_PAYLOAD + 1));
  expect(await closed).toBe(1009);
  expect(handleMessage).not.toHaveBeenCalled();
  expect(wsErrors()).toHaveLength(1);
  expect(wsErrors()[0]).toContain("WS_ERR_UNSUPPORTED_MESSAGE_LENGTH");
  expect(wsErrors()[0]).toContain(WHITE);
  expect(wsErrors()[0]).toContain(ROOM_ID);
  // The normal close handling ran: the socket left its room.
  await until(() => !rooms.has(ROOM_ID));
  expect(rooms.has(ROOM_ID)).toBe(false);
});

test("a larger message before registration closes the socket with 1009, unhandled", async () => {
  // The connect waits on the room read until the test lets it go.
  const resolveRead = deferredRoomRead();
  const { client, closed, opened } = open();
  await opened;

  client.send(messageOf(WS_MAX_PAYLOAD + 1));
  expect(await closed).toBe(1009);
  expect(wsErrors()).toHaveLength(1);
  expect(wsErrors()[0]).toContain(WHITE);
  expect(wsErrors()[0]).toContain(ROOM_ID);

  resolveRead(JSON.stringify(room));
  await until(() => inFlightConnections.size === 0);
  expect(handleMessage).not.toHaveBeenCalled();
  expect(rooms.has(ROOM_ID)).toBe(false);
});

test("a larger message on a rejected connection is logged, not an unhandled error", async () => {
  // Sent the moment the socket opens, before the client has read the
  // server's 4001 close frame, so the server reads it while closing.
  const { client, closed } = open("not-a-token");
  client.on("open", () => client.send(messageOf(WS_MAX_PAYLOAD + 1)));
  expect(await closed).toBe(4001);
  await until(() => wsErrors().length > 0);
  expect(wsErrors()).toHaveLength(1);
  expect(wsErrors()[0]).toContain("WS_ERR_UNSUPPORTED_MESSAGE_LENGTH");
});
