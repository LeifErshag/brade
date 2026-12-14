import { WebSocketServer } from "ws";
import { verifyAccessToken } from "../auth/tokens.js";
import {
  handleMessage, scheduleDisconnectForfeit, cancelDisconnectForfeit, triggerAiTurn, DISCONNECT_FORFEIT_MS,
} from "./handlers.js";
import { dropExpiredRematch } from "./rematchRoom.js";
import { getRedis, keys, TTL } from "../db/redis.js";
import { query } from "../db/postgres.js";
import { withRoomLock } from "./roomLock.js";
import { log } from "../log.js";
import { startHeartbeat } from "./heartbeat.js";

// rooms: Map<roomId, Set<{ws, userId}>>
export const rooms = new Map();
// userConnections: Map<userId, Set<ws>> — for in-app invite delivery
export const userConnections = new Map();
// inFlightConnections: Map<`${roomId}:${userId}`, number> — connects still
// inside handleConnection (not yet registered in rooms, not yet given up)
export const inFlightConnections = new Map();
// pendingSeatReleases: Map<`${roomId}:${userId}`, {isGuest, hadGuest}> — a
// black seat auto-assigned to this user in this room that no connection of
// the user has used yet (none has registered since). It is given back once
// every in-flight connect of the user has settled without registering, and
// forgotten as soon as one registers. Only ever set while a connect is in
// flight, so entries never outlive the connects that created them.
const pendingSeatReleases = new Map();
// socketOwners: WeakMap<ws, {roomId, userId}> — the room and user of each
// socket registered in `rooms`, so the heartbeat can name a timed-out
// socket's player without scanning every room.
const socketOwners = new WeakMap();

// Test helper: number of seats still waiting to be released or confirmed.
export function pendingSeatReleaseCount() {
  return pendingSeatReleases.size;
}

// The largest message a client may send, in bytes (issue #292). A real
// client's largest is INVITE_PLAYER with a user id, under 100 bytes (MOVE,
// ROLL with rollCount and the rest are smaller), so this leaves ample
// headroom. ws's default is 100 MiB. ws closes a socket that sends more
// with 1009 (message too big) without handing the message on.
export const WS_MAX_PAYLOAD = 16 * 1024;

// Per-user connection limits (issue #296), checked before any Redis or
// Postgres work. The message rate limit below is per socket, so without a cap
// a client could open many sockets to multiply it, and every connect costs a
// room read, a TTL refresh and a ROOM_STATE broadcast.
//
// The client opens one socket per Game page, i.e. per tab (useSocket; the
// tutorial and spectating are Game pages too). A reload, a token refresh or a
// room change closes the old socket and opens a new one, and a socket whose
// network dropped (a laptop going to sleep) still counts until the heartbeat
// terminates it, one to two HEARTBEAT_INTERVAL_MS later. So one tab briefly
// holds two or three sockets at worst. Guests are no exception: each guest
// identity is its own random UUID (POST /api/guest and the guest game
// routes), so no two people share a userId.
//
// WS_MAX_CONNECTIONS_PER_USER: open sockets a user may hold at once, across
// all rooms. 20 is room for several tabs, each with stale sockets left by a
// flaky network, and is still only 20 x WS_RATE_PER_SEC messages a second.
export const WS_MAX_CONNECTIONS_PER_USER = 20;
// Connect attempts per user: a token bucket of WS_CONNECT_BURST, refilled at
// WS_CONNECT_PER_SEC (60 a minute). A client never reconnects faster than
// once a second per tab (useSocket's backoff starts at 1 s and a 1008 makes
// it wait at least 2 s), and normally connects once per page.
export const WS_CONNECT_BURST   = 60;
export const WS_CONNECT_PER_SEC = 1;
// A refused user is logged at most once per this long, with how many connects
// were refused since the last line, so a client looping on connect cannot
// flood the log.
export const WS_REFUSAL_LOG_MS = 10_000;
// A user's record is dropped on their last close if their bucket is full by
// then; otherwise the next connect at least this long after the last sweep
// sweeps it (no timer of its own).
const USER_LIMIT_SWEEP_MS = 60_000;
let sweptAt = Date.now();

