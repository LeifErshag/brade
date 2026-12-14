// ── gameState.rollCount (issue #281) ─────────────────────────────────────────
// Redis, Postgres and the WebSocket layer are replaced with in-memory fakes,
// and timers are faked so the AI's "thinking" delays run instantly.
//
// rollCount is the number of rolls made so far in the current game. Clients
// key their roll guard on it, so it must:
//   1. start at 0 in every new game;
//   2. go up by one with every accepted roll, a player's or the AI's, and be
//      part of the state clients receive;
//   3. stay unchanged when a ROLL is rejected;
//   4. work on saved state from before the field existed (missing = 0).

import { jest } from "@jest/globals";

// ── Fakes ────────────────────────────────────────────────────────────────────

const store = new Map();
const saves = []; // every room state written, in order: { key, room }
const fakeRedis = {
  get:    async (k) => store.get(k) ?? null,
  set:    async (k, v) => {
    store.set(k, v);
    saves.push({ key: k, room: JSON.parse(v) });
    return "OK";
  },
  expire: async () => 1,
  ttl:    async () => 100,
};

const query = jest.fn(async (sql) => {
  if (/SELECT elo FROM users/.test(sql)) return { rows: [{ elo: 1200 }] };
  return { rows: [] };
});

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

// What clients receive: every ROOM_STATE broadcast, as JSON would carry it.
const broadcastStates = [];
jest.unstable_mockModule("./server.js", () => ({
  rooms:           new Map(),
  userConnections: new Map(),
  send:            (ws, payload) => ws?.send?.(JSON.stringify(payload)),
  sendToUser:      () => {},
  broadcastToRoom: () => {},
  broadcastState:  (roomId, room) => broadcastStates.push({ roomId, room: JSON.parse(JSON.stringify(room)) }),
}));

// The search worker answers in real time, which the fake timers here do not
// wait for (#106); search on this thread instead.
jest.unstable_mockModule("../game/expectimaxThread.js", () => ({
  searchOffThread: async (gs, color) =>
    (await import("../game/expectimax.js")).computeBestTurnSequence(gs, color),
  stopSearchWorker: async () => {},
}));

const { handleMessage, triggerAiTurn } = await import("./handlers.js");
const { initGame, pathToIdx } = await import("../game/engine.js");
const { AI_USER_ID } = await import("../game/ai.js");

// ── Helpers ──────────────────────────────────────────────────────────────────

const WHITE_ID = "11111111-1111-1111-1111-111111111111";
const BLACK_ID = "22222222-2222-2222-2222-222222222222";
const WATCHER  = "33333333-3333-3333-3333-333333333333";

// A human-vs-human match in progress: white to roll from the opening position.
function humanRoom(roomId, gsOver = {}) {
  const gs = { ...initGame(), turn: "white", firstMove: false, ...gsOver };
  return {
    roomId,
    matchLength:  3,
    createdBy:    WHITE_ID,
    gameDbId:     "game-uuid",
    players:      { white: WHITE_ID, black: BLACK_ID },
    playerInfo:   { white: { display_name: "White" }, black: { display_name: "Black" } },
    ready:        { white: true, black: true },
    status:       "playing",
    score:        { white: 0, black: 0 },
    gameNum:      1,
    gameState:    gs,
  };
}

async function putRoom(room) {
  await fakeRedis.set(`room:${room.roomId}`, JSON.stringify(room));
}

async function getRoom(roomId) {
  return JSON.parse(await fakeRedis.get(`room:${roomId}`));
}

function savesOf(roomId) {
  return saves.filter((s) => s.key === `room:${roomId}`).map((s) => s.room);
}

function fakeWs() {
  const sent = [];
  return { sent, ws: { readyState: 1, send: (s) => sent.push(JSON.parse(s)) } };
}

async function roll(roomId, userId) {
  const { sent, ws } = fakeWs();
  await handleMessage({ msg: { type: "ROLL" }, userId, roomId, ws });
  return sent;
}

