// ── "Play again" after a finished match ──────────────────────────────────────
// REMATCH in a finished room makes a new room for the same players with the
// same match length. Against the AI and in the tutorial one request is enough.
// Between humans both players must ask; the second request creates the room
// and starts it at once. The old room remembers the new room's id, so a
// repeated or late request leads to that room and no second one is made.
//
// Redis, Postgres and the WebSocket layer are replaced with in-memory fakes.

import { jest } from "@jest/globals";
import jwt from "jsonwebtoken";

process.env.JWT_ACCESS_SECRET = "test-access-secret";

const store = new Map();
const fakeRedis = {
  get:    async (k) => store.get(k) ?? null,
  set:    async (k, v) => { store.set(k, v); return "OK"; },
  expire: async () => 1,
  ttl:    async () => 100,
};

const query = jest.fn(async (sql) =>
  (/^SELECT id FROM games/.test(sql) ? { rows: [{ id: "new-game-uuid" }] } : { rows: [] }));
const broadcasts = [];
// Every socket send and state broadcast, in the order they happened.
const events = [];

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

jest.unstable_mockModule("./server.js", () => ({
  rooms:           new Map(),
  userConnections: new Map(),
  send:            (ws, payload) => ws?.send?.(JSON.stringify(payload)),
  sendToUser:      () => {},
  broadcastToRoom: (_roomId, payload) => broadcasts.push(payload),
  broadcastState:  (roomId) => events.push({ broadcastState: roomId }),
}));

const { handleMessage, pendingForfeitCount, cancelDisconnectForfeit } = await import("./handlers.js");
const { rooms } = await import("./server.js");
const { AI_USER_ID, AI_DISPLAY } = await import("../game/ai.js");

const WHITE = "11111111-1111-1111-1111-111111111111";
const BLACK = "22222222-2222-2222-2222-222222222222";
const GUEST = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const OLD   = "OLDROOM1";

function finishedRoom(extra = {}) {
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
    ...extra,
  };
}

function aiRoom(extra = {}) {
  return finishedRoom({
    isAi:       true,
    players:    { white: WHITE, black: AI_USER_ID },
    playerInfo: { white: { display_name: "Alice", avatar_url: null }, black: AI_DISPLAY },
    ...extra,
  });
}

async function putRoom(room) {
  await fakeRedis.set(`room:${room.roomId}`, JSON.stringify(room));
}

async function getRoom(roomId) {
  const raw = await fakeRedis.get(`room:${roomId}`);
  return raw && JSON.parse(raw);
}

function fakeWs() {
  const sent = [];
  return {
    sent, readyState: 1 /* OPEN */,
    send: (s) => { const m = JSON.parse(s); sent.push(m); events.push({ sent: m }); },
  };
}

// Live sockets in the old room; REMATCH_READY is sent to the players' ones.
const live = {};
function connect(userId) {
  live[userId] = fakeWs();
  if (!rooms.has(OLD)) rooms.set(OLD, new Set());
  rooms.get(OLD).add({ ws: live[userId], userId });
}
function readySent(userId) {
  return live[userId].sent.filter(m => m.type === "REMATCH_READY");
}

async function rematch(userId, type = "REMATCH", ws = null) {
  await handleMessage({ msg: { type }, userId, roomId: OLD, ws });
}

function roomCount() {
  return [...store.keys()].length;
}

function inserts() {
  return query.mock.calls.filter(([sql]) => /INSERT INTO games/.test(sql));
}

// Human rematches schedule forfeits for the new room; never leave a timer.
afterEach(() => {
  for (const key of store.keys()) {
    const roomId = key.slice("room:".length);
    for (const c of ["white", "black"]) cancelDisconnectForfeit(roomId, c);
  }
});

beforeEach(() => {
  store.clear();
  broadcasts.length = 0;
  events.length = 0;
  query.mockClear();
  rooms.clear();
  for (const k of Object.keys(live)) delete live[k];
  connect(WHITE);
  connect(BLACK);
  connect(GUEST);
});

