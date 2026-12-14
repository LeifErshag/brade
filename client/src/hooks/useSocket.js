import { useEffect, useRef, useCallback } from "react";
import { clientLog, describeError } from "../remoteLog.js";

// Reconnect backoff: 1s, 2s, 4s, 8s, 16s, then capped at 30s (plus jitter).
// The cap stays well under the server's 60s disconnect-forfeit grace, so a
// reconnect always lands before the player is forfeited.
const BASE_DELAY = 1000;
const MAX_DELAY  = 30000;

// Close codes the server uses to reject a connection for good (see ws/server.js).
// Retrying these just loops forever, so we surface the failure instead.
const TERMINAL_CODES = new Set([4001, 4002, 4003]); // bad token / bad room / room not found

// 1008 (policy violation: too many messages) and 1009 (message too big):
// the server closed the socket over what this client sent (issue #292). That
// should never happen in normal play, so it is not terminal: giving up would
// forfeit a game over a client bug. But the socket did open, which resets the
// normal backoff, so a client that does it again on every reconnect would
// come back every second. Each such close in a row doubles a separate minimum
// wait instead (2s, 4s, 8s, 16s, then 30s), which only a close for another
// reason resets.
const POLICY_CODES = new Set([1008, 1009]);

export function useSocket({ roomId, token, onMessage, onOpen, onClose, onReconnecting }) {
  const ws          = useRef(null);
  const onMsgRef    = useRef(onMessage);
  const onOpenRef   = useRef(onOpen);
  const onCloseRef  = useRef(onClose);
  const onReconnRef = useRef(onReconnecting);
  onMsgRef.current    = onMessage;
  onOpenRef.current   = onOpen;
  onCloseRef.current  = onClose;
  onReconnRef.current = onReconnecting;

  const attempts       = useRef(0);
  const reconnectTimer = useRef(null);
  const connectedAt    = useRef(null);
  const policyCloses   = useRef(0); // 1008/1009 closes in a row, see POLICY_CODES

  const send = useCallback((msg) => {
    if (ws.current?.readyState === WebSocket.OPEN) {
      ws.current.send(JSON.stringify(msg));
      return true;
    }
    clientLog.warn("[ws] send dropped — socket not open", { readyState: ws.current?.readyState ?? null, type: msg?.type });
    return false;
  }, []);

  useEffect(() => {
    if (!roomId || !token) return;

    const base = import.meta.env.VITE_API_URL || window.location.origin;
    const url  = `${base.replace(/^http/, "ws")}/ws?room=${roomId}&token=${token}`;

    function scheduleReconnect() {
      const backoff = BASE_DELAY * 2 ** Math.max(attempts.current - 1, policyCloses.current);
      const delay  = Math.min(backoff, MAX_DELAY);
      const jitter = Math.round(delay * 0.25 * Math.random());
      const wait   = delay + jitter;
      // Info only: the close that caused it is already reported.
      clientLog.info(`[ws] reconnecting in ${wait}ms (next attempt ${attempts.current + 1})`);
      onReconnRef.current?.();
      reconnectTimer.current = setTimeout(connect, wait);
    }

    function connect() {
      attempts.current += 1;
      const attempt   = attempts.current;
      const startedAt = Date.now();
      clientLog.info(`[ws] connecting — attempt ${attempt}, room ${roomId}, ${new Date().toISOString()}`);

      let socket;
      try {
        socket = new WebSocket(url);
      } catch (err) {
        clientLog.error("[ws] WebSocket constructor threw", { attempt, message: err?.message ?? String(err) });
        scheduleReconnect();
        return;
      }
      ws.current = socket;

      socket.onopen = () => {
        connectedAt.current = Date.now();
        clientLog.info(`[ws] connected in ${connectedAt.current - startedAt}ms (attempt ${attempt})`);
        attempts.current = 0; // reset backoff after a successful connection
        onOpenRef.current?.();
      };

      socket.onmessage = (e) => {
        try {
          onMsgRef.current(JSON.parse(e.data));
        } catch (err) {
          // The start of the message goes to the server log. Messages carry
          // room state, no chat, but REMATCH_READY can carry a guest's token.
          // remoteLog masks a whole JWT, not one cut off at 200 characters,
          // so a message that mentions a token is not sent at all.
          const raw  = String(e.data);
          const data = /token/i.test(raw) ? "[not logged: may carry a token]" : raw.slice(0, 200);
          clientLog.error("[ws] could not handle message", { message: describeError(err), data });
        }
      };

      socket.onerror = () => {
        // Browsers expose almost no detail on the error event; the close event
        // that follows carries the code/reason, logged in onclose below.
        // Not sent: the close that follows is.
        clientLog.error(`[ws] socket error (attempt ${attempt}, room ${roomId}) — see following close event for code/reason`, undefined, { remote: false });
      };

      socket.onclose = (e) => {
        const liveMs = connectedAt.current ? Date.now() - connectedAt.current : 0;
        connectedAt.current = null;
        clientLog.warn("[ws] closed", { code: e.code, reason: e.reason || null, wasClean: e.wasClean, liveMs, attempt });
        onCloseRef.current?.();

        if (TERMINAL_CODES.has(e.code)) {
          clientLog.error("[ws] giving up — server rejected the connection", { code: e.code, reason: e.reason || null });
          return;
        }
        policyCloses.current = POLICY_CODES.has(e.code) ? policyCloses.current + 1 : 0;
        scheduleReconnect();
      };
    }

    connect();

    // Cleanup on unmount / dependency change: null the handlers first so the
    // intentional close doesn't trigger a reconnect, then close the socket.
    return () => {
      clearTimeout(reconnectTimer.current);
      const s = ws.current;
      if (s) {
        s.onopen = s.onmessage = s.onerror = s.onclose = null;
        s.close();
      }
      ws.current = null;
      // A new room or token starts afresh: 1008/1009 closes on the old one
      // say nothing about the new one (issue #296).
      attempts.current = 0;
      policyCloses.current = 0;
    };
  }, [roomId, token]);

  return { send };
}
