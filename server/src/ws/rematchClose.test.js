// ── "Play again": leaving the result page, and a rematch nobody arrives at ───
// 1. When a player's last socket to a finished room closes, the close handler
//    in server.js withdraws their "play again" offer (a server-sent
//    REMATCH_CANCEL), so the other player cannot start a match against
//    someone who has gone. Another open tab keeps the offer.
// 2. A new human rematch room arms a forfeit for each seat until its player
//    connects. If neither player ever arrives, the match is voided (no
//    winner, nothing rated) instead of white's timer, which runs first,
//    giving white alone a loss. If one player arrives, the absent one
//    forfeits as usual.
//
// Real server.js, handlers.js and roomLock.js; Redis and Postgres are fakes.

import { jest } from "@jest/globals";
import { EventEmitter } from "events";

const store = new Map();
const fakeRedis = {
  get:    async (k) => store.get(k) ?? null,
  set:    async (k, v) => { store.set(k, v); return "OK"; },
  expire: async () => 1,
  ttl:    async () => 100,
  del:    async () => 1,
};

const query = jest.fn(async (sql) =>
  (/^SELECT id FROM games/.test(sql) ? { rows: [{ id: "new-game-uuid" }] } : { rows: [] }));

jest.unstable_mockModule("../db/postgres.js", () => ({
  query,
  connectPostgres: async () => {},
}));
jest.unstable_mockModule("../db/redis.js", () => ({
  getRedis: () => fakeRedis,
  connectRedis: async () => {},
  keys: { room: (id) => `room:${id}` },
  TTL:  { room: 86400, refresh: 604800, invite: 172800 },
}));

process.env.JWT_ACCESS_SECRET = "test-access-secret";

const { handleConnection, rooms, userConnections, inFlightConnections } = await import("./server.js");
const { withRoomLock } = await import("./roomLock.js");
const { handleMessage, pendingForfeitCount, DISCONNECT_FORFEIT_MS } = await import("./handlers.js");
const { signAccessToken } = await import("../auth/tokens.js");

const OLD   = "OLDROOM1";
const WHITE = "11111111-1111-1111-1111-111111111111";
const BLACK = "22222222-2222-2222-2222-222222222222";

function finishedRoom() {
  return {
    roomId:      OLD,
    matchLength: 3,
    createdBy:   WHITE,
    players:     { white: WHITE, black: BLACK },
    playerInfo:  { white: { display_name: "Alice", avatar_url: null }, black: { display_name: "Bob", avatar_url: null } },
    ready:       { white: false, black: false },
    status:      "finished",
    score:       { white: 2, black: 1 },
    gameNum:     3,
    gameDbId:    "old-game-uuid",
    gameState:   { phase: "over", legalMoves: [] },
    matchResult: { winner: "white", winType: "hemspel", score: { white: 2, black: 1 } },
  };
}

const getRoom = (roomId) => JSON.parse(store.get(`room:${roomId}`));

function fakeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.send  = jest.fn();
  ws.close = jest.fn();
  return ws;
}

async function connect(userId, roomId = OLD) {
  const ws = fakeWs();
  await handleConnection(ws, { url: `/ws?token=${signAccessToken(userId)}&room=${roomId}` });
  return ws;
}

function disconnect(ws) {
  ws.readyState = 3;
  ws.emit("close");
}

// Let pending promise chains run and wait for everything queued on the
// rooms' locks to finish.
async function settle(...roomIds) {
  for (let i = 0; i < 5; i++) {
    await jest.advanceTimersByTimeAsync(0);
    for (const id of [OLD, ...roomIds]) await withRoomLock(id, async () => {});
  }
}

const offer = (userId) => handleMessage({ msg: { type: "REMATCH" }, userId, roomId: OLD, ws: null });

const rated = () => query.mock.calls.some(([sql]) => /UPDATE\s+(games|users)\s[\s\S]*(winner_id|wins|losses)/i.test(sql));

beforeEach(() => {
  jest.useFakeTimers();
  store.clear();
  rooms.clear();
  userConnections.clear();
  inFlightConnections.clear();
  query.mockClear();
  store.set(`room:${OLD}`, JSON.stringify(finishedRoom()));
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("leaving the result page", () => {
  test("closing the last socket withdraws the offer", async () => {
    const whiteWs = await connect(WHITE);
    await connect(BLACK);
    await offer(WHITE);
    expect(getRoom(OLD).rematch).toEqual({ white: true, black: false });

    disconnect(whiteWs);
    await settle();
    expect(getRoom(OLD).rematch).toEqual({ white: false, black: false });

    // Black's request is now only an offer of their own.
    await offer(BLACK);
    expect(getRoom(OLD).rematchRoomId).toBeUndefined();
    expect(getRoom(OLD).rematch).toEqual({ white: false, black: true });
  });

  test("closing one of two tabs keeps the offer", async () => {
    const tab1 = await connect(WHITE);
    await connect(WHITE);
    await connect(BLACK);
    await offer(WHITE);

    disconnect(tab1);
    await settle();
    expect(getRoom(OLD).rematch).toEqual({ white: true, black: false });
  });

  test("closing a socket with no offer changes nothing", async () => {
    const whiteWs = await connect(WHITE);
    await connect(BLACK);
    const before = store.get(`room:${OLD}`);

    disconnect(whiteWs);
    await settle();
    expect(store.get(`room:${OLD}`)).toBe(before);
  });
});

describe("a rematch nobody arrives at", () => {
  async function startRematch() {
    await connect(WHITE);
    await connect(BLACK);
    await offer(WHITE);
    await offer(BLACK);
    const { rematchRoomId } = getRoom(OLD);
    expect(getRoom(rematchRoomId).status).toBe("playing");
    expect(pendingForfeitCount()).toBe(2);
    query.mockClear();
    return rematchRoomId;
  }

  test("is voided when neither player ever connects", async () => {
    const next = await startRematch();

    await jest.advanceTimersByTimeAsync(DISCONNECT_FORFEIT_MS + 1_000);
    await settle(next);

    const room = getRoom(next);
    expect(room.status).toBe("finished");
    expect(room.matchResult).toMatchObject({ winner: null, voided: true, unrated: true });
    expect(room.gameState.phase).toBe("over");
    expect(rated()).toBe(false);
    expect(query).not.toHaveBeenCalled();
    expect(pendingForfeitCount()).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("the absent player forfeits when the other one arrives", async () => {
    const next = await startRematch();
    await connect(BLACK, next);
    expect(pendingForfeitCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(DISCONNECT_FORFEIT_MS + 1_000);
    await settle(next);

    const room = getRoom(next);
    expect(room.status).toBe("finished");
    expect(room.matchResult).toMatchObject({ winner: "black", winType: "resign" });
    expect(room.matchResult.voided).toBeUndefined();
    expect(rated()).toBe(true);
    expect(pendingForfeitCount()).toBe(0);
  });

  test("a player who arrived and left again still counts as having arrived", async () => {
    const next = await startRematch();
    const blackWs = await connect(BLACK, next);
    disconnect(blackWs);
    await settle(next);
    expect(pendingForfeitCount()).toBe(2);

    // White's timer (armed at the rematch) fires first: white never came.
    await jest.advanceTimersByTimeAsync(DISCONNECT_FORFEIT_MS + 1_000);
    await settle(next);

    const room = getRoom(next);
    expect(room.matchResult).toMatchObject({ winner: "black", winType: "resign" });
    expect(room.matchResult.voided).toBeUndefined();
    expect(pendingForfeitCount()).toBe(0);
  });
});