// Advance fake time in small steps, letting promises settle between timers.
async function runFor(ms) {
  for (let t = 0; t < ms; t += 100) await jest.advanceTimersByTimeAsync(100);
}

beforeEach(() => {
  jest.useFakeTimers();
  store.clear();
  saves.length = 0;
  broadcastStates.length = 0;
  query.mockClear();
});

afterEach(async () => {
  // Let any AI turn still in flight finish before the next test.
  await runFor(20_000);
  jest.useRealTimers();
});

// ── A new game ───────────────────────────────────────────────────────────────

test("a new game starts with rollCount 0", () => {
  expect(initGame().rollCount).toBe(0);
});

// ── A player's roll ──────────────────────────────────────────────────────────

describe("ROLL", () => {
  test("adds one to rollCount, in the saved state and in the state clients receive", async () => {
    await putRoom(humanRoom("RCOUNT01", { rollCount: 4 }));

    expect(await roll("RCOUNT01", WHITE_ID)).toEqual([]);

    const gs = (await getRoom("RCOUNT01")).gameState;
    expect(gs.rollCount).toBe(5);
    expect(broadcastStates.at(-1).room.gameState.rollCount).toBe(5);
  });

  test("counts from 0 when saved state has no rollCount", async () => {
    const room = humanRoom("RCOUNT02");
    delete room.gameState.rollCount;
    await putRoom(room);

    expect(await roll("RCOUNT02", WHITE_ID)).toEqual([]);

    expect((await getRoom("RCOUNT02")).gameState.rollCount).toBe(1);
  });

  test.each([
    ["from the player whose turn it is not", BLACK_ID, {},                  "Not your turn"],
    ["in the moving phase",                  WHITE_ID, { phase: "moving" }, "Not rolling phase"],
    ["from a spectator",                     WATCHER,  {},                  "Not a player"],
  ])("rejected %s leaves rollCount unchanged", async (_label, userId, gsOver, message) => {
    await putRoom(humanRoom("RCOUNT03", { rollCount: 4, ...gsOver }));
    const before = await fakeRedis.get("room:RCOUNT03");

    expect(await roll("RCOUNT03", userId)).toEqual([{ type: "ERROR", message }]);

    expect(await fakeRedis.get("room:RCOUNT03")).toBe(before);
    expect(broadcastStates).toEqual([]);
  });

  test("a second ROLL for the same chance is rejected and counts nothing", async () => {
    await putRoom(humanRoom("RCOUNT04", { rollCount: 4 }));
    await roll("RCOUNT04", WHITE_ID);

    expect(await roll("RCOUNT04", WHITE_ID)).toEqual([{ type: "ERROR", message: "Not rolling phase" }]);
    expect((await getRoom("RCOUNT04")).gameState.rollCount).toBe(5);
  });
});

// ── ROLL carrying the rollCount the client saw (issue #288) ─────────────────

async function rollWith(roomId, userId, rollCount) {
  const { sent, ws } = fakeWs();
  await handleMessage({ msg: { type: "ROLL", rollCount }, userId, roomId, ws });
  return sent;
}

