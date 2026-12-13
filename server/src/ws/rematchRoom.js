import { keys, TTL } from "../db/redis.js";
import { log } from "../log.js";

// A finished room keeps the id of its "Play again" room (rematchRoomId), but
// the two rooms expire separately, and every connect to the old room resets
// its TTL. So the old room can outlive the new one (issue #247).
//
// If the rematch room no longer exists in Redis, forget it and the offers
// that led to it, so the result page offers "Play again" again instead of a
// "Go to the new game" that ends in "Room not found". Changes and saves room
// in place; returns true if it did.
//
// Must run under roomId's lock and does not take it: its callers
// (handleRoomMessage's REMATCH and connectToRoom) already hold it. The
// rematch room's key is only read, so its lock is not needed: an expired
// room is practically never recreated under the same id (newRoomId picks a
// random id and does not check it against existing rooms, but with 16^8
// (about 4 billion) possible ids, hitting the one that expired is negligible).
export async function dropExpiredRematch(redis, roomId, room) {
  if (room.status !== "finished" || !room.rematchRoomId) return false;
  if (await redis.get(keys.room(room.rematchRoomId))) return false;
  log.info("Rematch room expired", { roomId, newRoomId: room.rematchRoomId });
  delete room.rematchRoomId;
  delete room.rematch;
  await redis.set(keys.room(roomId), JSON.stringify(room), "EX", TTL.room);
  return true;
}