// userLimits: Map<userId, {open, attempts, loggedAt, refused}> — open is the
// user's sockets counted against the cap and not yet closed; attempts is the
// connect-attempt bucket. A missing record means no socket and a full bucket.
const userLimits = new Map();

// Test helpers.
export function openConnectionCount(userId) {
  return userLimits.get(userId)?.open ?? 0;
}
export function userLimitCount() {
  return userLimits.size;
}
export function resetUserLimits() {
  userLimits.clear();
  sweptAt = Date.now();
}

function forgetIfIdle(userId, limits) {
  if (limits.open === 0 && limits.attempts.isFull() && userLimits.get(userId) === limits) {
    userLimits.delete(userId);
  }
}

// Forgets every user with no open socket whose bucket has refilled, at most
// once per USER_LIMIT_SWEEP_MS (or when the clock has stepped back).
function sweepUserLimits() {
  const now = Date.now();
  if (now - sweptAt < USER_LIMIT_SWEEP_MS && now >= sweptAt) return;
  sweptAt = now;
  for (const [userId, limits] of userLimits) forgetIfIdle(userId, limits);
}

// Counts the socket against the user's limits, or closes it with 1008 if the
// user is over one. The count is given back by the socket's "close" event,
// which ws fires exactly once for every socket however it ends (closed by
// either side, rejected later in the connect, terminated by the heartbeat),
// so a user can never be locked out by a leaked count. Returns whether the
// socket was admitted.
function admitConnection(ws, userId, roomId) {
  sweepUserLimits();
  let limits = userLimits.get(userId);
  if (!limits) {
    limits = {
      open: 0,
      attempts: createTokenBucket(WS_CONNECT_BURST, WS_CONNECT_PER_SEC),
      loggedAt: null,
      refused: 0,
    };
    userLimits.set(userId, limits);
  }

  // Checked first, so connects refused for the cap do not use up the bucket.
  const reason = limits.open >= WS_MAX_CONNECTIONS_PER_USER ? "too many connections"
               : !limits.attempts.take()                    ? "too many connects"
               : null;
  if (reason) {
    limits.refused += 1;
    const now = Date.now();
    // now < loggedAt: the clock stepped back; log rather than go quiet.
    if (limits.loggedAt === null || now - limits.loggedAt >= WS_REFUSAL_LOG_MS || now < limits.loggedAt) {
      // Truncated: the room has not been validated yet.
      log.warn(`WS rejected: ${reason}`, {
        userId, roomId: roomId.slice(0, 16), open: limits.open, refused: limits.refused,
      });
      limits.loggedAt = now;
      limits.refused = 0;
    }
    ws.close(1008, reason === "too many connections" ? "Too many connections" : "Too many connects");
    return false;
  }

  // A socket that has already closed will never fire "close" again: do not
  // count it (cannot happen for a socket from the "connection" event).
  if (ws.readyState === 3 /* CLOSED */) return true;
  limits.open += 1;
  ws.once("close", () => {
    limits.open -= 1;
    forgetIfIdle(userId, limits);
  });
  return true;
}

export function initWebSocketServer(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: "/ws", maxPayload: WS_MAX_PAYLOAD });

  wss.on("connection", (ws, req) => {
    // The connection handler is async: an error escaping it (e.g. Redis or
    // Postgres down) would be an unhandled rejection. Log it and close the
    // socket with 1011 (internal error) so the client can retry.
    handleConnection(ws, req).catch((err) => {
      log.error("WS connection error", { err });
      ws.close(1011, "Server error");
    });
  });

  // Terminates half-open sockets so their close handler runs (issue #249).
  startHeartbeat(wss, { onTimeout: logHeartbeatTimeout });

  log.info("WebSocket server initialised");
  return wss;
}

// Logs which player's socket missed its pong, when it has registered in a room.
function logHeartbeatTimeout(ws) {
  const owner = socketOwners.get(ws);
  if (owner) log.info("WS heartbeat timeout", { roomId: owner.roomId, userId: owner.userId });
  else log.info("WS heartbeat timeout");
}

