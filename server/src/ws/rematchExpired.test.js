// ── A finished room whose rematch room has expired (issue #247) ──────────────
// The old room keeps rematchRoomId, but the two rooms expire separately and
// every connect to the old room resets its TTL. When a player connects to a
// finished room whose rematch room is gone, the server forgets it (and the
// offers), so the result page shows "Play again" instead of a "Go to the new
// game" that ends in "Room not found". A rematch room that still exists is
// kept.
//
// Redis, Postgres and the message handlers are replaced with fakes.

import { jest } from "@jest/globals";
import { EventEmitter } from "events";

const store = new Map();
const fakeRedis = {
  get:    jest.fn(async (k) => store.get(k) ?? null),
  set:    jest.fn(async (k, v) => { store.set(k, v); return "OK"; }),
  expire: jest.fn(async () => 1),
};
jest.unstable_mockModule("../db/redis.js", () => ({
  getRedis: () => fakeRedis,
  keys: { room: (id) => `room:${id}` },
  TTL:  { room: 86400 },
}));
jest.unstable_mockModule("../db/postgres.js", () => ({
  query: jest.fn(async () => ({ rows: [] })),
}));
jest.unstable_mockModule("./handlers.js", () => ({
  DISCONNECT_FORFEIT_MS:     60_000,
  handleMessage:             jest.fn(),
  scheduleDisconnectForfeit: jest.fn(),
  cancelDisconnectForfeit:   jest.fn(),
  triggerAiTurn:             jest.fn(),
}));

process.env.JWT_ACCESS_SECRET = "test-access-secret";

const { handleConnection, rooms, userConnections } = await import("./server.js");
const { signAccessToken } = await import("../auth/tokens.js");

const WHITE = "11111111-1111-1111-1111-111111111111";
const BLACK = "22222222-2222-2222-2222-222222222222";
const OLD   = "OLDROOM1";
const NEW   = "NEWROOM1";

function finishedRoom(extra = {}) {
  return {
    roomId:      OLD,
    matchLength: 3,
    players:     { white: WHITE, black: BLACK },
    playerInfo:  { white: { display_name: "Alice" }, black: { display_name: "Bob" } },
    status:      "finished",
    gameState:   { phase: "over", legalMoves: [] },
    matchResult: { winner: "white", winType: "hemspel", score: { white: 2, black: 1 } },
    rematch:       { white: true, black: true },
    rematchRoomId: NEW,
    ...extra,
  };
}

function fakeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.send  = jest.fn();
  ws.close = jest.fn();
  return ws;
}

async function connect(userId = WHITE) {
  const ws = fakeWs();
  await handleConnection(ws, { url: `/ws?token=${signAccessToken(userId)}&room=${OLD}` });
  return ws;
}

function stored(roomId) {
  const raw = store.get(`room:${roomId}`);
  return raw && JSON.parse(raw);
}

function sentState(ws) {
  return ws.send.mock.calls.map(([s]) => JSON.parse(s)).filter(m => m.type === "ROOM_STATE").at(-1)?.room;
}

beforeEach(() => {
  store.clear();
  fakeRedis.set.mockClear();
  rooms.clear();
  userConnections.clear();
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test("an expired rematch room is forgotten before the state is sent", async () => {
  store.set(`room:${OLD}`, JSON.stringify(finishedRoom()));
  const ws = await connect();

  for (const room of [stored(OLD), sentState(ws)]) {
    expect(room.rematchRoomId).toBeUndefined();
    expect(room.rematch).toBeUndefined();
    expect(room.matchResult).toEqual(finishedRoom().matchResult);
  }
  expect(fakeRedis.set).toHaveBeenCalledWith(`room:${OLD}`, expect.any(String), "EX", 86400);
});

test("a rematch room that still exists is kept", async () => {
  store.set(`room:${OLD}`, JSON.stringify(finishedRoom()));
  store.set(`room:${NEW}`, JSON.stringify({ roomId: NEW, status: "playing" }));
  const ws = await connect();

  expect(sentState(ws)).toMatchObject({ rematchRoomId: NEW, rematch: { white: true, black: true } });
  expect(stored(OLD).rematchRoomId).toBe(NEW);
  expect(fakeRedis.set).not.toHaveBeenCalled();
});

test("a finished room without a rematch room is left alone", async () => {
  store.set(`room:${OLD}`, JSON.stringify(finishedRoom({ rematchRoomId: undefined, rematch: { white: true, black: false } })));
  const ws = await connect();

  expect(sentState(ws).rematch).toEqual({ white: true, black: false });
  expect(fakeRedis.set).not.toHaveBeenCalled();
});

test("a spectator's connect also clears it", async () => {
  store.set(`room:${OLD}`, JSON.stringify(finishedRoom()));
  const ws = await connect("33333333-3333-3333-3333-333333333333");
  expect(sentState(ws).rematchRoomId).toBeUndefined();
  expect(stored(OLD).rematchRoomId).toBeUndefined();
});
