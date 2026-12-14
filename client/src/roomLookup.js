// What a room lookup (GET /api/games/:roomId) says about joining that room,
// shared by the start page's "Join with code" and the game page's invite
// screen so both report a bad code the same way. Returns null when the room
// can be opened, else a msg() descriptor ({ key } or { server }). The invite
// screen asks it only about a 404 or 400; other failures don't stop it.
//
// A 403 (a signed-in player who is not in a game that has already started or
// ended; signed out, the lookup never refuses an existing room) is not an
// error to report: the start page offers to watch that game instead, so it
// handles that status itself before asking here.
export async function roomLookupError(res) {
  if (res.ok) return null;
  if (res.status === 404) return { key: "home.roomNotFound" };
  const body = await res.json().catch(() => ({}));
  return typeof body?.error === "string" && body.error
    ? { server: body.error }
    : { key: "home.roomNotFound" };
}

// How long the invite screen waits for its lookup before it gives up and
// shows the name form, as it does after any other failed lookup.
export const ROOM_LOOKUP_TIMEOUT_MS = 5000;
