// ── Guest play: named guests, guest-hosted lobbies, user-only routes ─────────
// Postgres and Redis are replaced with in-memory fakes. A signed-out player
// picks a name, which goes into their guest token; they can host a human lobby
// (unrated, white_id NULL); and guest tokens are refused on routes that need a
// users row (rated games, matchmaking, profile and tournaments).

import { jest } from "@jest/globals";

const query = jest.fn(async (sql) =>
  (/^SELECT id FROM games/.test(sql) ? { rows: [{ id: "game-uuid" }] } : { rows: [] }));
jest.unstable_mockModule("../db/postgres.js", () => ({
  query,
  connectPostgres: async () => {},
}));

const store = new Map();
jest.unstable_mockModule("../db/redis.js", () => ({
  getRedis: () => ({
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => { store.set(k, v); return "OK"; },
    ttl: async () => 100,
  }),
  keys: {
    room: (id) => `room:${id}`,
    matchResult: (id) => `match:result:${id}`,
    matchQueue: () => "queue:match",
    matchInfo: (id) => `match:info:${id}`,
  },
  TTL: { room: 86400 },
}));

process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.CLIENT_ORIGIN = "http://client.test";

const { default: guestRouter } = await import("./guest.js");
const { default: gamesRouter } = await import("./games.js");
const { default: usersRouter } = await import("./users.js");
const { default: matchmakingRouter } = await import("./matchmaking.js");
const { default: tournamentsRouter } = await import("./tournaments.js");
const { signGuestToken, verifyAccessToken } = await import("../auth/tokens.js");
const { normalizeGuestName, isReservedGuestName } = await import("./guestName.js");
const { default: express } = await import("express");

let server, base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/guest", guestRouter);
  app.use("/api/games", gamesRouter);
  app.use("/api/users", usersRouter);
  app.use("/api/matchmaking", matchmakingRouter);
  app.use("/api/tournaments", tournamentsRouter);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((resolve) => {
  server.closeAllConnections();
  server.close(resolve);
}));

beforeEach(() => {
  store.clear();
  query.mockClear();
});

const post = (path, body, headers = {}) => fetch(`${base}${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: body === undefined ? undefined : JSON.stringify(body),
});

describe("POST /api/guest", () => {
  test("puts the trimmed name into the guest token", async () => {
    const res = await post("/api/guest", { displayName: "  Kalle  " });
    expect(res.status).toBe(200);
    const { token, guestId } = await res.json();
    const payload = verifyAccessToken(token);
    expect(payload).toMatchObject({ sub: guestId, isGuest: true, display_name: "Kalle" });
  });

  test("defaults to Guest when no body is sent", async () => {
    const res = await fetch(`${base}/api/guest`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(verifyAccessToken((await res.json()).token).display_name).toBe("Guest");
  });

  test.each([["empty", "   "], ["too long", "x".repeat(31)], ["not a string", 42],
    ["only zero-width characters", "\u200B\u200D\uFEFF"]])(
    "rejects a name that is %s", async (_label, displayName) => {
      const res = await post("/api/guest", { displayName });
      expect(res.status).toBe(400);
    });

  test("strips invisible characters and collapses whitespace", async () => {
    const res = await post("/api/guest", { displayName: "\u202EKa\u200Blle\u00A0\u00A0 Anka\u0007" });
    expect(res.status).toBe(200);
    expect(verifyAccessToken((await res.json()).token).display_name).toBe("Kalle Anka");
  });

  test.each(["Computer", "computer", " COMPUTER ", "Com\u200Bputer", "\uFF23omputer", "Datorn", "dator"])(
    "rejects the AI's name %j", async (displayName) => {
      const res = await post("/api/guest", { displayName });
      expect(res.status).toBe(400);
      expect((await res.json()).issues[0].message).toBe("Name reserved");
    });
});

describe("normalizeGuestName / isReservedGuestName", () => {
  test("normalises full-width letters and keeps ordinary names", () => {
    expect(normalizeGuestName("\uFF2B\uFF41\uFF4C\uFF4C\uFF45")).toBe("Kalle");
    expect(normalizeGuestName("  Åsa  Öberg ")).toBe("Åsa Öberg");
    expect(isReservedGuestName("Computer 2")).toBe(false);
    expect(isReservedGuestName("Åsa")).toBe(false);
    expect(isReservedGuestName("\u2060Computer")).toBe(true);
  });
});

describe("POST /api/games/guest", () => {
  test("creates an unrated lobby hosted by the guest", async () => {
    const res = await post("/api/games/guest", { matchLength: 3, displayName: "Kalle" });
    expect(res.status).toBe(201);
    const { roomId, inviteUrl, token, guestId } = await res.json();
    expect(roomId).toMatch(/^[A-Z0-9]{8}$/);
    expect(inviteUrl).toBe(`http://client.test/game/${roomId}`);
    expect(verifyAccessToken(token)).toMatchObject({ sub: guestId, isGuest: true, display_name: "Kalle" });

    const room = JSON.parse(store.get(`room:${roomId}`));
    expect(room).toMatchObject({
      matchLength: 3,
      createdBy:   guestId,
      hasGuest:    true,
      status:      "waiting",
      players:     { white: guestId, black: null },
      playerInfo:  { white: { display_name: "Kalle", isGuest: true }, black: null },
    });

    const sql = query.mock.calls.map(([s, p]) => [s, p]);
    expect(sql).toHaveLength(1);
    expect(sql[0][0]).toMatch(/INSERT INTO games \(room_id, white_id, match_length\) VALUES \(\$1, NULL, \$2\)/);
    expect(sql[0][1]).toEqual([roomId, 3]);
    for (const [s] of sql) expect(s).not.toMatch(/users/i);
  });

  test("requires a name", async () => {
    expect((await post("/api/games/guest", { matchLength: 5 })).status).toBe(400);
    expect((await post("/api/games/guest", { matchLength: 5, displayName: " " })).status).toBe(400);
    expect(store.size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});

test("POST /api/games/ai-guest uses the chosen name", async () => {
  const res = await post("/api/games/ai-guest", { matchLength: 1, displayName: "Kalle" });
  expect(res.status).toBe(201);
  const { roomId, token } = await res.json();
  expect(verifyAccessToken(token).display_name).toBe("Kalle");
  const room = JSON.parse(store.get(`room:${roomId}`));
  expect(room.playerInfo.white).toMatchObject({ display_name: "Kalle", isGuest: true });

  // Unrated: the games row writes no ELO columns.
  const insert = query.mock.calls.find(([s]) => /INSERT INTO games/.test(s));
  expect(insert[0]).not.toMatch(/elo/i);
  expect(insert[1]).toEqual([roomId, "00000000-0000-0000-0000-000000000001", 1]);
});

test("POST /api/games/ai-guest refuses the AI's name", async () => {
  const res = await post("/api/games/ai-guest", { matchLength: 1, displayName: "computer" });
  expect(res.status).toBe(400);
  expect(store.size).toBe(0);
  expect(query).not.toHaveBeenCalled();
});

describe("guest tokens on user-only routes", () => {
  const auth = { Authorization: `Bearer ${signGuestToken("44444444-4444-4444-4444-444444444444", "Kalle")}` };

  // Every row fills the body slot: jest would treat a missing one as `done`.
  test.each([
    ["POST", "/api/games", { matchLength: 5 }],
    ["POST", "/api/matchmaking/join", { matchLength: 5 }],
    ["GET",  "/api/users/me", null],
    ["PATCH", "/api/users/me", { display_name: "X" }],
    ["GET",  "/api/users/search?q=ab", null],
    ["POST", "/api/tournaments", { name: "Cup" }],
    ["POST", "/api/tournaments/55555555-5555-5555-5555-555555555555/join", {}],
    ["POST", "/api/tournaments/55555555-5555-5555-5555-555555555555/start", {}],
  ])("%s %s is forbidden", async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json", ...auth } : auth,
      body: body ? JSON.stringify(body) : undefined,
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Forbidden");
    expect(query).not.toHaveBeenCalled();
  });
});

