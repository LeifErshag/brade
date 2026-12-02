// Creating AI and tutorial rooms. Shared by the REST routes that start a new
// game (routes/games.js) and by the "play again" handler (ws/handlers.js),
// so a rematch gets exactly the same room as a fresh start.

import { v4 as uuid } from "uuid";
import { getRedis, keys, TTL } from "../db/redis.js";
import { query } from "../db/postgres.js";
import { initGame } from "./engine.js";
import { AI_USER_ID, AI_DISPLAY } from "./ai.js";

export function newRoomId() {
  return uuid().slice(0, 8).toUpperCase();
}

// The AI system user must exist before a games row can reference it.
async function ensureAiUser() {
  await query(
    `INSERT INTO users (id, oauth_provider, oauth_id, display_name)
     VALUES ($1, 'system', 'computer', 'Computer')
     ON CONFLICT DO NOTHING`,
    [AI_USER_ID]
  );
}

// A rated (signed-in) or unrated (guest) match against the AI, already
// playing. White is the human, black the AI. Returns the new room id.
export async function createAiRoom({ playerId, playerInfo, matchLength, guest = false }) {
  const roomId = newRoomId();
  await ensureAiUser();

  const gs = initGame();
  gs.legalMoves = [];

  const roomState = {
    roomId,
    matchLength,
    createdBy:   playerId,
    isAi:        true,
    ...(guest ? { hasGuest: true, guestColor: "white" } : {}),
    players:     { white: playerId, black: AI_USER_ID },
    playerInfo:  { white: playerInfo, black: AI_DISPLAY },
    ready:       { white: true, black: true },
    status:      "playing",
    score:       { white: 0, black: 0 },
    gameNum:     1,
    gameState:   gs,
    createdAt:   Date.now(),
  };

  // Persist the game record. A guest has no users row, so white_id stays
  // NULL, and the game is unrated, so no ELO columns are written (like other
  // guest games). A signed-in player's game records both starting ELOs.
  if (guest) {
    await query(
      `INSERT INTO games (room_id, white_id, black_id, match_length)
       VALUES ($1, NULL, $2, $3)`,
      [roomId, AI_USER_ID, matchLength]
    );
  } else {
    await query(
      `INSERT INTO games (room_id, white_id, black_id, match_length, white_elo_before, black_elo_before)
       VALUES ($1, $2, $3, $4,
         (SELECT elo FROM users WHERE id = $2),
         1200)`,
      [roomId, playerId, AI_USER_ID, matchLength]
    );
  }
  const { rows: [gameRow] } = await query(
    `SELECT id FROM games WHERE room_id = $1`, [roomId]
  );
  roomState.gameDbId = gameRow.id;

  await getRedis().set(keys.room(roomId), JSON.stringify(roomState), "EX", TTL.room);
  return roomId;
}

// An unrated one-game tutorial against the random-move AI, already playing.
// No games row is created (see ws/handlers.js). Returns the new room id.
export async function createTutorialRoom({ playerId, playerInfo, guest = false }) {
  const roomId = newRoomId();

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

  await getRedis().set(keys.room(roomId), JSON.stringify(roomState), "EX", TTL.room);
  return roomId;
}
