import { useState, useEffect, useCallback, useRef } from "react";
import { useParams, Link, useNavigate } from "react-router";
import { useAuth } from "../AuthContext.jsx";
import { useSocket } from "../hooks/useSocket.js";
import Board from "../components/Board.jsx";
import RulesDrawer from "../components/RulesDrawer.jsx";
import TutorialCoach from "../components/TutorialCoach.jsx";
import { OFFICIAL_RULES_URL } from "../components/RulesContent.jsx";
import LanguageToggle, { LanguageBar } from "../components/LanguageToggle.jsx";
import { useI18n } from "../i18n/I18nContext.jsx";
import { clearLogContext, setLogContext } from "../remoteLog.js";
import ReportProblem from "../components/ReportProblem.jsx";
import { GUEST_NAME_MAX, guestNameError, guestNameTooLong, loadGuestName, saveGuestName } from "../guestName.js";
import { ROOM_LOOKUP_TIMEOUT_MS, roomLookupError } from "../roomLookup.js";

const API = import.meta.env.VITE_API_URL ?? "";

// ── Styles ────────────────────────────────────────────────────────────────────
const S = {
  // Top-aligned (not vertically centred) so the board doesn't move when the
  // content above/below it changes height. Gutters shrink on narrow screens.
  page: {
    background: "#2a1400", minHeight: "100vh", display: "flex",
    alignItems: "flex-start", justifyContent: "center", fontFamily: "Georgia, serif",
    padding: "clamp(6px, 2vw, 16px)", boxSizing: "border-box",
  },
  card: {
    background: "#3a1a00", borderRadius: 12, padding: "clamp(10px, 2.5vw, 20px) clamp(8px, 3vw, 32px)",
    maxWidth: 860, width: "100%", boxSizing: "border-box",
  },
  header:   { display: "flex", alignItems: "center", gap: "4px 12px", marginBottom: 12, flexWrap: "wrap" },
  back:     { color: "#a07840", textDecoration: "none", fontSize: 13 },
  title:    { color: "#e8b86d", fontSize: "clamp(16px, 4.5vw, 22px)", margin: 0, flex: 1, whiteSpace: "nowrap" },
  matchLen: { color: "#a07840", fontSize: 13 },
  disconnected: { color: "#c0392b", fontSize: 11 },
  reconnecting: { color: "#d68910", fontSize: 11 },
  btnRules: {
    background: "#2a1400", color: "#e8b86d", border: "1px solid #6b3a10", borderRadius: 6,
    padding: "5px 12px", fontSize: 12, cursor: "pointer", fontFamily: "Georgia, serif",
  },

  players: { display: "flex", gap: 16, alignItems: "stretch", marginBottom: 16 },
  vsLabel: { color: "#6b3a10", fontSize: 20, display: "flex", alignItems: "center", flexShrink: 0 },
  pCard: {
    flex: 1, background: "#2a1400", borderRadius: 8, padding: "16px 12px",
    textAlign: "center", minHeight: 130,
  },
  pLabel:   { color: "#a07840", fontSize: 11, textTransform: "uppercase", letterSpacing: 1, marginBottom: 8 },
  avatar:   { width: 48, height: 48, borderRadius: "50%", border: "2px solid #6b3a10" },
  avatarPh: {
    width: 48, height: 48, borderRadius: "50%", border: "2px solid #6b3a10",
    background: "#6b3a10", display: "inline-flex", alignItems: "center", justifyContent: "center",
    color: "#e8b86d", fontSize: 20, margin: "0 auto",
  },
  pName:         { color: "#e8b86d", fontSize: 14, marginTop: 8 },
  you:           { color: "#a07840", fontSize: 11 },
  waiting:       { color: "#6b3a10", fontSize: 13, marginTop: 24 },
  readyBadge:    { display: "inline-block", marginTop: 6, padding: "2px 8px", borderRadius: 10, background: "#1a5c1a", color: "#7ddb7d", fontSize: 11 },
  notReadyBadge: { display: "inline-block", marginTop: 6, padding: "2px 8px", borderRadius: 10, background: "#4a2800", color: "#a07840", fontSize: 11 },

  spectators: { color: "#6b3a10", fontSize: 12, textAlign: "center", margin: "0 0 12px" },
  // Under the board during play: one compact line that fits inside the
  // board height budget in Board.jsx (100vh - 300px), so it never scrolls.
  spectatorsPlaying: {
    color: "#6b3a10", fontSize: 12, lineHeight: "16px", height: 16, textAlign: "center",
    margin: "2px 0 0", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
  },
  coachWrap:  { marginTop: 12 },

  actions:        { display: "flex", gap: 10, justifyContent: "center", marginBottom: 20, flexWrap: "wrap" },
  btnReady:       { background: "#1a5c1a", color: "#7ddb7d", border: "none", borderRadius: 8, padding: "10px 24px", fontSize: 14, cursor: "pointer" },
  btnUnready:     { background: "#4a2800", color: "#a07840", border: "1px solid #6b3a10", borderRadius: 8, padding: "10px 24px", fontSize: 14, cursor: "pointer" },
  btnStart:       { background: "#6b3a10", color: "#e8b86d", border: "none", borderRadius: 8, padding: "10px 24px", fontSize: 14, cursor: "pointer" },
  btnStartDis:    { background: "#2a1400", color: "#4a2800", border: "1px solid #3a1a00", borderRadius: 8, padding: "10px 24px", fontSize: 14, cursor: "not-allowed" },

  inviteSection: { borderTop: "1px solid #4a2800", paddingTop: 18, marginTop: 4 },
  sectionTitle:  { color: "#a07840", fontSize: 13, margin: "0 0 10px" },
  inviteRow:     { display: "flex", gap: 8, marginBottom: 12 },
  inviteInput:   { flex: 1, background: "#2a1400", color: "#a07840", border: "1px solid #4a2800", borderRadius: 6, padding: "7px 10px", fontSize: 12, outline: "none" },
  btnCopy:       { background: "#3a1a00", color: "#e8b86d", border: "1px solid #6b3a10", borderRadius: 6, padding: "7px 14px", fontSize: 12, cursor: "pointer", whiteSpace: "nowrap" },
  searchInput:   { width: "100%", boxSizing: "border-box", background: "#2a1400", color: "#e8b86d", border: "1px solid #4a2800", borderRadius: 6, padding: "7px 10px", fontSize: 13, outline: "none" },
  searchResults: { listStyle: "none", padding: 0, margin: "8px 0 0" },
  searchResult:  { display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", borderRadius: 6, background: "#2a1400", marginBottom: 4 },
  miniAvatar:    { width: 28, height: 28, borderRadius: "50%", flexShrink: 0 },
  resultName:    { flex: 1, color: "#e8b86d", fontSize: 13 },
  btnInvite:     { background: "#6b3a10", color: "#e8b86d", border: "none", borderRadius: 6, padding: "5px 12px", fontSize: 12, cursor: "pointer" },
  btnInvited:    { background: "#1a5c1a", color: "#7ddb7d", border: "none", borderRadius: 6, padding: "5px 12px", fontSize: 12, cursor: "default" },

  resultBanner: {
    background: "#2a1400", borderRadius: 10, padding: "20px 24px",
    marginBottom: 24, textAlign: "center", border: "1px solid #4a2800",
  },
  resultTitle: { color: "#e8b86d", fontSize: 24, margin: "0 0 6px" },
  resultWinType: { color: "#a07840", fontSize: 14, marginBottom: 10 },
  resultScore: { color: "#a07840", fontSize: 15, marginBottom: 8 },
  resultElo:   { color: "#6b3a10", fontSize: 12, marginBottom: 16 },
  rematch:     { display: "flex", flexDirection: "column", alignItems: "center", gap: 8, marginBottom: 16 },
  rematchText: { color: "#e8b86d", fontSize: 14, margin: 0 },
  btnRematchCancel: { background: "transparent", color: "#a07840", border: "1px solid #6b3a10", borderRadius: 8, padding: "6px 16px", fontSize: 13, cursor: "pointer" },
  btnRematchCancelDis: { opacity: 0.5, cursor: "default" },

  muted:    { color: "#6b3a10", textAlign: "center" },
  errorMsg: { color: "#c0392b", textAlign: "center" },

  // Guest join page
  guestBox:    { textAlign: "center", maxWidth: 340, margin: "0 auto" },
  guestTitle:  { color: "#e8b86d", fontSize: 20, marginBottom: 8 },
  guestSub:    { color: "#a07840", fontSize: 13, marginBottom: 24 },
  guestName:   { width: "100%", boxSizing: "border-box", background: "#2a1400", color: "#e8b86d", border: "1px solid #6b3a10", borderRadius: 6, padding: "9px 12px", fontSize: 14, outline: "none", marginBottom: 12 },
  btnGuest:    { background: "#6b3a10", color: "#e8b86d", border: "none", borderRadius: 8, padding: "11px 28px", fontSize: 15, cursor: "pointer", width: "100%", marginBottom: 16 },
  orDivider:   { color: "#4a2800", fontSize: 12, margin: "0 0 16px" },
  loginRow:    { display: "flex", gap: 10, justifyContent: "center", flexWrap: "wrap" },
  btnLogin:    { background: "#3a1a00", color: "#a07840", border: "1px solid #6b3a10", borderRadius: 8, padding: "8px 18px", fontSize: 13, cursor: "pointer", textDecoration: "none" },

  // Toasts (fixed, bottom-center)
  toastWrap:  { position: "fixed", left: "50%", bottom: 24, transform: "translateX(-50%)", display: "flex", flexDirection: "column", gap: 8, zIndex: 1000, alignItems: "center", pointerEvents: "none" },
  toast:      { pointerEvents: "auto", cursor: "pointer", background: "#3a1a00", color: "#e8b86d", borderRadius: 8, padding: "10px 18px", fontSize: 13, boxShadow: "0 4px 20px #00000099", maxWidth: 340, textAlign: "center" },
  toastError: { border: "1px solid #c0392b" },
  toastInfo:  { border: "1px solid #6b3a10" },
};

// ── Component ─────────────────────────────────────────────────────────────────
export default function Game() {
  const { roomId } = useParams();
  const { user, loading, token, authFetch } = useAuth();
  const { t, msg, winType } = useI18n();
  const navigate = useNavigate();

  // Guest session — persisted in sessionStorage so refresh doesn't kick them out
  const [guestToken, setGuestToken] = useState(
    () => sessionStorage.getItem(`guest_token_${roomId}`) ?? null
  );
  const [guestId, setGuestId] = useState(
    () => sessionStorage.getItem(`guest_id_${roomId}`) ?? null
  );
  const [guestJoining, setGuestJoining] = useState(false);
  const [guestJoinError, setGuestJoinError] = useState(null);
  const [guestName, setGuestName]       = useState(loadGuestName);

  const [room, setRoom]                     = useState(null);
  const [junkerNotice, setJunkerNotice]     = useState(null);
  // Result of the game that just ended within a match: { winner, winType }.
  const [gameResult, setGameResult]         = useState(null);
  const gameResultTimer                     = useRef(null);
  const junkerTimer                         = useRef(null);
  const [spectatorCount, setSpectatorCount] = useState(0);
  const [wsStatus, setWsStatus]             = useState("connecting");
  const [searchQuery, setSearchQuery]       = useState("");
  const [searchResults, setSearchResults]   = useState([]);
  const [copyFeedback, setCopyFeedback]     = useState(false);
  const [invitedIds, setInvitedIds]         = useState(new Set());
  const [toasts, setToasts]                 = useState([]);
  const [rulesOpen, setRulesOpen]           = useState(false);
  const [rulesSection, setRulesSection]     = useState(undefined);
  const closeRules = useCallback(() => setRulesOpen(false), []);
  // Tutorial: explanations open the drawer scrolled to their rules section.
  const openRulesAt = useCallback((section) => {
    setRulesSection(section);
    setRulesOpen(true);
  }, []);
  const [illegalAttempt, setIllegalAttempt] = useState(null);
  // Bumped on every server error and every (re)connect, so a "Play again"
  // request that got an error, or may have been lost with the socket, stops
  // waiting.
  const [requestEpoch, setRequestEpoch]     = useState(0);
  // Board's roll guard (see rollSentFor in Board.jsx) is released when this
  // changes: on every server error, and on the first ROOM_STATE after each
  // (re)connect, once the page shows the server's current state again.
  // Not on the reconnect itself: until that ROOM_STATE arrives, the page may
  // still show a roll the server already has (issue #281).
  const [rollEpoch, setRollEpoch]           = useState(0);
  const awaitingFreshState                  = useRef(false);
  // Set once the page is on its way to the rematch room. The navigation runs
  // as a transition, so the old room's next ROOM_STATE (which names the new
  // room) can render first: until the new page takes over, "Play again" keeps
  // saying it is starting, as the start page's buttons do.
  const [leaving, setLeaving]               = useState(false);
  // goToRematch asked the server for the rematch room and is waiting for
  // REMATCH_READY: { roomId, epoch } (requestEpoch when it asked), else null.
  // While the socket is down it also holds lostWith: the room state shown
  // when the socket went (see the rematchAsked effect).
  const [rematchAsked, setRematchAsked]     = useState(null);
  // The rematch room this page has set off for (goToRoom or goToRematch), so
  // the rematchTarget effect below sends it on only once.
  const sentTo                              = useRef(null);
  const handleIllegalAttempt = useCallback(({ from, to }) => {
    setIllegalAttempt({ from, to, n: Date.now() });
  }, []);

  // Use whichever token is available (real auth takes precedence over guest)
  const wsToken = token || guestToken;
  const myId    = user?.id || guestId;

  // `message` is a descriptor ({ key } or { server }), translated when shown.
  const pushToast = useCallback((message, kind = "error") => {
    const id = Date.now() + Math.random();
    setToasts(prev => [...prev, { id, message, kind }]);
    setTimeout(() => setToasts(prev => prev.filter(t => t.id !== id)), 4500);
  }, []);

  const dismissToast = useCallback((id) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  // "Play again": the server has made the new room. A guest keeps the same
  // identity there. REMATCH_READY brings a guest a fresh token for that
  // identity (the old one expires a few hours after it was issued), which is
  // stored under the new room id. Without one (goToRematch got no answer: the
  // socket was down, could not reconnect, or the server sent an error), the
  // old token is copied instead, but never over a token already stored for
  // the new room, which may be the fresh one.
  const goToRoom = useCallback((newRoomId, freshGuestToken) => {
    if (!/^[A-Z0-9]{8}$/.test(newRoomId ?? "")) return;
    sentTo.current = newRoomId;
    setRematchAsked(null);
    if (guestToken && guestId) {
      const key = `guest_token_${newRoomId}`;
      if (typeof freshGuestToken === "string" && freshGuestToken) {
        sessionStorage.setItem(key, freshGuestToken);
      } else if (!sessionStorage.getItem(key)) {
        sessionStorage.setItem(key, guestToken);
      }
      sessionStorage.setItem(`guest_id_${newRoomId}`, guestId);
    }
    setLeaving(true);
    // Replace, not push: Back from the new game goes to where the player
    // came from, not to the old result page (which would send them on again).
    navigate(`/game/${newRoomId}`, { replace: true });
  }, [navigate, guestToken, guestId]);

  const handleMessage = useCallback((msg) => {
    switch (msg.type) {
      case "REMATCH_READY":
        goToRoom(msg.roomId, msg.guestToken);
        break;
      case "ROOM_STATE":
        setRoom(msg.room);
        setSpectatorCount(msg.spectatorCount ?? 0);
        if (awaitingFreshState.current) {
          awaitingFreshState.current = false;
          setRollEpoch(n => n + 1);
        }
        // Deliberately keeps the game-result notice: in AI rooms the AI may
        // open the next game within a second, which would otherwise hide it.
        break;
      case "GAME_OVER":
        // A game within the match ended; the next game has already started.
        setGameResult({ winner: msg.winner, winType: msg.winType });
        clearTimeout(gameResultTimer.current);
        gameResultTimer.current = setTimeout(() => setGameResult(null), 4000);
        break;
      case "NO_MOVES":
        setJunkerNotice(msg.color);
        clearTimeout(junkerTimer.current);
        junkerTimer.current = setTimeout(() => setJunkerNotice(null), 2500);
        break;
      case "ERROR":
        pushToast({ server: msg.message });
        setRequestEpoch(n => n + 1);
        setRollEpoch(n => n + 1);
        break;
    }
  }, [pushToast, goToRoom]);

  // Neither notice timer may fire after leaving the page.
  useEffect(() => () => {
    clearTimeout(gameResultTimer.current);
    clearTimeout(junkerTimer.current);
  }, []);

  // Tag client log lines sent to the server with this room and token.
  // Declared before useSocket so that it runs first and lines from the very
  // first connect attempt are tagged too. Cleared on leaving the page (kept
  // after a crash, for a report from the crash screen).
  useEffect(() => {
    setLogContext({ roomId, token: wsToken ?? null });
  }, [roomId, wsToken]);
  useEffect(() => clearLogContext, []);

  const { send } = useSocket({
    roomId: (wsToken && !loading) ? roomId : null,
    token:  wsToken,
    onMessage: handleMessage,
    onOpen:  () => {
      setWsStatus("connected");
      setRequestEpoch(n => n + 1);
      awaitingFreshState.current = true;
    },
    onClose: () => setWsStatus("disconnected"),
    onReconnecting: () => setWsStatus("reconnecting"),
  });

  // To a rematch room this page knows from ROOM_STATE: "Go to the new game",
  // or the rematchTarget effect below. The server is asked again first:
  // REMATCH answers with REMATCH_READY (bringing a guest a fresh token), or,
  // if that room has expired meanwhile, forgets it and starts afresh (a new
  // match against the AI, or this player's offer), so the page is never sent
  // to a room that is gone. Only if the socket is down, go straight there.
  // The wait for the answer is shown, and ended, by the rematchAsked effect.
  const goToRematch = useCallback((newRoomId) => {
    sentTo.current = newRoomId;
    if (send({ type: "REMATCH" })) {
      setRematchAsked({ roomId: newRoomId, epoch: requestEpoch });
      return;
    }
    goToRoom(newRoomId);
  }, [send, goToRoom, requestEpoch]);

  // Debounced user search
  useEffect(() => {
    if (searchQuery.length < 2) { setSearchResults([]); return; }
    const t = setTimeout(async () => {
      const res = await authFetch(`/api/users/search?q=${encodeURIComponent(searchQuery)}`);
      // A rejected query (e.g. under 2 characters after trimming) clears stale results.
      setSearchResults(res.ok ? await res.json() : []);
    }, 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  // The invite screen (signed out, no guest token yet) looks the room up
  // first, as the start page's "Join with code" does, so a bad or expired code
  // is reported before the player picks a name rather than only once the
  // socket connects. Only a missing room (404) or an invalid code (400) stops
  // the page here. Anything else (rate limit, server error, no network) is
  // best effort: the name form is shown, and the socket still reports a
  // missing room later. So is a lookup that hangs: it is given up after
  // ROOM_LOOKUP_TIMEOUT_MS. Kept with its room id, so a stale result never
  // shows for another room; until there is one, the page shows the placeholder.
  const [roomCheck, setRoomCheck] = useState(null); // { roomId, error }
  const onInviteScreen = !loading && !wsToken;
  useEffect(() => {
    if (!onInviteScreen) return;
    let cancelled = false;
    const lookup = new AbortController();
    const timer  = setTimeout(() => lookup.abort(), ROOM_LOOKUP_TIMEOUT_MS);
    (async () => {
      let error = null;
      try {
        const res = await fetch(`${API}/api/games/${encodeURIComponent(roomId)}`, { signal: lookup.signal });
        if (res.status === 404 || res.status === 400) error = await roomLookupError(res);
      } catch { /* network or timed out: leave it to the socket */ }
      clearTimeout(timer);
      if (!cancelled) setRoomCheck({ roomId, error });
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      lookup.abort();
    };
  }, [onInviteScreen, roomId]);
  const roomChecked    = roomCheck?.roomId === roomId;
  const roomCheckError = roomChecked ? roomCheck.error : null;

  async function handleJoinAsGuest() {
    const displayName = guestName.trim();
    if (!displayName) return;
    if (guestNameTooLong(displayName)) {
      setGuestJoinError({ key: "home.guestNameTooLong", params: { max: GUEST_NAME_MAX } });
      return;
    }
    setGuestJoining(true);
    setGuestJoinError(null);
    try {
      const res = await fetch(`${API}/api/guest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName }),
      });
      if (res.ok) {
        const { token: gt, guestId: gid, displayName: shownName } = await res.json();
        saveGuestName(shownName, displayName);
        sessionStorage.setItem(`guest_token_${roomId}`, gt);
        sessionStorage.setItem(`guest_id_${roomId}`,    gid);
        setGuestToken(gt);
        setGuestId(gid);
      } else {
        setGuestJoinError(await guestNameError(res) ?? { key: "error.generic" });
      }
    } catch {
      setGuestJoinError({ key: "error.network" });
    } finally {
      setGuestJoining(false);
    }
  }

  // Derived state
  const myColor   = !room ? null
    : room.players.white === myId ? "white"
    : room.players.black === myId ? "black"
    : null;
  const isPlayer  = myColor !== null;
  const isHost    = room?.createdBy === myId;
  const bothIn    = !!(room?.players.white && room?.players.black);
  const bothReady = !!(room?.ready?.white && room?.ready?.black);
  const inviteUrl = `${window.location.origin}/game/${roomId}`;
  const isTutorial = !!room?.isTutorial;

  // A player who asked for the rematch (against the AI, one click is asking)
  // is sent on to it even if they missed REMATCH_READY, e.g. after a dropped
  // socket: in a human rematch the seat forfeits if they never arrive. Only a
  // rematch made while this page is open counts: reopening an old result page
  // later shows it, with a "Go to the new game" button. Sent on through
  // goToRematch, so a guest gets a fresh token rather than copying the old
  // one; and only once (sentTo), since REMATCH_READY may already have sent
  // the page on and goToRematch changes with every reconnect.
  const rematchTarget = room?.status === "finished" && myColor && room.rematchRoomId
    && (room.isAi || room.rematch?.[myColor]) ? room.rematchRoomId : null;
  const rematchOnOpen = useRef(undefined); // rematchRoomId in the first state seen
  const roomLoaded    = !!room;
  const rematchRoomId = room?.rematchRoomId ?? null;
  useEffect(() => {
    if (!roomLoaded) return;
    // Recorded here, in the same run as the check below, so the first state
    // seen never counts as a rematch made while the page was open.
    if (rematchOnOpen.current === undefined) rematchOnOpen.current = rematchRoomId;
    if (rematchTarget && rematchTarget !== rematchOnOpen.current && rematchTarget !== sentTo.current) {
      goToRematch(rematchTarget);
    }
  }, [roomLoaded, rematchRoomId, rematchTarget, goToRematch]);

  // Waiting for the answer to goToRematch's REMATCH ("Starting a new game…").
  // If the room now names no rematch, or another one, the server forgot the
  // one asked for (it had expired) and the page shows what to do instead.
  // If the socket closes, the answer is lost with it: the page waits for the
  // reconnect and asks again, once per connection, rather than going on with
  // a token that may belong to the expired room. It asks only once the new
  // connection's first state has arrived (a new room object): the server
  // reads messages only from then on, and that state may show the rematch
  // room has expired. The page goes to the room with the token it has only
  // if the answer can no longer come: reconnecting failed for good, the
  // socket could not send, or the server sent an error.
  useEffect(() => {
    if (!rematchAsked) return;
    const asked = rematchAsked.roomId;
    if (rematchRoomId !== asked) { setRematchAsked(null); return; }
    if (wsStatus === "disconnected") { goToRoom(asked); return; }
    if (wsStatus !== "connected") {
      // Remember the state shown when the socket went, to tell the next one.
      if (!rematchAsked.lostWith) setRematchAsked({ ...rematchAsked, lostWith: room });
      return;
    }
    if (rematchAsked.lostWith) {
      if (room === rematchAsked.lostWith) return;
      if (send({ type: "REMATCH" })) setRematchAsked({ roomId: asked, epoch: requestEpoch });
      else goToRoom(asked);
      return;
    }
    if (requestEpoch !== rematchAsked.epoch) goToRoom(asked);
  }, [rematchAsked, rematchRoomId, room, wsStatus, requestEpoch, goToRoom, send]);
  const coach = isTutorial && isPlayer && (
    <TutorialCoach
      room={room}
      myColor={myColor}
      noMovesColor={junkerNotice}
      illegalAttempt={illegalAttempt}
      onOpenRules={openRulesAt}
    />
  );

  // ── Debug console hooks: window.__brade ─────────────────────────────────────
  // state()  → client's view of the current room (turn/phase/canRoll/wsStatus)
  // server() → fetch authoritative server state for this room
  // dump()   → both side by side, for spotting client/server divergence
  const debugRef = useRef(null);
  debugRef.current = { room, roomId, myId, myColor, wsToken, wsStatus, spectatorCount };

  useEffect(() => {
    const summarize = () => {
      const d  = debugRef.current;
      const gs = d.room?.gameState ?? null;
      const isMyTurn = gs ? gs.turn === d.myColor : null;
      return {
        roomId:     d.roomId,
        wsStatus:   d.wsStatus,
        myId:       d.myId,
        myColor:    d.myColor,
        status:     d.room?.status ?? null,
        gameNum:    d.room?.gameNum ?? null,
        score:      d.room?.score ?? null,
        spectators: d.spectatorCount,
        turn:       gs?.turn ?? null,
        phase:      gs?.phase ?? null,
        isMyTurn,
        canRoll:    isMyTurn === true && gs?.phase === "rolling",
        dice:       gs?.dice ?? null,
        rolledDice: gs?.rolledDice ?? null,
        legalMoves: gs?.legalMoves?.length ?? null,
      };
    };
    const serverUrl = () => `${API}/api/games/${debugRef.current.roomId}/debug`;
    // Problem reports attach the same summary (issue #141).
    setLogContext({ state: summarize });

    window.__brade = {
      state() {
        const snap = summarize();
        console.log("[brade] client state", snap);
        console.log("[brade] full room", debugRef.current.room);
        return snap;
      },
      async server() {
        const d   = debugRef.current;
        const url = serverUrl();
        if (!d.wsToken) {
          console.warn(`[brade] no token available — open manually: ${url}`);
          return null;
        }
        try {
          const res = await fetch(url, { headers: { Authorization: `Bearer ${d.wsToken}` } });
          if (!res.ok) {
            console.error(`[brade] server dump failed (${res.status}). URL: ${url}`);
            return null;
          }
          const data = await res.json();
          console.log("[brade] server state", data);
          return data;
        } catch (err) {
          console.error(`[brade] server dump error: ${err?.message ?? err}. URL: ${url}`);
          return null;
        }
      },
      async dump() {
        const client = window.__brade.state();
        const server = await window.__brade.server();
        return { client, server };
      },
      help() {
        console.log(
          "[brade] debug helpers (current room only):\n" +
          "  __brade.state()  → client's view (turn/phase/canRoll/wsStatus)\n" +
          "  __brade.server() → authoritative server state\n" +
          "  __brade.dump()   → both, for spotting divergence"
        );
      },
    };
    console.info("[brade] debug hooks ready — run __brade.help()");

    return () => {
      delete window.__brade;
    };
  }, []);

  async function handleCopyInvite() {
    await navigator.clipboard.writeText(inviteUrl);
    setCopyFeedback(true);
    setTimeout(() => setCopyFeedback(false), 2000);
  }

  function handleInvite(targetUser) {
    send({ type: "INVITE_PLAYER", targetUserId: targetUser.id });
    setInvitedIds(prev => new Set([...prev, targetUser.id]));
    handleCopyInvite();
  }

  // ── Game actions ──────────────────────────────────────────────────────────
  // send() returns false when the socket isn't open, so the action never left
  // the browser — surface that instead of letting it silently disappear.
  // Returns whether the message was sent, so Board can re-enable Roll.
  function gameSend(msg) {
    if (!send(msg)) { pushToast({ key: "game.notConnected" }); return false; }
    // The viewer's own action ends the game-result notice early.
    clearTimeout(gameResultTimer.current);
    setGameResult(null);
    return true;
  }
  // rollCount is the one on screen when the player rolled (see Board). The
  // server ignores a ROLL whose count is no longer the current one (issue
  // #288). State from a server without rollCount sends none, as before.
  function handleRoll(rollCount) {
    return gameSend(Number.isInteger(rollCount) ? { type: "ROLL", rollCount } : { type: "ROLL" });
  }
  function handlePass()   { gameSend({ type: "PASS" }); }
  function handleResign() { gameSend({ type: "RESIGN" }); }
  function handleMove(from, to, die) { gameSend({ type: "MOVE", from, to, die }); }

  // ── Render ───────────────────────────────────────────────────────────────

  // Right after the title, so on narrow screens it stays on the first header
  // line instead of wrapping below the match info and Rules button.
  const langToggle = <LanguageToggle />;

  if (loading && !guestToken) return <FullPage><p style={S.muted}>…</p></FullPage>;

  // Signed out: wait for the room lookup, so the name form doesn't flash up
  // before a bad code's error replaces it.
  if (!wsToken && !roomChecked) return <FullPage><p style={S.muted}>…</p></FullPage>;

  // Not authenticated, and the room lookup found nothing to join.
  if (!wsToken && roomCheckError) return (
    <FullPage>
      <div style={{ textAlign: "center" }}>
        <p style={S.errorMsg}>{msg(roomCheckError)}</p>
        <Link to="/" style={{ color: "#a07840", fontSize: 13 }}>{t("common.backHome")}</Link>
      </div>
    </FullPage>
  );

  // Not authenticated and no guest token yet — offer choices
  if (!wsToken) return (
    <FullPage>
      <div style={S.guestBox}>
        <h2 style={S.guestTitle}>{t("game.invitedTitle")}</h2>
        <p style={S.guestSub}>{t("game.invitedSub")}</p>
        <input
          style={S.guestName}
          placeholder={t("home.guestNamePlaceholder")}
          aria-label={t("home.guestNameLabel")}
          maxLength={GUEST_NAME_MAX}
          value={guestName}
          onChange={e => setGuestName(e.target.value)}
          onKeyDown={e => e.key === "Enter" && handleJoinAsGuest()}
        />
        <button
          style={S.btnGuest}
          onClick={handleJoinAsGuest}
          disabled={guestJoining || !guestName.trim()}
        >
          {guestJoining ? t("common.joining") : t("game.playAsGuest")}
        </button>
        {guestJoinError && <p style={S.errorMsg}>{msg(guestJoinError)}</p>}
        <p style={S.orDivider}>{t("game.orSignIn")}</p>
        <div style={S.loginRow}>
          <a href={`${API}/auth/google`} style={S.btnLogin}>Google</a>
          <a href={`${API}/auth/github`} style={S.btnLogin}>GitHub</a>
          <a href={`${API}/auth/microsoft`} style={S.btnLogin}>Microsoft</a>
          <a href={`${API}/auth/discord`} style={S.btnLogin}>Discord</a>
        </div>
        <Link to="/" style={{ display: "block", marginTop: 20, color: "#6b3a10", fontSize: 12 }}>{t("common.backToHome")}</Link>
      </div>
    </FullPage>
  );

  if (wsStatus === "disconnected" && !room) return (
    <FullPage>
      <div style={{ textAlign: "center" }}>
        <p style={S.errorMsg}>{t("game.couldNotConnect")}</p>
        <Link to="/" style={{ color: "#a07840", fontSize: 13 }}>{t("common.backHome")}</Link>
      </div>
    </FullPage>
  );

  return (
    <div style={S.page}>
      <div style={S.card}>

        {/* Header */}
        <div style={S.header}>
          {room?.tournamentId
            ? <Link to={`/tournaments/${room.tournamentId}`} style={S.back}>{t("game.backTournament")}</Link>
            : <Link to="/" style={S.back}>{t("common.backHome")}</Link>
          }
          {isTutorial ? (
            <>
              <h2 style={S.title}>{t("game.tutorialTitle")}</h2>
              {langToggle}
              <span style={S.matchLen}>{t("game.notRated")}</span>
            </>
          ) : (
            <>
              <h2 style={S.title}>{t("game.roomTitle", { id: roomId })}</h2>
              {langToggle}
              {room && (
                <span style={S.matchLen}>
                  {room.matchLength === 1 ? t("game.matchLengthOne") : t("game.matchLength", { n: room.matchLength })}
                </span>
              )}
              {room?.hasGuest && <span style={S.matchLen}>{t("game.notRated")}</span>}
            </>
          )}
          {wsStatus === "disconnected" && <span style={S.disconnected}>{t("game.disconnected")}</span>}
          {wsStatus === "reconnecting" && <span style={S.reconnecting}>{t("game.reconnecting")}</span>}
          <button
            type="button"
            style={S.btnRules}
            onClick={() => openRulesAt(undefined)}
            aria-haspopup="dialog"
            aria-expanded={rulesOpen}
          >
            {t("game.rules")}
          </button>
          <ReportProblem />
        </div>

        {!room ? (
          <p style={S.muted}>{t("game.connecting")}</p>
        ) : room.status === "finished" ? (
          <>
            <MatchResult
              room={room}
              myColor={myColor}
              rematch={!room.tournamentId && isPlayer && (
                <Rematch room={room} myColor={myColor} send={send} onGoTo={goToRematch} pushToast={pushToast} requestEpoch={requestEpoch} leaving={leaving || rematchAsked !== null} />
              )}
            />
            {room.gameState && (
              <Board
                gameState={room.gameState}
                score={room.score}
                matchLength={room.matchLength}
                gameNum={room.gameNum}
                myColor={myColor}
                playerInfo={room.playerInfo}
                readOnly
                gameOver
              />
            )}
          </>
        ) : room.status === "playing" && room.gameState ? (
          <>
            <Board
              gameState={room.gameState}
              score={room.score}
              matchLength={room.matchLength}
              gameNum={room.gameNum}
              myColor={myColor}
              playerInfo={room.playerInfo}
              onRoll={handleRoll}
              rollEpoch={rollEpoch}
              onMove={handleMove}
              onPass={handlePass}
              onResign={handleResign}
              // Spectators watch: no Roll / Pass / Resign and no "Waiting for
              // opponent…" (the server ignores their actions anyway).
              readOnly={!isPlayer}
              junkerNotice={junkerNotice}
              gameNotice={gameResult && gameResultText(gameResult, room, myColor, t, winType)}
              highlightLegal={isTutorial}
              onIllegalAttempt={isTutorial ? handleIllegalAttempt : undefined}
            />
            {/* Below the board so it appearing doesn't push the board down. */}
            {spectatorCount > 0 && (
              <p style={S.spectatorsPlaying}>{spectatorText(spectatorCount, t)}</p>
            )}
          </>
        ) : (
          <>
            {/* Players */}
            <div style={S.players}>
              <PlayerCard
                label={t("common.white")}
                info={room.playerInfo?.white}
                ready={room.ready?.white}
                isYou={myColor === "white"}
              />
              <div style={S.vsLabel}>{t("common.vs")}</div>
              <PlayerCard
                label={t("common.black")}
                info={room.playerInfo?.black}
                ready={room.ready?.black}
                isYou={myColor === "black"}
              />
            </div>

            {spectatorCount > 0 && (
              <p style={S.spectators}>
                {spectatorText(spectatorCount, t)}
              </p>
            )}

            {/* Actions — players only, lobby only */}
            {isPlayer && room.status !== "playing" && (
              <div style={S.actions}>
                <button
                  onClick={() => send({ type: "PLAYER_READY" })}
                  style={room.ready[myColor] ? S.btnUnready : S.btnReady}
                >
                  {room.ready[myColor] ? t("game.unready") : t("game.ready")}
                </button>
                {isHost && (
                  <button
                    onClick={() => send({ type: "START_GAME" })}
                    disabled={!bothIn || !bothReady}
                    style={bothIn && bothReady ? S.btnStart : S.btnStartDis}
                  >
                    {t("game.startGame")}
                  </button>
                )}
              </div>
            )}

            {/* Invite — only show to the host, and only if no guest has joined
                yet. A guest-hosted room has hasGuest from the start. */}
            {isHost && !(room.hasGuest && room.players.black) && (
              <div style={S.inviteSection}>
                <h3 style={S.sectionTitle}>{t("game.inviteTitle")}</h3>
                <div style={S.inviteRow}>
                  <input value={inviteUrl} readOnly style={S.inviteInput} />
                  <button onClick={handleCopyInvite} style={S.btnCopy}>
                    {copyFeedback ? t("game.copied") : t("game.copyLink")}
                  </button>
                </div>
                {/* Searching for players needs a signed-in user. */}
                {user && (
                  <input
                    style={S.searchInput}
                    placeholder={t("game.searchPlaceholder")}
                    maxLength={50}
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                  />
                )}
                {user && searchResults.length > 0 && (
                  <ul style={S.searchResults}>
                    {searchResults.map(u => (
                      <li key={u.id} style={S.searchResult}>
                        {u.avatar_url
                          ? <img src={u.avatar_url} alt="" style={S.miniAvatar} />
                          : <div style={{ ...S.miniAvatar, background: "#6b3a10", display: "inline-flex", alignItems: "center", justifyContent: "center", color: "#e8b86d", fontSize: 13, flexShrink: 0 }}>
                              {u.display_name?.[0]?.toUpperCase()}
                            </div>
                        }
                        <span style={S.resultName}>{u.display_name}</span>
                        <button
                          onClick={() => handleInvite(u)}
                          disabled={invitedIds.has(u.id)}
                          style={invitedIds.has(u.id) ? S.btnInvited : S.btnInvite}
                        >
                          {invitedIds.has(u.id) ? t("game.invited") : t("game.invite")}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        )}

        {/* Rendered once, outside the playing/finished branches, so the coach
            keeps its history when the game ends. It sits below the board and
            controls so its changing height never moves the play area. */}
        {coach && <div style={S.coachWrap}>{coach}</div>}
      </div>

      {/* Rules drawer: fixed overlay sibling of the card. Opening/closing only
          toggles local state — the board and the socket are never re-mounted. */}
      <RulesDrawer open={rulesOpen} onClose={closeRules} section={rulesSection} />

      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

// ── Sub-components ────────────────────────────────────────────────────────────

function Toasts({ toasts, onDismiss }) {
  const { t, msg } = useI18n();
  if (toasts.length === 0) return null;
  return (
    <div style={S.toastWrap}>
      {toasts.map(toast => (
        <div
          key={toast.id}
          style={{ ...S.toast, ...(toast.kind === "error" ? S.toastError : S.toastInfo) }}
          onClick={() => onDismiss(toast.id)}
          title={t("game.dismiss")}
        >
          {msg(toast.message)}
        </div>
      ))}
    </div>
  );
}

function FullPage({ children }) {
  return (
    <div style={{ background: "#2a1400", minHeight: "100vh", display: "flex",
      flexDirection: "column", fontFamily: "Georgia, serif" }}>
      <LanguageBar />
      <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", padding: "0 16px 48px" }}>
        {children}
      </div>
    </div>
  );
}

function PlayerCard({ label, info, ready, isYou }) {
  const { t } = useI18n();
  return (
    <div style={S.pCard}>
      <div style={S.pLabel}>{label}</div>
      {info ? (
        <>
          {info.avatar_url
            ? <img src={info.avatar_url} alt="" style={S.avatar} />
            : <div style={S.avatarPh}>{info.display_name?.[0]?.toUpperCase()}</div>
          }
          <div style={S.pName}>{info.display_name}</div>
          {isYou && <div style={S.you}>{t("game.you")}</div>}
          <div style={ready ? S.readyBadge : S.notReadyBadge}>
            {ready ? t("game.ready") : t("game.notReady")}
          </div>
        </>
      ) : (
        <div style={S.waiting}>{t("game.waitingForOpponent")}</div>
      )}
    </div>
  );
}

function spectatorText(n, t) {
  return n === 1 ? t("game.spectatorsOne") : t("game.spectators", { n });
}

// A player's display name, or the translated colour when there is none.
function playerName(room, color, t) {
  const name = room.playerInfo?.[color]?.display_name;
  if (name) return name;
  return color === "white" || color === "black" ? t(`common.${color}`) : color;
}

// Status-line notice for a game that ended within a match. room.gameNum is
// already the next game's number when GAME_OVER arrives.
function gameResultText({ winner, winType: type }, room, myColor, t, winType) {
  const n     = room.gameNum - 1;
  const label = type ? winType(type) : "";
  const who   = winner === myColor
    ? t("game.noticeYouWon", { n })
    : t("game.noticeOtherWon", { name: playerName(room, winner, t), n });
  return label ? t("game.noticeWithType", { who, label }) : who;
}

// How long the rematch take-back button stays disabled after a click when no
// new state arrives.
const CANCEL_RETRY_MS = 4000;

// "Play again" under the match result. Against the computer one click starts
// the new match. Between two players both must click: the first sees that
// they are waiting (and can take it back), the other sees the offer.
function Rematch({ room, myColor, send, onGoTo, pushToast, requestEpoch, leaving }) {
  const { t } = useI18n();
  const opponent = myColor === "white" ? "black" : "white";
  // What the request was sent against: a server error or reconnect since then
  // (requestEpoch), or any change to the offers (e.g. the server recorded only
  // ours because the other player had left), means no room is coming from it,
  // so the button can be used again.
  const requestKey = `${requestEpoch}:${!!room.rematch?.white}:${!!room.rematch?.black}`;
  const [sent, setSent] = useState(null); // { key, creating, cancel, room }
  // Forget the request as soon as the key moves on. Otherwise the offers
  // could come back round to the same values (offer, then take it back) and
  // the old request would keep the button disabled for good. A take-back is
  // also forgotten at the next state (a new room object) even if it still
  // shows our offer, or after CANCEL_RETRY_MS (the effect below), so the
  // button can't stay disabled if the server ever let one pass unanswered.
  if (sent && (sent.key !== requestKey || (sent.cancel && sent.room !== room))) setSent(null);
  const pending  = sent?.key === requestKey;
  const creating = pending && sent.creating;

  useEffect(() => {
    if (!sent?.cancel) return;
    const timer = setTimeout(() => setSent(s => (s === sent ? null : s)), CANCEL_RETRY_MS);
    return () => clearTimeout(timer);
  }, [sent]);

  function request(type) {
    if (pending) return;
    if (!send({ type })) { pushToast({ key: "game.notConnected" }); return; }
    // The button stays disabled until the server answers, so a double click
    // sends one request (for "take back" too). Against the AI, or accepting
    // the other player's offer, this click creates the room: say so until
    // the server sends us on. A first offer just waits for the state that
    // shows it.
    setSent({
      key:      requestKey,
      creating: type === "REMATCH" && !!(room.isAi || room.rematch?.[opponent]),
      cancel:   type === "REMATCH_CANCEL",
      room,
    });
  }

  // On the way to the new room: a disabled button until that page is up.
  if (leaving) {
    return (
      <div style={S.rematch}>
        <button type="button" style={S.btnStartDis} disabled>
          {t("result.rematchCreating")}
        </button>
      </div>
    );
  }

  if (room.rematchRoomId) {
    return (
      <div style={S.rematch}>
        <button type="button" style={S.btnStart} onClick={() => onGoTo(room.rematchRoomId)}>
          {t("result.rematchGoTo")}
        </button>
      </div>
    );
  }

  const mine     = !room.isAi && room.rematch?.[myColor];
  const theirs   = !room.isAi && room.rematch?.[opponent];
  const name     = playerName(room, opponent, t);

  if (mine) {
    return (
      <div style={S.rematch}>
        <p style={S.rematchText} role="status">{t("result.rematchWaiting", { name })}</p>
        <button
          type="button"
          style={pending ? { ...S.btnRematchCancel, ...S.btnRematchCancelDis } : S.btnRematchCancel}
          disabled={pending}
          onClick={() => request("REMATCH_CANCEL")}
        >
          {t("result.rematchCancel")}
        </button>
      </div>
    );
  }

  return (
    <div style={S.rematch}>
      {theirs && <p style={S.rematchText} role="status">{t("result.rematchOffered", { name })}</p>}
      <button
        type="button"
        style={pending ? S.btnStartDis : S.btnStart}
        disabled={pending}
        onClick={() => request("REMATCH")}
      >
        {creating ? t("result.rematchCreating") : t("result.playAgain")}
      </button>
    </div>
  );
}

function MatchResult({ room, myColor, rematch }) {
  const { t, winType } = useI18n();
  const r = room.matchResult;
  if (!r) return null;
  const iWon       = r.winner === myColor;
  const winnerName = playerName(room, r.winner, t);
  const winLabel   = r.winType ? winType(r.winType) : "";

  const myEloAfter = myColor === "white" ? r.whiteEloAfter : r.blackEloAfter;

  // Neither player arrived at a new rematch: no winner, nothing recorded.
  if (r.voided) {
    return (
      <div style={S.resultBanner}>
        <div style={S.resultTitle}>{t("result.voided")}</div>
        <div style={S.resultElo}>{t("result.voidedDetail")}</div>
        {rematch}
        <Link to="/" style={{ color: "#a07840", fontSize: 14 }}>{t("common.backToHome")}</Link>
      </div>
    );
  }

  if (room.isTutorial) {
    // A spectator sees who actually won; black is always the computer.
    const title = iWon ? t("result.tutorialWon")
      : myColor || r.winner !== "white" ? t("result.tutorialLost")
      : t("result.otherWon", { name: winnerName });
    return (
      <div style={S.resultBanner}>
        <div style={{ ...S.resultTitle, color: iWon ? "#7ddb7d" : "#c0392b" }}>
          {title}
        </div>
        {winLabel && <div style={S.resultWinType}>{winLabel}</div>}
        <div style={S.resultElo}>{t("result.tutorialNotRated")}</div>
        <p style={{ margin: "0 0 12px" }}>
          <a href={OFFICIAL_RULES_URL} target="_blank" rel="noopener noreferrer" style={{ color: "#e8b86d", fontSize: 14 }}>
            {t("result.officialRules")}
          </a>
        </p>
        {rematch}
        <Link to="/" style={{ color: "#a07840", fontSize: 14 }}>{t("common.backToHome")}</Link>
      </div>
    );
  }

  return (
    <div style={S.resultBanner}>
      <div style={{ ...S.resultTitle, color: iWon ? "#7ddb7d" : "#c0392b" }}>
        {iWon ? t("result.youWon") : t("result.otherWon", { name: winnerName })}
      </div>
      {winLabel && <div style={S.resultWinType}>{winLabel}</div>}
      <div style={S.resultScore}>
        {room.playerInfo?.white?.display_name} {r.score.white} – {r.score.black} {room.playerInfo?.black?.display_name}
      </div>
      {myEloAfter && (
        <div style={S.resultElo}>{t("result.yourElo", { elo: myEloAfter })}</div>
      )}
      {r.unrated && <div style={S.resultElo}>{t("game.notRated")}</div>}
      {rematch}
      <Link to="/" style={{ color: "#a07840", fontSize: 14 }}>{t("common.backToHome")}</Link>
    </div>
  );
}