describe("against the AI", () => {
  test("one request creates a new playing AI room with the same match length", async () => {
    await putRoom(aiRoom());
    await rematch(WHITE);

    const old = await getRoom(OLD);
    expect(old.rematchRoomId).toMatch(/^[A-Z0-9]{8}$/);
    expect(readySent(WHITE)).toEqual([{ type: "REMATCH_READY", roomId: old.rematchRoomId }]);

    const next = await getRoom(old.rematchRoomId);
    expect(next).toMatchObject({
      isAi: true, status: "playing", matchLength: 3, gameNum: 1,
      score: { white: 0, black: 0 },
      players: { white: WHITE, black: AI_USER_ID },
      playerInfo: { white: { display_name: "Alice" } },
      gameDbId: "new-game-uuid",
    });
    expect(next.hasGuest).toBeUndefined();
    expect(pendingForfeitCount()).toBe(0); // the AI room has no absent human
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0][1]).toEqual([old.rematchRoomId, WHITE, AI_USER_ID, 3]);
  });

  test("a guest keeps playing as a guest, with no users row in the games record", async () => {
    await putRoom(aiRoom({
      createdBy: GUEST, hasGuest: true, guestColor: "white",
      players:    { white: GUEST, black: AI_USER_ID },
      playerInfo: { white: { display_name: "Gäst", avatar_url: null, isGuest: true }, black: AI_DISPLAY },
    }));
    await rematch(GUEST);

    const { rematchRoomId } = await getRoom(OLD);
    const next = await getRoom(rematchRoomId);
    expect(next).toMatchObject({ hasGuest: true, guestColor: "white", players: { white: GUEST } });
    expect(inserts()[0][0]).toMatch(/INSERT INTO games \(room_id, white_id, black_id, match_length\)\s+VALUES \(\$1, NULL, \$2, \$3\)/);
  });

  test("the tutorial starts a new tutorial, with no games row", async () => {
    await putRoom(aiRoom({ isTutorial: true, matchLength: 1, gameDbId: null }));
    await rematch(WHITE);

    const { rematchRoomId } = await getRoom(OLD);
    const next = await getRoom(rematchRoomId);
    expect(next).toMatchObject({ isTutorial: true, isAi: true, status: "playing", matchLength: 1, gameDbId: null });
    expect(next.gameState.turn).toBe("white");
    expect(inserts()).toHaveLength(0);
  });

  test("a second request leads to the same room instead of making another", async () => {
    await putRoom(aiRoom());
    await rematch(WHITE);
    const { rematchRoomId } = await getRoom(OLD);
    const before = roomCount();

    const ws = fakeWs();
    await rematch(WHITE, "REMATCH", ws);
    expect(ws.sent).toEqual([{ type: "REMATCH_READY", roomId: rematchRoomId }]);
    expect(roomCount()).toBe(before);
  });
});

