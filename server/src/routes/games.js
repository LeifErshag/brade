import { Router } from "express";
import { v4 as uuid } from "uuid";
import { z } from "zod";
import { requireAuth, requireUser } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { getRedis, keys, TTL } from "../db/redis.js";
import { query } from "../db/postgres.js";
import { initGame } from "../game/engine.js";
import { AI_USER_ID, AI_DISPLAY } from "../game/ai.js";
import { signGuestToken, verifyAccessToken } from "../auth/tokens.js";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { roomSnapshot } from "../ws/roomSnapshot.js";
import { GuestNameSchema } from "./guestName.js";

const router = Router();

const CreateGameSchema = z.object({
  matchLength: z.union([
    z.literal(1), z.literal(3), z.literal(5), z.literal(7),
  ]).default(5),
  opponent:     z.enum(["human", "ai"]).default("human"),
});

const CreateAiGuestGameSchema = z.object({
  matchLength: z.union([
    z.literal(1), z.literal(3), z.literal(5), z.literal(7),
  ]).default(5),
  displayName: GuestNameSchema.default("Guest"),
});

const CreateGuestGameSchema = z.object({
  matchLength: z.union([
    z.literal(1), z.literal(3), z.literal(5), z.literal(7),
  ]).default(5),
  displayName: GuestNameSchema,
});

// Tutorial games take no options: always one game vs the tutorial AI, which
// plays random legal moves (see ai.js). `.default` lets clients POST with no
// body at all.
const CreateTutorialSchema = z.object({}).strict().default({});

// ── POST /api/games — create a new game room ──────────────────────────────────
router.post("/", requireUser, validate(CreateGameSchema), asyncHandler(async (req, res) => {
  const { matchLength, opponent } = req.body;
  const isAi  = opponent === "ai";
  const roomId = uuid().slice(0, 8).toUpperCase();

  const { rows: [creator] } = await query(
    `SELECT display_name, avatar_url FROM users WHERE id = $1`,
    [req.userId]
  );

  const redis = getRedis();

  if (isAi) {
    // Ensure the AI system user exists in the DB (idempotent)
    await query(
      `INSERT INTO users (id, oauth_provider, oauth_id, display_name)
       VALUES ($1, 'system', 'computer', 'Computer')
       ON CONFLICT DO NOTHING`,
      [AI_USER_ID]
    );

    const gs = initGame();
    gs.legalMoves = [];

    const roomState = {
      roomId,
      matchLength,
      createdBy:   req.userId,
      isAi:        true,
      players:     { white: req.userId, black: AI_USER_ID },
      playerInfo:  {
        white: { display_name: creator?.display_name ?? "Player", avatar_url: creator?.avatar_url ?? null },
        black: AI_DISPLAY,
      },
      ready:     { white: true, black: true },
      status:    "playing",
      score:     { white: 0, black: 0 },
      gameNum:   1,
      gameState: gs,
      createdAt: Date.now(),
    };

    // Persist game record with both players and starting ELOs
    await query(
      `INSERT INTO games (room_id, white_id, black_id, match_length, white_elo_before, black_elo_before)
       VALUES ($1, $2, $3, $4,
         (SELECT elo FROM users WHERE id = $2),
         1200)`,
      [roomId, req.userId, AI_USER_ID, matchLength]
    );
    const { rows: [gameRow] } = await query(
      `SELECT id FROM games WHERE room_id = $1`, [roomId]
    );
    roomState.gameDbId = gameRow.id;

    await redis.set(keys.room(roomId), JSON.stringify(roomState), "EX", TTL.room);
    return res.status(201).json({ roomId, inviteUrl: null, isAi: true });
  }

  // ── Human vs human ────────────────────────────────────────────────────────
  const roomState = {
    roomId,
    matchLength,
    createdBy: req.userId,
    players:    { white: req.userId, black: null },
    playerInfo: {
      white: { display_name: creator?.display_name ?? "Player", avatar_url: creator?.avatar_url ?? null },
      black: null,
    },
    ready:     { white: false, black: false },
    status:    "waiting",
    gameState: null,
    createdAt: Date.now(),
  };

  await redis.set(keys.room(roomId), JSON.stringify(roomState), "EX", TTL.room);

  await query(
    `INSERT INTO games (room_id, white_id, match_length) VALUES ($1, $2, $3)`,
    [roomId, req.userId, matchLength]
  );

  const inviteUrl = `${process.env.CLIENT_ORIGIN}/game/${roomId}`;
  return res.status(201).json({ roomId, inviteUrl });
}));