describe("ROLL with rollCount", () => {
  test("rolls when the count is the current one", async () => {
    await putRoom(humanRoom("RSTALE01", { rollCount: 4 }));

    expect(await rollWith("RSTALE01", WHITE_ID, 4)).toEqual([]);

    expect((await getRoom("RSTALE01")).gameState).toMatchObject({ phase: "moving", rollCount: 5 });
    expect(broadcastStates).toHaveLength(1);
  });

  test("a second ROLL for a roll already made is ignored: no ERROR, but the sender gets the state", async () => {
    await putRoom(humanRoom("RSTALE02", { rollCount: 4 }));
    await rollWith("RSTALE02", WHITE_ID, 4);
    const after = await fakeRedis.get("room:RSTALE02");
    broadcastStates.length = 0;

    const sent = await rollWith("RSTALE02", WHITE_ID, 4);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "ROOM_STATE", spectatorCount: 0 });
    expect(sent[0].room).toEqual(JSON.parse(after));
    expect(await fakeRedis.get("room:RSTALE02")).toBe(after);
    expect(broadcastStates).toEqual([]);
  });

  test("a stale ROLL is ignored even when it is the sender's turn to roll again", async () => {
    // The count moved on (the opponent has rolled since), so this ROLL was
    // meant for an earlier chance and must not take the new one.
    await putRoom(humanRoom("RSTALE03", { rollCount: 6 }));
    const before = await fakeRedis.get("room:RSTALE03");

    const sent = await rollWith("RSTALE03", WHITE_ID, 4);

    expect(sent.map((m) => m.type)).toEqual(["ROOM_STATE"]);
    expect(await fakeRedis.get("room:RSTALE03")).toBe(before);
  });

  test("a count from state saved without rollCount is read as 0", async () => {
    const room = humanRoom("RSTALE04");
    delete room.gameState.rollCount;
    await putRoom(room);

    expect(await rollWith("RSTALE04", WHITE_ID, 0)).toEqual([]);
    expect((await getRoom("RSTALE04")).gameState.rollCount).toBe(1);
  });

  test("a rollCount that is not a whole number is ignored, as from an older client", async () => {
    await putRoom(humanRoom("RSTALE05", { rollCount: 4, phase: "moving" }));

    expect(await rollWith("RSTALE05", WHITE_ID, "3")).toEqual([{ type: "ERROR", message: "Not rolling phase" }]);
  });

  test("a spectator is still told it is not a player", async () => {
    await putRoom(humanRoom("RSTALE06", { rollCount: 4 }));

    expect(await rollWith("RSTALE06", WATCHER, 3)).toEqual([{ type: "ERROR", message: "Not a player" }]);
  });
});

// ── The AI's roll, and the next game of a match ─────────────────────────────

// Jan at the roll (as in aiNextGame.test.js): black's own checkers stand on
// all six of its entry points and five more are on the bar, so whatever the
// AI rolls it is jan (§10) and white wins the game.
function janOnRollState(rollCount) {
  const board = new Array(24).fill(0);
  for (let pos = 0; pos <= 5; pos++) board[pathToIdx("black", pos)] = -1;
  board[pathToIdx("black", 8)] = -4;
  board[pathToIdx("black", 14)] = 15;   // all white checkers, out of the way
  return {
    ...initGame(),
    board,
    bar:        { white: 0, black: 5 },
    turn:       "black",
    phase:      "rolling",
    moveSeq:    30,
    firstMove:  false,
    rollCount,
  };
}

test("the AI's rolls count too, and the next game of a match starts again from 0", async () => {
  await putRoom({
    roomId:      "RCOUNTAI",
    matchLength: 3,
    createdBy:   WHITE_ID,
    isAi:        true,
    gameDbId:    "game-uuid",
    players:     { white: WHITE_ID, black: AI_USER_ID },
    playerInfo:  { white: { display_name: "Human" }, black: { display_name: "Computer" } },
    ready:       { white: true, black: true },
    status:      "playing",
    score:       { white: 0, black: 0 },
    gameNum:     1,
    gameState:   janOnRollState(7),
  });

  triggerAiTurn("RCOUNTAI");
  await runFor(15_000);

  // The AI's jan roll ended game 1 (at rollCount 7). The loser (the AI)
  // starts game 2 from 0, and its first roll there makes it 1.
  const history = savesOf("RCOUNTAI");
  const game2 = history.filter((r) => r.gameNum === 2);
  expect(game2[0].gameState).toMatchObject({ turn: "black", phase: "rolling", rollCount: 0 });
  const aiMoving = game2.find((r) => r.gameState.turn === "black" && r.gameState.phase === "moving");
  expect(aiMoving.gameState.rollCount).toBe(1);

  // Clients were sent the counter with every state.
  expect(broadcastStates.length).toBeGreaterThan(0);
  for (const { room } of broadcastStates) {
    expect(typeof room.gameState.rollCount).toBe("number");
  }
});
