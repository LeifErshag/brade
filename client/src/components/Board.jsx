import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/I18nContext.jsx";

// ── SVG Layout Constants ─────────────────────────────────────────────────────
const W = 800, H = 500, MARGIN = 28, BAR_W = 40;
const BOARD_W = W - 2 * MARGIN, BOARD_H = H - 2 * MARGIN;
const HALF_W = (BOARD_W - BAR_W) / 2;
const PT_W = HALF_W / 6, PT_H = BOARD_H * 0.43;
const CR = Math.min(PT_W * 0.42, 17);

// ── Colors ───────────────────────────────────────────────────────────────────
const BG = "#c8934a", FRAME = "#6b3a10", INNER = "#8b4e18";
const TD = "#5c2e08", TL = "#e8b86d", BAR_C = "#7a4418", BAR_S = "#5c3010";
const LEGAL = "rgba(80,255,140,0.5)", SEL = "rgba(255,255,255,0.22)", HINT = "rgba(255,255,255,0.08)";
// Tutorial mode: movable checkers are marked clearly, not just a faint tint.
const HINT_STRONG = "rgba(80,255,140,0.2)", HINT_STRONG_STROKE = "rgba(80,255,140,0.6)";

const WHITE_FILL = "#f5edd0", WHITE_STROKE = "#c8a050";
const BLACK_FILL = "#2a1800", BLACK_STROKE = "#6b3a10";

// ── Geometry Helpers (0-indexed: 0–23) ───────────────────────────────────────
function isTop(idx) { return idx >= 12; }

function colOf(idx) {
  return isTop(idx) ? idx - 12 : 11 - idx;
}

function ptCX(idx) {
  const col = colOf(idx);
  return MARGIN + (col >= 6 ? HALF_W + BAR_W : 0) + (col % 6) * PT_W + PT_W / 2;
}

function triPoints(idx) {
  const col = colOf(idx);
  const bx = MARGIN + (col >= 6 ? HALF_W + BAR_W : 0) + (col % 6) * PT_W;
  if (isTop(idx))
    return `${bx},${MARGIN} ${bx + PT_W},${MARGIN} ${bx + PT_W / 2},${MARGIN + PT_H}`;
  return `${bx},${MARGIN + BOARD_H} ${bx + PT_W},${MARGIN + BOARD_H} ${bx + PT_W / 2},${MARGIN + BOARD_H - PT_H}`;
}

function checkerY(idx, i, n) {
  const sp = Math.min(CR * 2.1, (PT_H - CR * 2.5) / Math.max(n - 1, 1));
  return isTop(idx) ? MARGIN + CR + 6 + i * sp : MARGIN + BOARD_H - CR - 6 - i * sp;
}

// ── Dice pip positions ───────────────────────────────────────────────────────
const DOT_MAP = {
  1: [[50, 50]],
  2: [[25, 25], [75, 75]],
  3: [[25, 25], [50, 50], [75, 75]],
  4: [[25, 25], [75, 25], [25, 75], [75, 75]],
  5: [[25, 25], [75, 25], [50, 50], [25, 75], [75, 75]],
  6: [[25, 22], [75, 22], [25, 50], [75, 50], [25, 78], [75, 78]],
};

function SvgDie({ value, color, used }) {
  const fill = color === "white" ? WHITE_FILL : BLACK_FILL;
  const stroke = color === "white" ? WHITE_STROKE : BLACK_STROKE;
  const dot = color === "white" ? "#2a1800" : "#e8b86d";
  const dots = DOT_MAP[value] || [];
  return (
    <svg width={44} height={44} viewBox="0 0 44 44" style={{ ...S.die, opacity: used ? 0.3 : 1 }}>
      <rect x={2} y={2} width={40} height={40} rx={7} fill={fill} stroke={stroke} strokeWidth="2" />
      {dots.map(([dx, dy], i) => (
        <circle key={i} cx={dx * 0.4 + 2} cy={dy * 0.4 + 2} r={3.5} fill={dot} />
      ))}
    </svg>
  );
}