// ── POST /api/games/guest — create a human lobby without logging in ─────────
// Issues a guest token in the same response. White = guest host; the opponent
// (guest or signed-in) takes black through the invite link. The room is
// flagged `hasGuest`, so the match is unrated (see ws/handlers.js).
router.post("/guest", validate(CreateGuestGameSchema), asyncHandler(async (req, res) => {
  const { matchLength, displayName } = req.body;
  const roomId  = uuid().slice(0, 8).toUpperCase();
  const guestId = uuid();
  const token   = signGuestToken(guestId, displayName);

  const roomState = {
    roomId,
    matchLength,
    createdBy:  guestId,
    hasGuest:   true,
    guestColor: "white",
    players:    { white: guestId, black: null },
    playerInfo: {
      white: { display_name: displayName, avatar_url: null, isGuest: true },
      black: null,
    },
    ready:     { white: false, black: false },
    status:    "waiting",
    gameState: null,
    createdAt: Date.now(),
  };

  const redis = getRedis();
  await redis.set(keys.room(roomId), JSON.stringify(roomState), "EX", TTL.room);

  // white_id NULL because the guest has no DB user row
  await query(
    `INSERT INTO games (room_id, white_id, match_length) VALUES ($1, NULL, $2)`,
    [roomId, matchLength]
  );

  const inviteUrl = `${process.env.CLIENT_ORIGIN}/game/${roomId}`;
  return res.status(201).json({ roomId, inviteUrl, token, guestId });
}));

// ── POST /api/games/ai-guest — create an AI game without logging in ──────────
// Issues a guest token in the same response. White = guest, Black = AI.
router.post("/ai-guest", validate(CreateAiGuestGameSchema), asyncHandler(async (req, res) => {
  const { matchLength, displayName: guestDisplayName } = req.body;
  const roomId  = uuid().slice(0, 8).toUpperCase();
  const guestId = uuid();
  const token   = signGuestToken(guestId, guestDisplayName);

  // Ensure the AI system user exists in the DB (idempotent)
  await query(
    `INSERT INTO users (id, oauth_provider, oauth_id, display_name)
     VALUES ($1, 'system', 'computer', 'Computer')
     ON CONFLICT DO NOTHING`,
    [AI_USER_ID]
  );

  const gs = initGame();
  gs.legalMoves = [];

  const roomState = {
    roomId,
    matchLength,
    createdBy:    guestId,
    isAi:         true,
    hasGuest:     true,
    guestColor:   "white",
    players:      { white: guestId, black: AI_USER_ID },
    playerInfo:   {
      white: { display_name: guestDisplayName, avatar_url: null, isGuest: true },
      black: AI_DISPLAY,
    },
    ready:     { white: true, black: true },
    status:    "playing",
    score:     { white: 0, black: 0 },
    gameNum:   1,
    gameState: gs,
    createdAt: Date.now(),
  };

  // Persist game record — white_id NULL because guest has no DB user row
  await query(
    `INSERT INTO games (room_id, white_id, black_id, match_length, white_elo_before, black_elo_before)
     VALUES ($1, NULL, $2, $3, NULL, 1200)`,
    [roomId, AI_USER_ID, matchLength]
  );
  const { rows: [gameRow] } = await query(
    `SELECT id FROM games WHERE room_id = $1`, [roomId]
  );
  roomState.gameDbId = gameRow.id;

  const redis = getRedis();
  await redis.set(keys.room(roomId), JSON.stringify(roomState), "EX", TTL.room);

  return res.status(201).json({ roomId, token, guestId, isAi: true });
}));

// ── POST /api/games/tutorial — start an unrated tutorial game vs the AI ──────
// Works logged in (Bearer token) or not (a guest token is issued). The room is
// flagged `isTutorial`: no `games` row is created, moves are not logged, and the
// game-over handler never touches ELO, wins or losses (see ws/handlers.js).
// The flag is set here, server-side, so the client has no say in it.
router.post("/tutorial", validate(CreateTutorialSchema), asyncHandler(async (req, res) => {
  let userId = null;
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    try {
      const payload = verifyAccessToken(header.slice(7));
      if (payload.isGuest !== true) userId = payload.sub;
    } catch {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
  }

  const roomId = uuid().slice(0, 8).toUpperCase();
  let playerId, playerInfo, guest = null;

  if (userId) {
    const { rows: [user] } = await query(
      `SELECT display_name, avatar_url FROM users WHERE id = $1`, [userId]
    );
    playerId   = userId;
    playerInfo = { display_name: user?.display_name ?? "Player", avatar_url: user?.avatar_url ?? null };
  } else {
    const guestId = uuid();
    guest      = { guestId, token: signGuestToken(guestId, "Guest") };
    playerId   = guestId;
    playerInfo = { display_name: "Guest", avatar_url: null, isGuest: true };
  }

  const gs = initGame();
  gs.turn       = "white"; // the learner always starts, so the opening explanations fit
  gs.legalMoves = [];

  const roomState = {
    roomId,
    matchLength:  1,
    createdBy:    playerId,
    isAi:         true,
    isTutorial:   true,
    players:      { white: playerId, black: AI_USER_ID },
    playerInfo:   { white: playerInfo, black: AI_DISPLAY },
    ready:        { white: true, black: true },
    status:       "playing",
    score:        { white: 0, black: 0 },
    gameNum:      1,
    gameState:    gs,
    gameDbId:     null, // deliberately no `games` row
    createdAt:    Date.now(),
  };
  if (guest) { roomState.hasGuest = true; roomState.guestColor = "white"; }

  const redis = getRedis();
  await redis.set(keys.room(roomId), JSON.stringify(roomState), "EX", TTL.room);

  return res.status(201).json({ roomId, isAi: true, isTutorial: true, ...(guest ?? {}) });
}));

