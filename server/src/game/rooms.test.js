// ── The games row of an AI match (createAiRoom) ──────────────────────────────
// A signed-in player's match against the AI is rated: its games row records
// both starting ELOs (the player's from users, the AI's fixed 1200). A guest's
// match is unrated: white_id is NULL and no ELO column is written. Both REST
// (routes/games.js) and "play again" (ws/handlers.js) create AI rooms here.
//
// Postgres and Redis are fakes.

import { jest } from "@jest/globals";

const query = jest.fn(async (sql) =>
  (/^SELECT id FROM games/.test(sql) ? { rows: [{ id: "game-uuid" }] } : { rows: [] }));
jest.unstable_mockModule("../db/postgres.js", () => ({ query }));

const store = new Map();
jest.unstable_mockModule("../db/redis.js", () => ({
  getRedis: () => ({ set: async (k, v) => { store.set(k, v); return "OK"; } }),
  keys: { room: (id) => `room:${id}` },
  TTL:  { room: 86400 },
}));

const { createAiRoom } = await import("./rooms.js");
const { AI_USER_ID } = await import("./ai.js");

const PLAYER_ID = "11111111-1111-1111-1111-111111111111";
const PLAYER    = { display_name: "Bo", avatar_url: null };

beforeEach(() => {
  query.mockClear();
  store.clear();
});

const gamesInsert = () => {
  const inserts = query.mock.calls.filter(([sql]) => /INSERT INTO games/.test(sql));
  expect(inserts).toHaveLength(1);
  return inserts[0];
};

test("a signed-in player's AI match records both starting ELOs", async () => {
  const roomId = await createAiRoom({ playerId: PLAYER_ID, playerInfo: PLAYER, matchLength: 3 });

  const [sql, params] = gamesInsert();
  expect(sql).toMatch(
    /INSERT INTO games \(room_id, white_id, black_id, match_length, white_elo_before, black_elo_before\)/);
  // The player's current ELO, read in the same statement, and the AI's 1200.
  expect(sql).toMatch(/VALUES \(\$1, \$2, \$3, \$4,\s*\(SELECT elo FROM users WHERE id = \$2\),\s*1200\)/);
  expect(params).toEqual([roomId, PLAYER_ID, AI_USER_ID, 3]);

  const room = JSON.parse(store.get(`room:${roomId}`));
  expect(room).toMatchObject({ isAi: true, gameDbId: "game-uuid", players: { white: PLAYER_ID, black: AI_USER_ID } });
  expect(room.hasGuest).toBeUndefined();
});

test("a guest's AI match writes no ELO columns and no white_id", async () => {
  const roomId = await createAiRoom({ playerId: PLAYER_ID, playerInfo: PLAYER, matchLength: 1, guest: true });

  const [sql, params] = gamesInsert();
  expect(sql).toMatch(/INSERT INTO games \(room_id, white_id, black_id, match_length\)\s*VALUES \(\$1, NULL, \$2, \$3\)/);
  expect(sql).not.toMatch(/elo/i);
  expect(params).toEqual([roomId, AI_USER_ID, 1]);

  const room = JSON.parse(store.get(`room:${roomId}`));
  expect(room).toMatchObject({ isAi: true, hasGuest: true, guestColor: "white" });
});