describe("between two players", () => {
  test("the first request only records the offer", async () => {
    await putRoom(finishedRoom());
    await rematch(WHITE);

    const old = await getRoom(OLD);
    expect(old.rematch).toEqual({ white: true, black: false });
    expect(old.rematchRoomId).toBeUndefined();
    expect(roomCount()).toBe(1);
    expect(readySent(WHITE)).toEqual([]);
  });

  test("the second request creates the new match and starts it at once", async () => {
    await putRoom(finishedRoom());
    await rematch(WHITE);
    await rematch(BLACK);

    const old = await getRoom(OLD);
    expect(old.rematchRoomId).toMatch(/^[A-Z0-9]{8}$/);
    for (const id of [WHITE, BLACK]) {
      expect(readySent(id)).toEqual([{ type: "REMATCH_READY", roomId: old.rematchRoomId }]);
    }

    const next = await getRoom(old.rematchRoomId);
    expect(next).toMatchObject({
      status: "playing", matchLength: 3, gameNum: 1, createdBy: WHITE,
      players: { white: WHITE, black: BLACK },
      score: { white: 0, black: 0 },
      gameDbId: "new-game-uuid",
    });
    expect(["white", "black"]).toContain(next.gameState.turn);
    expect(next.teka.starter).toBe(next.gameState.turn);
    expect(inserts()[0][1]).toEqual([old.rematchRoomId, WHITE, 3]);
    // Neither player is in the new room yet: both forfeit unless they arrive.
    expect(pendingForfeitCount()).toBe(2);
    for (const c of ["white", "black"]) cancelDisconnectForfeit(old.rematchRoomId, c);
    expect(pendingForfeitCount()).toBe(0);
    // Rated: the starting ELOs are written as for a normal start.
    expect(query.mock.calls.some(([sql]) => /white_elo_before = \$3/.test(sql))).toBe(true);
  });

  test("a cancelled offer needs to be made again", async () => {
    await putRoom(finishedRoom());
    await rematch(WHITE);
    await rematch(WHITE, "REMATCH_CANCEL", fakeWs());
    expect((await getRoom(OLD)).rematch).toEqual({ white: false, black: false });

    await rematch(BLACK);
    const old = await getRoom(OLD);
    expect(old.rematch).toEqual({ white: false, black: true });
    expect(old.rematchRoomId).toBeUndefined();
  });

  test("if the old room cannot be saved, the new room arms no forfeits", async () => {
    await putRoom(finishedRoom());
    await rematch(WHITE);
    const realSet = fakeRedis.set;
    fakeRedis.set = async (k, v) => {
      if (k === `room:${OLD}` && JSON.parse(v).rematchRoomId) throw new Error("redis down");
      return realSet(k, v);
    };
    try {
      await expect(rematch(BLACK)).rejects.toThrow("redis down");
    } finally {
      fakeRedis.set = realSet;
    }
    expect(pendingForfeitCount()).toBe(0);
  });

  test("spectators are not moved to the new room", async () => {
    const SPECTATOR = "33333333-3333-3333-3333-333333333333";
    connect(SPECTATOR);
    await putRoom(finishedRoom());
    await rematch(WHITE);
    await rematch(BLACK);
    expect(readySent(WHITE)).toHaveLength(1);
    expect(readySent(SPECTATOR)).toEqual([]);
  });

  test("an offer is taken back when the player has left (server-sent cancel)", async () => {
    await putRoom(finishedRoom());
    await rematch(WHITE);
    rooms.get(OLD).forEach(c => { if (c.userId === WHITE) rooms.get(OLD).delete(c); });
    await rematch(WHITE, "REMATCH_CANCEL");
    expect((await getRoom(OLD)).rematch).toEqual({ white: false, black: false });

    await rematch(BLACK);
    expect((await getRoom(OLD)).rematchRoomId).toBeUndefined();
  });

  test("an offer from an opponent who has left does not start a match", async () => {
    await putRoom(finishedRoom());
    await rematch(WHITE);
    // WHITE's socket is gone, but its cancel has not run yet.
    rooms.get(OLD).forEach(c => { if (c.userId === WHITE) rooms.get(OLD).delete(c); });
    await rematch(BLACK);

    const old = await getRoom(OLD);
    expect(old.rematchRoomId).toBeUndefined();
    expect(old.rematch).toEqual({ white: false, black: true });
    expect(roomCount()).toBe(1);
    expect(pendingForfeitCount()).toBe(0);
  });

  test("a server-sent cancel keeps the offer of a player who has reconnected", async () => {
    await putRoom(finishedRoom());
    await rematch(WHITE);
    await rematch(WHITE, "REMATCH_CANCEL"); // WHITE still has a live socket
    expect((await getRoom(OLD)).rematch).toEqual({ white: true, black: false });
  });

  test("a guest seat stays a guest seat and is not written to the games row", async () => {
    await putRoom(finishedRoom({
      hasGuest: true,
      players:    { white: WHITE, black: GUEST },
      playerInfo: { white: { display_name: "Alice", avatar_url: null }, black: { display_name: "Gäst", avatar_url: null, isGuest: true } },
    }));
    await rematch(WHITE);
    await rematch(GUEST);

    const { rematchRoomId } = await getRoom(OLD);
    const next = await getRoom(rematchRoomId);
    expect(next).toMatchObject({ hasGuest: true, status: "playing", players: { black: GUEST } });
    expect(query.mock.calls.some(([sql]) => /UPDATE games/.test(sql))).toBe(false);
    expect(query.mock.calls.some(([sql]) => /elo/i.test(sql))).toBe(false);
  });
});