// ── Checker SVG element ──────────────────────────────────────────────────────
function CheckerCircle({ cx, cy, color, showCount, count }) {
  const fill = color === "white" ? WHITE_FILL : BLACK_FILL;
  const stroke = color === "white" ? WHITE_STROKE : BLACK_STROKE;
  return (
    <g style={{ pointerEvents: "none" }}>
      <circle cx={cx} cy={cy} r={CR} fill={fill} stroke={stroke} strokeWidth="2" />
      <circle cx={cx} cy={cy} r={CR * 0.62} fill="none" stroke={stroke} strokeWidth="0.7" opacity="0.4" />
      <ellipse cx={cx - CR * 0.27} cy={cy - CR * 0.27} rx={CR * 0.24} ry={CR * 0.17}
        fill={color === "white" ? "#ffffffcc" : "#ffffff33"} />
      {showCount && (
        <text x={cx} y={cy + 1} textAnchor="middle" dominantBaseline="middle"
          fontSize={CR * 0.9} fill={color === "white" ? "#6b3a10" : "#e8b86d"} fontWeight="bold">
          {count}
        </text>
      )}
    </g>
  );
}

// ── Off Tray ─────────────────────────────────────────────────────────────────
function OffTray({ color, n, glowing, onClick }) {
  const fill = color === "white" ? WHITE_FILL : BLACK_FILL;
  const stroke = color === "white" ? WHITE_STROKE : BLACK_STROKE;
  const x = W - MARGIN + 5, w = MARGIN - 9, isW = color === "white";
  const ty = isW ? MARGIN : MARGIN + BOARD_H / 2 + 5, th = BOARD_H / 2 - 5;
  const y0 = isW ? MARGIN + 4 : MARGIN + BOARD_H / 2 + 8, maxH = BOARD_H / 2 - 14;
  const sp = Math.min(CR * 1.5, maxH / Math.max(n, 1));
  const circles = [];
  for (let i = 0; i < Math.min(n, 15); i++) {
    const cy = isW ? y0 + i * sp + CR : y0 + maxH - i * sp - CR;
    circles.push(
      <circle key={i} cx={x + w / 2} cy={cy} r={Math.min(CR * 0.7, w / 2 - 1)}
        fill={fill} stroke={stroke} strokeWidth="1.5" style={{ pointerEvents: "none" }} />
    );
  }
  return (
    <g onClick={glowing ? onClick : undefined} style={{ cursor: glowing ? "pointer" : "default" }}>
      <rect x={W - MARGIN + 3} y={ty} width={MARGIN - 6} height={th} rx={3} fill={BAR_C}
        stroke={glowing ? "rgba(80,255,140,0.9)" : "none"} strokeWidth="2" />
      {circles}
      {n > 0 && (
        <text x={x + w / 2} y={isW ? y0 + maxH - 4 : y0 + 4} textAnchor="middle" fontSize="10"
          fill={isW ? "#e8b86d" : "#f5edd0"} fontWeight="bold"
          dominantBaseline={isW ? "auto" : "hanging"} style={{ pointerEvents: "none" }}>
          {n}
        </text>
      )}
      <rect x={W - MARGIN + 3} y={ty} width={MARGIN - 6} height={th} rx={3} fill="transparent" />
    </g>
  );
}

// ── Styles for HTML elements ─────────────────────────────────────────────────
// Rendered width of the board (see S.svg), shared with the control row below it.
const BOARD_CSS_W = `min(100%, calc(max(200px, 100vh - 300px) * ${W / H}))`;