// ── GET /api/games/active — signed-in user's games still in progress ─────────
// Lets the home page offer "rejoin" after a player has navigated away from a
// game. Candidates come from unfinished games rows; Redis is the authority on
// whether the room is still live (rows of expired/abandoned rooms keep
// ended_at NULL forever, as do never-started invite rooms; the lookback window
// keeps those from crowding a live game out of the limit). Registered before
// /:roomId so it isn't parsed as a room id.
router.get("/active", requireUser, asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT room_id FROM games
      WHERE (white_id = $1 OR black_id = $1) AND ended_at IS NULL
        AND started_at > now() - interval '7 days'
      ORDER BY started_at DESC
      LIMIT 20`,
    [req.userId]
  );
  if (rows.length === 0) return res.json([]);

  const raws = await getRedis().mget(...rows.map(r => keys.room(r.room_id)));
  const active = [];
  for (const [i, raw] of raws.entries()) {
    if (!raw) continue;
    let room;
    try { room = JSON.parse(raw); } catch { continue; }
    if (room.status !== "playing" || room.isTutorial) continue;
    const color = room.players?.white === req.userId ? "white"
                : room.players?.black === req.userId ? "black" : null;
    if (!color) continue;
    const oppColor = color === "white" ? "black" : "white";
    active.push({
      roomId:       rows[i].room_id,
      matchLength:  room.matchLength,
      isAi:         room.isAi ?? false,
      score:        room.score ?? { white: 0, black: 0 },
      color,
      opponentName: room.playerInfo?.[oppColor]?.display_name ?? null,
    });
  }
  return res.json(active);
}));

// ── GET /api/games/:roomId — get room info ────────────────────────────────────
// Without an Authorization header the caller is a signed-out player about to
// join as a guest: they only learn whether the room exists (and its status),
// so a mistyped code fails before they pick a name. A header that is present
// must be valid, as before.
const authIfPresent = (req, res, next) =>
  (req.headers.authorization ? requireAuth(req, res, next) : next());

router.get("/:roomId", authIfPresent, asyncHandler(async (req, res) => {
  const { roomId } = req.params;
  if (!/^[A-Z0-9]{8}$/.test(roomId)) {
    return res.status(400).json({ error: "Invalid room ID" });
  }
  const redis = getRedis();
  const raw = await redis.get(keys.room(roomId));
  if (!raw) return res.status(404).json({ error: "Room not found or expired" });
  const room = JSON.parse(raw);
  if (!req.userId) return res.json({ roomId, status: room.status });
  const isParticipant = [room.players.white, room.players.black].includes(req.userId);
  if (!isParticipant && room.status !== "waiting") {
    return res.status(403).json({ error: "Forbidden" });
  }
  return res.json({
    roomId:      room.roomId,
    status:      room.status,
    matchLength: room.matchLength,
    players:     room.players,
    playerInfo:  room.playerInfo,
    isAi:        room.isAi ?? false,
    isTutorial:  room.isTutorial ?? false,
  });
}));

// ── GET /api/games/:roomId/debug — dump full room state for debugging ─────────
// Returns the authoritative Redis room JSON plus live WS connection info, scoped
// to a single room. Gated to that room's players so game state isn't exposed to
// arbitrary authenticated users.
router.get("/:roomId/debug", requireAuth, asyncHandler(async (req, res) => {
  const { roomId } = req.params;
  if (!/^[A-Z0-9]{8}$/.test(roomId)) {
    return res.status(400).json({ error: "Invalid room ID" });
  }
  const snapshot = await roomSnapshot(roomId);
  if (!snapshot) return res.status(404).json({ error: "Room not found or expired" });
  const { players } = snapshot.room;
  if (![players.white, players.black].includes(req.userId)) return res.status(403).json({ error: "Forbidden" });
  return res.json(snapshot);
}));

// ── GET /api/games — current user's match history ─────────────────────────────
router.get("/", requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT g.id, g.room_id, g.win_type, g.monk,
            g.white_score, g.black_score, g.ended_at, g.match_length,
            g.white_id, g.black_id, g.winner_id,
            g.white_elo_before, g.white_elo_after,
            g.black_elo_before, g.black_elo_after,
            w.display_name AS white_name, b.display_name AS black_name
     FROM games g
     LEFT JOIN users w ON w.id = g.white_id
     LEFT JOIN users b ON b.id = g.black_id
     WHERE (g.white_id = $1 OR g.black_id = $1) AND g.ended_at IS NOT NULL
     ORDER BY g.ended_at DESC
     LIMIT 20`,
    [req.userId]
  );
  return res.json(rows);
}));

export default router;