describe("a rematch room that has expired (issue #247)", () => {
  // The old room outlived the room it points at: its TTL is reset by every
  // connect, the new room's is not.
  const GONE = "GONEROOM";

  test("against the AI, a request makes a new room instead of sending to the old one", async () => {
    await putRoom(aiRoom({ rematchRoomId: GONE }));
    await rematch(WHITE);

    const old = await getRoom(OLD);
    expect(old.rematchRoomId).toMatch(/^[A-Z0-9]{8}$/);
    expect(old.rematchRoomId).not.toBe(GONE);
    expect(await getRoom(old.rematchRoomId)).toMatchObject({ isAi: true, status: "playing" });
    expect(readySent(WHITE)).toEqual([{ type: "REMATCH_READY", roomId: old.rematchRoomId }]);
  });

  test("between players, the old offers are forgotten and a request is a new offer", async () => {
    await putRoom(finishedRoom({ rematchRoomId: GONE, rematch: { white: true, black: true } }));
    await rematch(WHITE);

    const old = await getRoom(OLD);
    expect(old.rematchRoomId).toBeUndefined();
    expect(old.rematch).toEqual({ white: true, black: false });
    expect(readySent(WHITE)).toEqual([]);
    expect(roomCount()).toBe(1);

    await rematch(BLACK);
    const { rematchRoomId } = await getRoom(OLD);
    expect(rematchRoomId).toMatch(/^[A-Z0-9]{8}$/);
    expect(await getRoom(rematchRoomId)).toMatchObject({ status: "playing", players: { white: WHITE, black: BLACK } });
  });

  test("a rematch room that still exists is not replaced", async () => {
    await putRoom(aiRoom({ rematchRoomId: "LIVEROOM" }));
    await putRoom({ roomId: "LIVEROOM", status: "playing" });
    const ws = fakeWs();
    await rematch(WHITE, "REMATCH", ws);

    expect(ws.sent).toEqual([{ type: "REMATCH_READY", roomId: "LIVEROOM" }]);
    expect((await getRoom(OLD)).rematchRoomId).toBe("LIVEROOM");
    expect(roomCount()).toBe(2);
  });

  // Makes creating a games row fail while `fn` runs.
  async function withGamesInsertFailing(fn) {
    const realImpl = query.getMockImplementation();
    query.mockImplementation(async (sql, params) => {
      if (/INSERT INTO games/.test(sql)) throw new Error("postgres down");
      return realImpl(sql, params);
    });
    try {
      await fn();
    } finally {
      query.mockImplementation(realImpl);
    }
  }

  test("if no new room can be made, everyone is shown the room without the dead one", async () => {
    await putRoom(aiRoom({ rematchRoomId: GONE }));
    await withGamesInsertFailing(() => expect(rematch(WHITE)).rejects.toThrow("postgres down"));

    // Saved without the pointer, and broadcast, so no page keeps offering
    // "Go to the new game" for a room that is gone.
    expect((await getRoom(OLD)).rematchRoomId).toBeUndefined();
    expect(events).toContainEqual({ broadcastState: OLD });
    expect(readySent(WHITE)).toEqual([]);
  });

  test("a failure with no dead room dropped broadcasts nothing", async () => {
    // The offers are only in memory when creating fails; nothing was saved.
    await putRoom(finishedRoom());
    await rematch(WHITE);
    events.length = 0;
    await withGamesInsertFailing(() => expect(rematch(BLACK)).rejects.toThrow("postgres down"));

    expect(events).toEqual([]);
    expect((await getRoom(OLD)).rematch).toEqual({ white: true, black: false });
  });
});