export async function handleConnection(ws, req) {
  // First, before anything can throw or return: ws emits "error" when the
  // client breaks the protocol, e.g. a message over WS_MAX_PAYLOAD (ws then
  // closes the socket itself, with 1009). An "error" event with no listener
  // throws and would take the process down, also for a socket that is still
  // connecting or was rejected. The client is at fault, so this is a warning.
  // ids gets the room and user once they are known to be valid.
  const ids = {};
  ws.on("error", (err) => log.warn("WS error", { ...ids, code: err?.code, reason: err?.message }));

  const url    = new URL(req.url, "http://localhost");
  const token  = url.searchParams.get("token");
  const roomId = url.searchParams.get("room");
  let userId, isGuest = false, guestDisplayName = "Guest";

  if (!token || !roomId) {
    log.warn("WS rejected: missing token or room", { roomId: roomId?.slice(0, 16) });
    ws.close(4001, "Missing token or room"); return;
  }

  try {
    const payload = verifyAccessToken(token);
    userId = payload.sub;
    ids.userId = userId;
    if (payload.isGuest === true) {
      isGuest = true;
      guestDisplayName = payload.display_name ?? "Guest";
    }
  } catch (err) {
    // Expired tokens are normal (the client refreshes and reconnects), so
    // only the reason is logged, not a stack.
    log.warn("WS rejected: invalid token", { roomId: roomId.slice(0, 16), reason: err?.name });
    ws.close(4001, "Invalid token"); return;
  }

  // Per-user connection cap and connect rate (issue #296), before any Redis
  // or Postgres work.
  if (!admitConnection(ws, userId, roomId)) return;

  if (!/^[A-Z0-9]{8}$/.test(roomId)) {
    // Truncated: the value is whatever the client sent.
    log.warn("WS rejected: invalid room", { userId, roomId: roomId.slice(0, 16) });
    ws.close(4002, "Invalid room"); return;
  }
  ids.roomId = roomId;

  // Listen for messages from the start (synchronously, before the first
  // await): a client may send one as soon as the socket opens, and ws drops
  // messages nobody listens for. They wait in the inbox until the connection
  // has registered in the room (issue #288).
  const inbox = createInbox(ws, roomId, userId);

  // Count this connect as in flight (synchronously, before the first await)
  // until it has registered or given up, so a seat release can tell that the
  // same user has another connection on its way in.
  const flightKey = `${roomId}:${userId}`;
  inFlightConnections.set(flightKey, (inFlightConnections.get(flightKey) ?? 0) + 1);
  try {
    // The whole connect (seat assignment, release, registration and the
    // first ROOM_STATE broadcast) runs under the room's lock, so it cannot
    // lose or be overwritten by a concurrent room update, and the state it
    // broadcasts is never older than one another writer already sent.
    await withRoomLock(roomId, () => connectToRoom(ws, roomId, userId, isGuest, guestDisplayName, inbox));
  } finally {
    // A connect that did not register (it threw, the room was not found, or
    // the socket closed meanwhile) drops what the client sent early.
    inbox.drop();
    const n = inFlightConnections.get(flightKey) - 1;
    if (n > 0) inFlightConnections.set(flightKey, n);
    else inFlightConnections.delete(flightKey);
    // When the user's last in-flight connect to this room has settled and a
    // seat auto-assigned to them is still pending (no connection of theirs
    // registered), give it back now. This catches every way a section can
    // end without handling the pending release itself: it threw (e.g. its
    // Redis read failed after an earlier same-user connect had deferred the
    // release to it) or it returned early (e.g. room not found, 4003). It
    // also makes the in-section release redundant in today's orderings; that
    // one just releases a little sooner, before other queued sections run.
    // Re-checks happen inside releasePendingSeat, under the lock, so a new
    // connect that arrived meanwhile keeps the release deferred to itself.
    // Taking the lock is safe here (DEADLOCK RULE): this code runs after our
    // locked section has settled, not inside it.
    if (n <= 0 && pendingSeatReleases.has(flightKey)) {
      try {
        await withRoomLock(roomId, () => releasePendingSeat(roomId, userId, 0));
      } catch (err) {
        log.error("Seat release error", { roomId, userId, err });
      }
    }
  }
}