describe("GET /api/games/:roomId", () => {
  const HOST = "66666666-6666-6666-6666-666666666666";
  const room = (status) => ({
    roomId:      "ROOM0001",
    status,
    matchLength: 3,
    players:     { white: HOST, black: null },
    playerInfo:  { white: { display_name: "Host", avatar_url: null }, black: null },
  });

  test.each(["waiting", "playing"])(
    "signed out: a %s room reports only that it exists", async (status) => {
      store.set("room:ROOM0001", JSON.stringify(room(status)));
      const res = await fetch(`${base}/api/games/ROOM0001`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ roomId: "ROOM0001", status });
    });

  test("signed out: a missing room is 404", async () => {
    const res = await fetch(`${base}/api/games/NOPE0001`);
    expect(res.status).toBe(404);
  });

  test("signed out: a malformed room id is 400", async () => {
    const res = await fetch(`${base}/api/games/abc`);
    expect(res.status).toBe(400);
  });

  test("an invalid token is still refused", async () => {
    store.set("room:ROOM0001", JSON.stringify(room("waiting")));
    const res = await fetch(`${base}/api/games/ROOM0001`, { headers: { Authorization: "Bearer nope" } });
    expect(res.status).toBe(401);
  });

  test("with a token, a waiting room returns the full lobby info", async () => {
    store.set("room:ROOM0001", JSON.stringify(room("waiting")));
    const auth = { Authorization: `Bearer ${signGuestToken("44444444-4444-4444-4444-444444444444", "Kalle")}` };
    const res = await fetch(`${base}/api/games/ROOM0001`, { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ roomId: "ROOM0001", status: "waiting", matchLength: 3, players: { white: HOST } });
  });

  test("with a token, a room in progress is 403 for a non-participant", async () => {
    store.set("room:ROOM0001", JSON.stringify(room("playing")));
    const auth = { Authorization: `Bearer ${signGuestToken("44444444-4444-4444-4444-444444444444", "Kalle")}` };
    const res = await fetch(`${base}/api/games/ROOM0001`, { headers: auth });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Forbidden");
  });
});