describe("refused", () => {
  test.each([
    ["a match still playing", finishedRoom({ status: "playing" }), WHITE],
    ["a lobby",               finishedRoom({ status: "waiting" }), WHITE],
    ["a spectator",           finishedRoom(), "33333333-3333-3333-3333-333333333333"],
    ["a tournament match",    finishedRoom({ tournamentId: "t1", tournamentMatchId: "m1" }), WHITE],
  ])("%s", async (_label, room, userId) => {
    await putRoom(room);
    const ws = fakeWs();
    await rematch(userId, "REMATCH", ws);
    expect(ws.sent).toEqual([{ type: "ERROR", message: "Rematch not available" }]);
    expect(roomCount()).toBe(1);
    expect((await getRoom(OLD)).rematch).toBeUndefined();
  });
});

// A guest token expires a few hours after it was issued, so a guest who keeps
// playing rematches gets a fresh one for the same identity with each new room,
// sent only to that guest.
describe("a guest's token", () => {
  const SPECTATOR = "33333333-3333-3333-3333-333333333333";

  function guestTokenOf(msg) {
    return jwt.verify(msg.guestToken, process.env.JWT_ACCESS_SECRET);
  }

  function humanGuestRoom() {
    return finishedRoom({
      hasGuest: true,
      players:    { white: WHITE, black: GUEST },
      playerInfo: { white: { display_name: "Alice", avatar_url: null }, black: { display_name: "Gäst", avatar_url: null, isGuest: true } },
    });
  }

  test("against the AI, the guest gets a fresh token for the same identity", async () => {
    await putRoom(aiRoom({
      createdBy: GUEST, hasGuest: true, guestColor: "white",
      players:    { white: GUEST, black: AI_USER_ID },
      playerInfo: { white: { display_name: "Gäst", avatar_url: null, isGuest: true }, black: AI_DISPLAY },
    }));
    const before = Math.floor(Date.now() / 1000);
    await rematch(GUEST);

    const { rematchRoomId } = await getRoom(OLD);
    const [ready] = readySent(GUEST);
    expect(ready).toMatchObject({ type: "REMATCH_READY", roomId: rematchRoomId });
    const payload = guestTokenOf(ready);
    expect(payload).toMatchObject({ sub: GUEST, isGuest: true, display_name: "Gäst" });
    expect(payload.exp).toBeGreaterThanOrEqual(before + 4 * 3600);
  });

  test("a signed-in player gets no token", async () => {
    await putRoom(aiRoom());
    await rematch(WHITE);
    expect(readySent(WHITE)[0].guestToken).toBeUndefined();
  });

  test("between two players, only the guest's own sockets get it", async () => {
    connect(SPECTATOR);
    const secondGuestSocket = fakeWs();
    rooms.get(OLD).add({ ws: secondGuestSocket, userId: GUEST });
    await putRoom(humanGuestRoom());
    await rematch(WHITE);
    await rematch(GUEST);

    const { rematchRoomId } = await getRoom(OLD);
    expect(readySent(WHITE)).toEqual([{ type: "REMATCH_READY", roomId: rematchRoomId }]);
    expect(readySent(SPECTATOR)).toEqual([]);
    const [ready] = readySent(GUEST);
    expect(guestTokenOf(ready)).toMatchObject({ sub: GUEST, isGuest: true, display_name: "Gäst" });
    expect(secondGuestSocket.sent.filter(m => m.type === "REMATCH_READY")).toEqual([ready]);
    // Nothing else carries it: no broadcast to the room, no other message.
    expect(JSON.stringify(broadcasts)).not.toContain(ready.guestToken);
    for (const id of [WHITE, SPECTATOR]) {
      expect(JSON.stringify(live[id].sent)).not.toContain(ready.guestToken);
    }
  });

  test("a guest's later request for the made room brings a fresh token too", async () => {
    await putRoom(humanGuestRoom());
    await rematch(WHITE);
    await rematch(GUEST);
    const { rematchRoomId } = await getRoom(OLD);

    const ws = fakeWs();
    await rematch(GUEST, "REMATCH", ws);
    expect(ws.sent).toHaveLength(1);
    expect(ws.sent[0]).toMatchObject({ type: "REMATCH_READY", roomId: rematchRoomId });
    expect(guestTokenOf(ws.sent[0]).sub).toBe(GUEST);

    const ws2 = fakeWs();
    await rematch(WHITE, "REMATCH", ws2);
    expect(ws2.sent).toEqual([{ type: "REMATCH_READY", roomId: rematchRoomId }]);
  });

  // Rooms from before playerInfo.isGuest: one guest, found by guestColor
  // (default black). See isGuestSeat in handlers.js.
  test("in a room from before the guest flags, the guest seat is found by guestColor", async () => {
    await putRoom(finishedRoom({
      hasGuest: true,
      players:    { white: WHITE, black: GUEST },
      playerInfo: { white: { display_name: "Alice", avatar_url: null }, black: { display_name: "Gäst", avatar_url: null } },
    }));
    await rematch(WHITE);
    await rematch(GUEST);

    const { rematchRoomId } = await getRoom(OLD);
    expect(readySent(WHITE)).toEqual([{ type: "REMATCH_READY", roomId: rematchRoomId }]);
    expect(guestTokenOf(readySent(GUEST)[0])).toMatchObject({ sub: GUEST, isGuest: true, display_name: "Gäst" });
    // The signed-in host is written to the games row, the guest is not.
    expect(inserts()[0][1]).toEqual([rematchRoomId, WHITE, 3]);
    expect(query.mock.calls.some(([sql]) => /SET black_id/.test(sql))).toBe(false);
  });

  test("in an AI room from before the guest flags, guestColor white makes white the guest", async () => {
    await putRoom(aiRoom({
      createdBy: GUEST, hasGuest: true, guestColor: "white",
      players:    { white: GUEST, black: AI_USER_ID },
      playerInfo: { white: { display_name: "Gäst", avatar_url: null }, black: AI_DISPLAY },
    }));
    await rematch(GUEST);

    expect(guestTokenOf(readySent(GUEST)[0]).sub).toBe(GUEST);
    expect(inserts()[0][0]).toMatch(/VALUES \(\$1, NULL, \$2, \$3\)/);
  });

  test("REMATCH_READY goes out before the state broadcast", async () => {
    // So the page is sent on with the fresh token, not by seeing
    // rematchRoomId in ROOM_STATE and copying the old one.
    await putRoom(humanGuestRoom());
    await rematch(WHITE);
    events.length = 0;
    await rematch(GUEST);
    const firstBroadcast = events.findIndex(e => e.broadcastState === OLD);
    const lastReady = events.map(e => e.sent?.type).lastIndexOf("REMATCH_READY");
    expect(firstBroadcast).toBeGreaterThan(lastReady);
    expect(lastReady).toBeGreaterThanOrEqual(0);
  });

  test("is never logged", async () => {
    const lines = [];
    const spies = ["log", "error", "warn", "info"].map(m =>
      jest.spyOn(console, m).mockImplementation((...a) => lines.push(a.join(" "))));
    try {
      await putRoom(humanGuestRoom());
      await rematch(WHITE);
      await rematch(GUEST);
    } finally {
      spies.forEach(s => s.mockRestore());
    }
    const [ready] = readySent(GUEST);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(ready.guestToken);
  });
});