// Runs under the room's lock (see handleConnection). It must not take that
// lock again: triggerAiTurn and the messages inbox.ready() hands on below are
// fire-and-forget, so they only queue, and releasePendingSeat runs inside
// this same locked section.
async function connectToRoom(ws, roomId, userId, isGuest, guestDisplayName, inbox) {
  const redis = getRedis();
  const rawRoom = await redis.get(keys.room(roomId));
  if (!rawRoom) {
    log.warn("WS rejected: room not found", { roomId, userId });
    ws.close(4003, "Room not found"); return;
  }

  let room = JSON.parse(rawRoom);
  // Reset TTL on every connect so active rooms never expire mid-session
  await redis.expire(keys.room(roomId), TTL.room);
  // A finished room can outlive its rematch room (see dropExpiredRematch):
  // forget a rematch room that has expired before the state is broadcast.
  await dropExpiredRematch(redis, roomId, room);

  // Auto-assign black seat if empty and this is not the white player.
  // Tournament rooms always have both seats pre-assigned — skip for them.
  if (!room.tournamentId && !room.players.black && room.players.white !== userId) {
    const hadGuest = room.hasGuest === true;
    let blackInfo;
    if (isGuest) {
      blackInfo = { display_name: guestDisplayName, avatar_url: null, isGuest: true };
    } else {
      const { rows: [player] } = await query(
        `SELECT display_name, avatar_url FROM users WHERE id = $1`,
        [userId]
      );
      blackInfo = {
        display_name: player?.display_name ?? "Player",
        avatar_url:   player?.avatar_url   ?? null,
      };
    }
    room.players.black    = userId;
    room.playerInfo       = room.playerInfo ?? { white: null, black: null };
    room.playerInfo.black = blackInfo;
    if (isGuest) room.hasGuest = true;
    await redis.set(keys.room(roomId), JSON.stringify(room), "EX", TTL.room);
    // Unused until a connection of this user registers (see below).
    pendingSeatReleases.set(`${roomId}:${userId}`, { isGuest, hadGuest });
  }

  // The client may have disconnected while we awaited Redis/Postgres above.
  // Its "close" event has then already fired, before our close listener
  // existed, so registering it now would leave rooms/userConnections entries
  // that are never cleaned up. Nothing on the registration path below
  // awaits, so this check suffices.
  // Returning before cancelDisconnectForfeit keeps any pending forfeit.
  if (ws.readyState !== 1 /* OPEN */) {
    // If a seat auto-assigned to this user (by this connect or an earlier
    // one of theirs that also dropped) is still unused, give it back instead
    // of leaving it held by a gone client, unless another connect of theirs
    // is still in flight; the last of those to settle then releases it.
    if (pendingSeatReleases.has(`${roomId}:${userId}`)) await releasePendingSeat(roomId, userId, 1);
    return;
  }

  // This connection registers below, so a seat assigned to the user is now in
  // use: it must not be released later, even when this connection closes.
  pendingSeatReleases.delete(`${roomId}:${userId}`);

  // Cancel any pending disconnect forfeit for this player
  const reconnectColor = room.players.white === userId ? "white"
                       : room.players.black === userId ? "black" : null;
  if (reconnectColor && room.status === "playing") {
    cancelDisconnectForfeit(roomId, reconnectColor);
  }

  // Add to rooms and userConnections before broadcasting so count is accurate
  if (!rooms.has(roomId)) rooms.set(roomId, new Set());
  const client = { ws, userId };
  rooms.get(roomId).add(client);
  socketOwners.set(ws, { roomId, userId });

  if (!userConnections.has(userId)) userConnections.set(userId, new Set());
  userConnections.get(userId).add(ws);

  log.info("WS connected", { roomId, userId, guest: isGuest || undefined, status: room.status });

  // Send full room state to every client in the room (including new arrival)
  broadcastState(roomId, room);

  // If this is an AI game and it's the AI's turn, kick it off. This covers the
  // game created with the AI going first before any WebSocket connection
  // existed to trigger the normal ROLL/MOVE flow, and an AI turn left half
  // played (black "moving" with moves left) after its retries gave up, e.g.
  // Redis was down for longer than the backoff (issue #79). aiRoll resumes
  // such a turn with the dice already rolled; it never re-rolls. If a turn
  // is still running, this only asks it for a rerun.
  const gs = room.gameState;
  const aiToRoll = gs?.phase === "rolling";
  const aiMidTurn = gs?.phase === "moving" && gs.legalMoves?.length > 0 && gs.dice?.length > 0;
  if (room.isAi && room.status === "playing" && gs?.turn === "black" && (aiToRoll || aiMidTurn)) {
    triggerAiTurn(roomId).catch(err => log.error("AI first-turn error", { roomId, err }));
  }

  // Handle the messages the client sent while it was connecting, in order,
  // and every later one as it arrives. Each only queues on the room's lock
  // behind this section (fire-and-forget, see the DEADLOCK RULE), so the
  // client gets the ROOM_STATE above before any answer to them.
  inbox.ready();

  ws.on("close", async (code) => {
    log.info("WS disconnected", { roomId, userId, code });
    rooms.get(roomId)?.delete(client);
    if (rooms.get(roomId)?.size === 0) rooms.delete(roomId);
    socketOwners.delete(ws);

    userConnections.get(userId)?.delete(ws);
    if (userConnections.get(userId)?.size === 0) userConnections.delete(userId);

    broadcastToRoom(roomId, { type: "PLAYER_DISCONNECTED", userId });

    // Schedule a forfeit if a player disconnects mid-game, unless the same
    // user still has another open connection registered in this room (issue
    // #79). The check is made after the Redis read, right before scheduling,
    // with no await in between. A reconnect registers and cancels the forfeit
    // in one synchronous step too (connectToRoom), so whichever runs first,
    // no stale forfeit is left behind: a reconnect that registered during
    // our read makes us skip scheduling, and one that comes later cancels
    // what we scheduled. The forfeit delay counts from the drop, not from
    // when the read finished.
    const droppedAt = Date.now();
    const freshRaw = await getRedis().get(keys.room(roomId)).catch(() => null);
    if (!freshRaw) return;
    const freshRoom = JSON.parse(freshRaw);
    // A player who leaves the result page takes back their "play again"
    // offer, so the other player cannot start a match against someone who
    // is gone. The handler re-checks, under the lock, that they really have
    // no connection left (a quick reconnect keeps the offer).
    if (freshRoom.status === "finished") {
      const seat = freshRoom.players.white === userId ? "white"
                 : freshRoom.players.black === userId ? "black" : null;
      if (seat && freshRoom.rematch?.[seat] && !freshRoom.rematchRoomId) {
        handleMessage({ msg: { type: "REMATCH_CANCEL" }, userId, roomId, ws: null })
          .catch(err => log.error("Rematch cancel error", { roomId, userId, err }));
      }
      return;
    }
    if (freshRoom.status !== "playing") return;
    const dc = freshRoom.players.white === userId ? "white"
             : freshRoom.players.black === userId ? "black" : null;
    if (!dc) return;
    const stillConnected = [...(rooms.get(roomId) ?? [])]
      .some(c => c.userId === userId && c.ws.readyState === 1 /* OPEN */);
    if (stillConnected) return;
    // Only what is left of the forfeit delay since the drop.
    log.info("Disconnect forfeit scheduled", { roomId, userId, color: dc });
    scheduleDisconnectForfeit(roomId, dc, userId, DISCONNECT_FORFEIT_MS - (Date.now() - droppedAt));
  });
}