const S = {
  wrap: { fontFamily: "Georgia, serif" },
  score: { display: "flex", gap: 24, justifyContent: "center", alignItems: "center", marginBottom: 8 },
  scoreItem: { textAlign: "center" },
  scoreName: { color: "#a07840", fontSize: 11, textTransform: "uppercase", letterSpacing: 1 },
  scoreVal: { color: "#e8b86d", fontSize: 22, fontWeight: "bold" },
  // Fixed-height, single-line status so the board never moves when the text
  // changes (turn label <-> junker notice).
  turn: {
    color: "#7ddb7d", fontSize: 12, textAlign: "center", marginBottom: 6,
    height: 18, lineHeight: "18px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
  },
  // The board scales with the card width (height follows the aspect ratio)
  // and is capped by the viewport height so the controls below stay visible.
  // The cap is applied to the width (height cap * 800/500) so the box keeps
  // the board's aspect ratio and the shadow/rounded corners follow the drawn
  // board instead of letterboxing it.
  // The 300px budget covers the page/card chrome, the score and status lines,
  // both control rows and the one-line spectator count Game.jsx shows under
  // the board, so that line never makes a capped page scroll.
  svg: {
    display: "block", width: BOARD_CSS_W,
    height: "auto", aspectRatio: `${W} / ${H}`, maxWidth: W,
    maxHeight: "max(200px, calc(100vh - 300px))", margin: "0 auto",
    borderRadius: 10, boxShadow: "0 8px 40px #00000099",
  },
  // Controls sit directly under the board in two reserved-height rows, so
  // dice and buttons appearing/disappearing never shift the layout.
  // Row 1: dice + Roll / Pass. Row 2: waiting text + Resign.
  controls: {
    display: "flex", gap: 8, justifyContent: "center", alignItems: "center",
    flexWrap: "nowrap", height: 52, marginTop: 6,
  },
  // As wide as the drawn board, waiting text centred and Resign pushed to the
  // board's right edge, well away from Roll so it isn't hit by mistake.
  controlsSub: {
    display: "grid", gridTemplateColumns: "1fr auto 1fr", gap: 12, alignItems: "center",
    width: BOARD_CSS_W, maxWidth: W, margin: "0 auto", minHeight: 34,
  },
  diceGroup: { display: "flex", gap: 6, alignItems: "center", flexShrink: 0 },
  die: { width: "clamp(32px, 9vw, 44px)", height: "clamp(32px, 9vw, 44px)", display: "block" },
  btnRoll: {
    background: "#6b3a10", color: "#e8b86d", border: "1px solid #a06030",
    borderRadius: 8, padding: "9px 22px", fontSize: 14, cursor: "pointer", fontFamily: "Georgia, serif",
  },
  btnPass: {
    background: "#3a1a00", color: "#a07840", border: "1px solid #5a3010",
    borderRadius: 8, padding: "9px 22px", fontSize: 14, cursor: "pointer", fontFamily: "Georgia, serif",
  },
  btnResign: {
    gridColumn: 3, justifySelf: "end",
    background: "#2a1400", color: "#6b3a10", border: "1px solid #3a1a00",
    borderRadius: 8, padding: "6px 14px", fontSize: 13, cursor: "pointer", fontFamily: "Georgia, serif",
  },
  // Always rendered (hidden on your own turn) so Resign never moves sideways.
  waiting: { gridColumn: 2, color: "#6b3a10", fontSize: 13, whiteSpace: "nowrap" },
  // line-height 1 keeps the bold notice inside the fixed 18px status line.
  junker: { color: "#e8b86d", fontSize: 13, lineHeight: 1, fontWeight: "bold", letterSpacing: 1 },
};

// Elements that act on Space themselves when focused (native controls and
// ARIA widgets), so Space with one of them focused outside the board doesn't
// roll the dice.
const SPACE_OWNERS = [
  "input", "textarea", "select", "button", "a", "summary",
  "[role=button]", "[role=checkbox]", "[role=switch]", "[role=radio]",
  "[role=tab]", "[role=option]", "[role=combobox]", "[role=textbox]",
  "[role=menuitem]", "[role=menuitemcheckbox]", "[role=menuitemradio]",
].join(", ");

