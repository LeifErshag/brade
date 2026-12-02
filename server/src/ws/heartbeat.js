// WebSocket heartbeat (issue #249).
//
// A client whose laptop sleeps or whose network drops can leave a half-open
// socket that still looks OPEN on the server until TCP gives up, which can
// take minutes. Until then the close handler never runs, so the disconnect
// forfeit never starts, and the player still counts as connected.
//
// Every interval the server pings each client. A client that has not answered
// the previous ping with a pong is terminated, which fires its "close" event
// (code 1006) and so runs the normal close handling. Browsers answer pings
// automatically; the client needs no code for this. A dead socket is thus
// noticed between one and two intervals after it stopped answering.

export const HEARTBEAT_INTERVAL_MS = 30_000;

// Starts the heartbeat on a ws WebSocketServer and returns a function that
// stops it. It also stops by itself when the server closes. onTimeout(ws) is
// called for each client terminated for missing a pong, before terminate().
export function startHeartbeat(wss, { intervalMs = HEARTBEAT_INTERVAL_MS, onTimeout } = {}) {
  // Sockets pinged since their last pong.
  const awaitingPong = new WeakSet();
  // Sockets that have our pong listener. It is added on a socket's first
  // sweep (no pong can be due before its first ping), so the heartbeat adds
  // no "connection" listener of its own.
  const tracked = new WeakSet();

  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (!tracked.has(ws)) {
        tracked.add(ws);
        ws.on("pong", () => awaitingPong.delete(ws));
      }
      if (awaitingPong.has(ws)) {
        awaitingPong.delete(ws);
        try { onTimeout?.(ws); } catch { /* logging must not stop the sweep */ }
        ws.terminate();
        continue;
      }
      awaitingPong.add(ws);
      try {
        ws.ping();
      } catch {
        // Not open (e.g. already closing): its close handling runs anyway.
      }
    }
  }, intervalMs);
  // Never keep the process alive just for the heartbeat.
  timer.unref?.();

  const stop = () => clearInterval(timer);
  wss.on("close", stop);
  return stop;
}