// ── Messages ──────────────────────────────────────────────────────────────────

// How much a client may send before its connection has registered in the
// room (issue #288). A real client sends at most a message or two (ROLL,
// REMATCH) in that time; anything beyond the cap is dropped, so a client
// cannot make the queue grow without limit while a connect is waiting.
export const MAX_EARLY_MESSAGES = 20;
export const MAX_EARLY_BYTES    = 64 * 1024;

// Per-connection message rate limit (issue #292): a token bucket that holds
// WS_RATE_BURST messages and refills at WS_RATE_PER_SEC. A real client sends
// one message per action: ROLL (a click or Space, once per roll), MOVE (two
// clicks each, at most four per turn), PASS, RESIGN, PLAYER_READY,
// START_GAME, INVITE_PLAYER, REMATCH and REMATCH_CANCEL (buttons), and after
// a reconnect at most a ROLL and a REMATCH again. There is no chat or undo.
// Even clicking as fast as a person can (well under 10 clicks a second, so
// under 5 MOVEs a second) stays far below the refill rate, and the burst
// covers a whole turn sent at once plus a reconnect's early queue. Against
// the AI the human's turns come back quickly, but still only one action per
// click. Messages over the limit are dropped before they are parsed.
export const WS_RATE_BURST   = 40;
export const WS_RATE_PER_SEC = 10;
// A drop burst ends once no message has been dropped for WS_FLOOD_QUIET_MS;
// each burst is logged once, when it starts. A client that has had
// WS_FLOOD_CLOSE_DROPS messages dropped in one burst keeps flooding and is
// closed with 1008 (policy violation). At twice the allowed rate that takes
// about 10 s; a client sending as fast as it can is closed at once.
export const WS_FLOOD_QUIET_MS    = 10_000;
export const WS_FLOOD_CLOSE_DROPS = 100;