// ── Main Board Component ─────────────────────────────────────────────────────
export default function Board({
  gameState: gs,
  score,
  matchLength,
  gameNum,
  myColor,
  playerInfo,
  onRoll,
  onMove,
  onPass,
  onResign,
  readOnly = false,
  junkerNotice = null,
  // The match has ended (room.status === "finished"): nobody has a turn, so
  // there is no turn text and nothing on the board reacts, whatever the
  // game state says.
  gameOver = false,
  // Optional short text that temporarily replaces the turn label, e.g. the
  // result of the game that just ended within a match.
  gameNotice = null,
  // Tutorial extras (both optional):
  //   highlightLegal   – make the "this checker can move" hint clearly visible
  //   onIllegalAttempt – ({ from, to }) => void, called when the player clicks
  //                      something they can't move (to === null) or a point the
  //                      selected checker can't reach
  highlightLegal = false,
  onIllegalAttempt,
  // Bumped by Game on every server error and on the first ROOM_STATE after
  // each (re)connect; see rollSentFor.
  rollEpoch = 0,
}) {
  const [selected, setSelected] = useState(null);
  const { t } = useI18n();
  // A player's display name, or the translated colour when there is none.
  const nameOf = (color) => playerInfo?.[color]?.display_name
    ?? (color === "white" || color === "black" ? t(`common.${color}`) : color);

  // A spectator (no colour) never has a turn, so nothing on the board reacts.
  // Neither does anyone once the match is over.
  const isMyTurn = !gameOver && myColor != null && gs.turn === myColor;
  const canRoll = isMyTurn && gs.phase === "rolling";
  const canMove = isMyTurn && gs.phase === "moving";
  const noMoves = canMove && gs.legalMoves.length === 0;

  // Space rolls the dice, and so does the Roll button; both go through
  // tryRoll. A focused control outside the board (a text field, Rules, the
  // tutorial coach's buttons) keeps Space for itself, and so does an open
  // modal: the problem report <dialog>, or the rules drawer, which stays
  // mounted with aria-hidden while closed. preventDefault stops the page
  // scrolling and stops Space also clicking a focused Resign button.
  // rollSentFor allows one ROLL per chance to roll, so a double click, two
  // quick presses, or a click plus a press before the next ROOM_STATE don't
  // send ROLL twice. The chance is named by the server: gs.rollCount, the
  // number of rolls made so far in this game, goes up with every roll (the
  // player's own and the opponent's), and gameNum tells the games of a match
  // apart. So the key changes exactly when a new roll becomes possible,
  // whether or not React ever rendered the states in between, and a
  // ROOM_STATE that changes nothing (a spectator joining, say) doesn't let a
  // second ROLL through. Turn and phase are in the key too, for saved state
  // from a server without rollCount (read as 0). rollEpoch is in the key so
  // that a ROLL that may have been lost can be sent again: Game bumps it on
  // a server error, and after a reconnect on the first ROOM_STATE (not on
  // the reconnect itself, while the old state is still on screen). If that
  // state still shows this player to roll, the ROLL never arrived (issue
  // #281). The guard clears as soon as the key changes. It also clears when
  // onRoll reports that the send failed (returns false), so a click while
  // disconnected can be retried and shows the "not connected" toast each
  // time. onRoll gets the rollCount on screen, which Game sends with ROLL:
  // the server ignores a ROLL whose chance has already been used, so a
  // second ROLL that does get through (e.g. around a reconnect) shows no
  // error (issue #288).
  const wrapRef = useRef(null);
  const rollSentFor = useRef(null);
  const rollKey = `${gs.turn}|${gs.phase}|${gameNum ?? ""}|${gs.rollCount ?? 0}|${rollEpoch}`;
  // The latest props tryRoll needs, written after commit rather than during
  // render so a discarded render can't leave them stale. A layout effect runs
  // before the browser can dispatch another event to the new UI.
  const rollState = useRef({ allowed: false, key: null, onRoll: null, rollCount: undefined });
  useLayoutEffect(() => {
    if (rollSentFor.current !== rollKey) rollSentFor.current = null;
    rollState.current = { allowed: !readOnly && canRoll, key: rollKey, onRoll, rollCount: gs.rollCount };
  });
  // Stable identity, so the keydown listener below is attached only once.
  const tryRoll = useRef(() => {
    const { allowed, key, onRoll: roll, rollCount } = rollState.current;
    if (!allowed || rollSentFor.current === key) return false;
    rollSentFor.current = key;
    if (roll(rollCount) === false) rollSentFor.current = null;
    return true;
  }).current;
  useEffect(() => {
    const onKey = (e) => {
      if (e.code !== "Space" || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const el = e.target;
      if (el instanceof HTMLElement && el !== document.body && !wrapRef.current?.contains(el)
        && (el.isContentEditable || el.closest(SPACE_OWNERS))) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]:not([aria-hidden="true"])')) return;
      if (tryRoll()) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tryRoll]);

  const legalFroms = canMove ? new Set(gs.legalMoves.map(m => m.from)) : new Set();
  const legalDests = selected !== null
    ? new Set(gs.legalMoves.filter(m => m.from === selected).map(m => m.to))
    : new Set();

  // Any move that goes to "off"
  const canBearOff = canMove && gs.legalMoves.some(m => m.to === "off");

  function handleSelect(idx) {
    if (!canMove) return;
    if (selected !== null && legalDests.has(idx)) {
      const move = gs.legalMoves.find(m => m.from === selected && m.to === idx);
      if (move) { onMove(move.from, move.to, move.die); setSelected(null); return; }
    }
    // The bar is never a destination, so there is no reason to explain there
    // (pathOf("bar") is NaN and would yield the wrong "one die" note).
    if (onIllegalAttempt && idx !== "bar" && !legalFroms.has(idx)) {
      const ownHere = myColor === "white" ? gs.board[idx] > 0 : gs.board[idx] < 0;
      // Clicking another own (immovable) checker is about that checker, not
      // about moving the selected one onto it.
      if (ownHere) onIllegalAttempt({ from: idx, to: null });
      else if (selected !== null) onIllegalAttempt({ from: selected, to: idx });
    }
    setSelected(legalFroms.has(idx) ? (selected === idx ? null : idx) : null);
  }

  function handleBarClick() {
    if (!canMove) return;
    if (selected === "bar") {
      // If bar is selected and a legal dest was clicked, that's handled by handleSelect
      setSelected(null);
      return;
    }
    setSelected(legalFroms.has("bar") ? "bar" : null);
  }

  function handleOffClick() {
    if (!canMove || selected === null || !legalDests.has("off")) return;
    const move = gs.legalMoves.find(m => m.from === selected && m.to === "off");
    if (move) { onMove(move.from, move.to, move.die); setSelected(null); }
  }

  // ── Build SVG elements ───────────────────────────────────────────────────
  const elems = [];

  // Triangular points (base layer)
  for (let idx = 0; idx < 24; idx++) {
    const col = colOf(idx);
    const dark = isTop(idx) ? (col % 2 === 0) : (col % 2 === 1);
    elems.push(
      <polygon key={`tri${idx}`} points={triPoints(idx)} fill={dark ? TD : TL} opacity="0.88" />
    );
  }

  // Highlight overlays
  for (let idx = 0; idx < 24; idx++) {
    const isLegal = legalDests.has(idx);
    const isSel = selected === idx;
    const isHint = legalFroms.has(idx) && !isSel && canMove;

    if (isLegal || isSel || isHint) {
      elems.push(
        <polygon key={`ov${idx}`} points={triPoints(idx)}
          fill={isLegal ? LEGAL : isSel ? SEL : highlightLegal ? HINT_STRONG : HINT}
          stroke={isSel ? "rgba(255,255,255,0.7)" : isLegal ? "rgba(80,255,140,0.8)"
            : highlightLegal ? HINT_STRONG_STROKE : "none"}
          strokeWidth="1.5" style={{ pointerEvents: "none" }} />
      );
    }
  }

  // Point number labels
  for (let idx = 0; idx < 24; idx++) {
    const cx = ptCX(idx);
    const y = isTop(idx) ? MARGIN - 4 : MARGIN + BOARD_H + 12;
    elems.push(
      <text key={`lbl${idx}`} x={cx} y={y} textAnchor="middle" fontSize="8"
        fill="#7a5a30" style={{ pointerEvents: "none", userSelect: "none" }}>
        {idx + 1}
      </text>
    );
  }

  // Checkers on points
  for (let idx = 0; idx < 24; idx++) {
    const raw = gs.board[idx];
    if (raw === 0) continue;
    const color = raw > 0 ? "white" : "black";
    const n = Math.abs(raw);
    for (let i = 0; i < n; i++) {
      const cx = ptCX(idx);
      const cy = checkerY(idx, i, n);
      elems.push(
        <CheckerCircle key={`ck${idx}_${i}`} cx={cx} cy={cy} color={color}
          showCount={n > 5 && i === n - 1} count={n} />
      );
    }
  }

  // Click areas for points (transparent polygons on top)
  for (let idx = 0; idx < 24; idx++) {
    elems.push(
      <polygon key={`ca${idx}`} points={triPoints(idx)} fill="transparent"
        style={{ cursor: canMove ? "pointer" : "default" }}
        onClick={() => handleSelect(idx)} />
    );
  }

  // Bar checkers and click areas
  ["white", "black"].forEach(c => {
    const n = gs.bar[c];
    const onTop = c === "white";
    const bySec = onTop ? MARGIN + 2 : MARGIN + BOARD_H / 2 + 8;
    const bhSec = BOARD_H / 2 - 10;
    const isBarSel = selected === "bar" && myColor === c;
    const canSel = canMove && c === myColor && legalFroms.has("bar");

    // Bar highlight
    if (isBarSel) {
      elems.push(
        <rect key={`bsel${c}`} x={MARGIN + HALF_W} y={bySec} width={BAR_W} height={bhSec}
          rx={4} fill={SEL} stroke="rgba(255,255,255,0.7)" strokeWidth="1.5"
          style={{ pointerEvents: "none" }} />
      );
    } else if (canSel) {
      elems.push(
        <rect key={`bsh${c}`} x={MARGIN + HALF_W} y={bySec} width={BAR_W} height={bhSec}
          rx={4} fill={highlightLegal ? HINT_STRONG : HINT}
          stroke={highlightLegal ? HINT_STRONG_STROKE : "rgba(255,255,255,0.3)"} strokeWidth="1"
          style={{ pointerEvents: "none" }} />
      );
    }

    // Bar checkers
    if (n > 0) {
      for (let i = 0; i < Math.min(n, 4); i++) {
        const bcy = onTop
          ? MARGIN + CR + 6 + i * CR * 2.2
          : MARGIN + BOARD_H - CR - 6 - i * CR * 2.2;
        elems.push(
          <CheckerCircle key={`bck${c}${i}`}
            cx={MARGIN + HALF_W + BAR_W / 2} cy={bcy} color={c}
            showCount={false} count={0} />
        );
      }
      if (n > 4) {
        elems.push(
          <text key={`bcnt${c}`} x={MARGIN + HALF_W + BAR_W / 2}
            y={onTop ? MARGIN + BOARD_H / 2 - 14 : MARGIN + BOARD_H / 2 + 18}
            textAnchor="middle" fontSize="12"
            fill={c === "white" ? WHITE_FILL : BLACK_FILL}
            fontWeight="bold" style={{ pointerEvents: "none" }}>
            {n}
          </text>
        );
      }
    }

    // Bar click area
    elems.push(
      <rect key={`bca${c}`} x={MARGIN + HALF_W} y={bySec} width={BAR_W} height={bhSec}
        fill="transparent" style={{ cursor: canSel ? "pointer" : "default" }}
        onClick={() => c === myColor && handleBarClick()} />
    );
  });

  // ── Dice rendering ─────────────────────────────────────────────────────
  const diceAll = gs.rolledDice.length > 0
    ? gs.rolledDice.map((d, i) => {
      const stillAvail = gs.dice.filter(x => x === d).length;
      const countBefore = gs.rolledDice.slice(0, i).filter(x => x === d).length;
      const used = countBefore >= stillAvail;
      return <SvgDie key={i} value={d} color={gs.turn} used={used} />;
    })
    : null;

  const turnLabel = gameOver ? null : (isMyTurn
    ? (canRoll ? t("board.yourTurnRoll") : t("board.yourTurnMove"))
    : t("board.othersTurn", { name: nameOf(gs.turn) }));

  return (
    <div ref={wrapRef} style={S.wrap}>
      {/* Score */}
      <div style={S.score}>
        <div style={S.scoreItem}>
          <div style={S.scoreName}>{nameOf("white")}</div>
          <div style={S.scoreVal}>{score.white}</div>
        </div>
        <div style={{ textAlign: "center", color: "#4a2800", fontSize: 12, lineHeight: 1.4 }}>
          {gameNum != null && matchLength
            ? <><span style={{ fontSize: 13, color: "#7a5a30" }}>{t("board.gameOf", { n: gameNum, total: matchLength })}</span><br /></>
            : null}
          <span>{t("board.points")}</span>
        </div>
        <div style={S.scoreItem}>
          <div style={S.scoreVal}>{score.black}</div>
          <div style={S.scoreName}>{nameOf("black")}</div>
        </div>
      </div>

      {/* Status line: a junker or game-result notice temporarily replaces the
          turn label; it is empty once the match is over. */}
      <div style={S.turn}>
        {junkerNotice
          ? <span style={S.junker}>{t("board.junker", { name: nameOf(junkerNotice) })}</span>
          : gameNotice
            ? <span style={S.junker}>{gameNotice}</span>
            : turnLabel}
      </div>

      {/* SVG Board */}
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={S.svg}>
        {/* Frame & background */}
        <rect x={0} y={0} width={W} height={H} rx={12} fill={FRAME} />
        <rect x={8} y={8} width={W - 16} height={H - 16} rx={8} fill={INNER} />
        <rect x={MARGIN} y={MARGIN} width={BOARD_W} height={BOARD_H} fill={BG} />

        {/* Wood grain lines */}
        {[0.15, 0.35, 0.55, 0.75, 0.9].map((t, i) => (
          <line key={i} x1={MARGIN} y1={MARGIN + BOARD_H * t} x2={MARGIN + BOARD_W}
            y2={MARGIN + BOARD_H * t} stroke="#b07830" strokeWidth="0.5" opacity="0.25" />
        ))}

        {/* Center divider */}
        <rect x={MARGIN} y={MARGIN + BOARD_H / 2 - 4} width={BOARD_W} height={8}
          fill={BAR_S} opacity="0.5" />

        {/* Bar column (top half) */}
        <rect x={MARGIN + HALF_W} y={MARGIN + 2} width={BAR_W}
          height={BOARD_H / 2 - 10} rx={4} fill={BAR_C} />
        <rect x={MARGIN + HALF_W + 3} y={MARGIN + 4} width={BAR_W - 6}
          height={BOARD_H / 2 - 14} rx={3} fill={INNER} opacity="0.6" />

        {/* Bar column (bottom half) */}
        <rect x={MARGIN + HALF_W} y={MARGIN + BOARD_H / 2 + 8} width={BAR_W}
          height={BOARD_H / 2 - 10} rx={4} fill={BAR_C} />
        <rect x={MARGIN + HALF_W + 3} y={MARGIN + BOARD_H / 2 + 10} width={BAR_W - 6}
          height={BOARD_H / 2 - 14} rx={3} fill={INNER} opacity="0.6" />

        {/* All dynamic elements (triangles, checkers, highlights, click areas) */}
        {elems}

        {/* Off trays */}
        <OffTray color="white" n={gs.off.white || 0}
          glowing={canBearOff && selected !== null && legalDests.has("off") && myColor === "white"}
          onClick={handleOffClick} />
        <OffTray color="black" n={gs.off.black || 0}
          glowing={canBearOff && selected !== null && legalDests.has("off") && myColor === "black"}
          onClick={handleOffClick} />

        {/* Board border */}
        <rect x={MARGIN} y={MARGIN} width={BOARD_W} height={BOARD_H}
          fill="none" stroke={FRAME} strokeWidth="2.5" />
      </svg>

      {/* Dice + primary action (reserved height) */}
      <div style={S.controls}>
        {diceAll && <div style={S.diceGroup}>{diceAll}</div>}
        {!readOnly && canRoll && (
          <button style={S.btnRoll} onClick={tryRoll} aria-keyshortcuts="Space">{t("board.roll")}</button>
        )}
        {!readOnly && noMoves && (
          <button style={S.btnPass} onClick={onPass}>{t("board.pass")}</button>
        )}
      </div>

      {/* Secondary actions (reserved height) */}
      {!readOnly && (
        <div style={S.controlsSub}>
          <span style={{ ...S.waiting, visibility: isMyTurn ? "hidden" : "visible" }}
            aria-hidden={isMyTurn}>{t("board.waiting")}</span>
          <button style={S.btnResign}
            onClick={() => { if (window.confirm(t("board.resignConfirm"))) onResign(); }}>
            {t("board.resign")}
          </button>
        </div>
      )}
    </div>
  );
}