// A token bucket that holds up to `burst` tokens and refills at `perSec`.
// take() takes one if there is one; isFull() tells whether it has refilled.
// The elapsed time is clamped at 0 (issue #296): Date.now() can step
// backwards (an NTP step, a VM migration, a resume), and a negative refill
// would leave the bucket empty for as long as the step, dropping everything.
// A step forwards only refills it early, never past `burst`. (Clamping
// rather than performance.now() keeps one clock that tests can drive.)
function createTokenBucket(burst, perSec) {
  let tokens = burst;
  let refilledAt = Date.now();
  const refill = () => {
    const now = Date.now();
    tokens = Math.min(burst, tokens + (Math.max(0, now - refilledAt) * perSec) / 1000);
    refilledAt = now;
  };
  return {
    take() {
      refill();
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    },
    isFull() {
      refill();
      return tokens >= burst;
    },
  };
}

// Returns allow(): whether one more message fits in the bucket (and takes it).
function createRateLimiter() {
  const bucket = createTokenBucket(WS_RATE_BURST, WS_RATE_PER_SEC);
  return () => bucket.take();
}

// Attaches the socket's message listener and holds the messages that arrive
// before ready() in arrival order. ready() hands them, then every later
// message, to handleMessage. drop() forgets them and removes the listener,
// unless ready() was called first; then it does nothing. The socket closing
// before ready() drops them too, so a connect that hangs (e.g. on the room
// lock or Redis) does not keep a closed socket's queue in memory. Every
// message, early or not, first passes the rate limit above.
function createInbox(ws, roomId, userId) {
  let queue = [];      // null once ready or dropped
  let queuedBytes = 0;
  let isReady = false;
  let overflowLogged = false;
  const allow = createRateLimiter();
  let burst = null;    // { dropped, lastDropAt } of the current drop burst
  let flooded = false; // closed for flooding: ignore everything after

  const dropQueue = () => {
    if (isReady || !queue) return;
    if (queue.length > 0) log.info("WS early messages dropped", { roomId, userId, count: queue.length });
    queue = null;
    ws.off("message", onMessage);
    ws.off("close", dropQueue);
  };

  const onLimited = () => {
    const now = Date.now();
    if (!burst || now - burst.lastDropAt >= WS_FLOOD_QUIET_MS) {
      burst = { dropped: 0, lastDropAt: now };
      log.warn("WS messages dropped: rate limit", { roomId, userId });
    }
    burst.dropped += 1;
    burst.lastDropAt = now;
    if (burst.dropped >= WS_FLOOD_CLOSE_DROPS) {
      flooded = true;
      log.warn("WS closed: message flood", { roomId, userId, dropped: burst.dropped });
      dropQueue();
      ws.close(1008, "Too many messages");
    }
  };

  const onMessage = (data) => {
    if (flooded) return;
    if (!allow()) { onLimited(); return; }
    if (isReady) { dispatchMessage(ws, roomId, userId, data); return; }
    if (!queue) return;
    const size = typeof data === "string" ? Buffer.byteLength(data) : (data?.byteLength ?? 0);
    if (queue.length >= MAX_EARLY_MESSAGES || queuedBytes + size > MAX_EARLY_BYTES) {
      if (!overflowLogged) {
        overflowLogged = true;
        log.warn("WS early message dropped: queue full", { roomId, userId, queued: queue.length });
      }
      return;
    }
    queue.push(data);
    queuedBytes += size;
  };
  ws.on("message", onMessage);
  ws.on("close", dropQueue);

  return {
    ready() {
      if (isReady || !queue) return;
      isReady = true;
      ws.off("close", dropQueue);
      const early = queue;
      queue = null;
      for (const data of early) dispatchMessage(ws, roomId, userId, data);
    },
    drop: dropQueue,
  };
}

// Parses one client message and hands it to handleMessage. handleMessage
// queues on the room's lock before its first await, so messages from one
// socket are handled in the order they are dispatched. Never rejects.
async function dispatchMessage(ws, roomId, userId, data) {
  let msg;
  try { msg = JSON.parse(data); } catch { return; }
  // A handler exception must never escape: an unhandled rejection here
  // would kill the process and drop every live game.
  try {
    await handleMessage({ msg, userId, roomId, ws });
  } catch (err) {
    // type is client input: keep it short.
    log.error("WS handler error", { roomId, userId, type: String(msg?.type).slice(0, 32), err });
    send(ws, { type: "ERROR", message: "Server error" });
  }
}

// Give back a black seat auto-assigned to a user none of whose connections
// to the room has registered since (see pendingSeatReleases). Runs under the
// room's lock (called from connectToRoom's section or from handleConnection's
// own locked call), so it must not take the lock itself.
//
// selfInFlight is how many of the user's in-flight connects belong to the
// caller (1 from inside a connect's section, 0 after it has settled). If more
// are in flight, the release is deferred to the last of them: e.g. a quick
// reconnect queued behind this lock reads the room with the seat already
// assigned, does not assign it again, and would otherwise leave it held if it
// drops too. If the user has an open registered connection here, the seat is
// in use and is kept. Re-reads the room (defensively, in case a writer
// outside the lock changed it), and keeps the seat if the room has left the
// lobby or the seat has changed hands.
async function releasePendingSeat(roomId, userId, selfInFlight) {
  const key = `${roomId}:${userId}`;
  const pending = pendingSeatReleases.get(key);
  if (!pending) return;
  if ((inFlightConnections.get(key) ?? 0) > selfInFlight) return; // deferred
  pendingSeatReleases.delete(key);

  const registered = [...(rooms.get(roomId) ?? [])]
    .some(c => c.userId === userId && c.ws.readyState === 1 /* OPEN */);
  if (registered) return;

  const redis = getRedis();
  const raw = await redis.get(keys.room(roomId));
  if (!raw) return;
  const room = JSON.parse(raw);
  if (room.status !== "waiting" || room.players.black !== userId) return;

  room.players.black = null;
  if (room.playerInfo) room.playerInfo.black = null;
  if (room.ready) room.ready.black = false;
  if (pending.isGuest && !pending.hadGuest) delete room.hasGuest;
  await redis.set(keys.room(roomId), JSON.stringify(room), "EX", TTL.room);
  broadcastState(roomId, room);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

export function send(ws, payload) {
  if (ws.readyState === 1) ws.send(JSON.stringify(payload));
}

// Signature changed: rooms is now module-level, no longer passed as argument
export function broadcastToRoom(roomId, payload, excludeUserId = null) {
  rooms.get(roomId)?.forEach(({ ws, userId }) => {
    if (userId !== excludeUserId) send(ws, payload);
  });
}

// Broadcasts ROOM_STATE with live spectator count (not persisted to Redis)
export function broadcastState(roomId, room) {
  const connected = rooms.get(roomId);
  const playerIds = [room.players.white, room.players.black].filter(Boolean);
  const spectatorCount = connected
    ? [...connected].filter(c => !playerIds.includes(c.userId)).length
    : 0;
  broadcastToRoom(roomId, { type: "ROOM_STATE", room, spectatorCount });
}

export function sendToUser(userId, payload) {
  userConnections.get(userId)?.forEach(ws => send(ws, payload));
}
