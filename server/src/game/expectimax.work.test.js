// ── How much work Grandmaster's full search does (#62, #269) ─────────────────
// A wide-open doubles position, one of the heaviest found, must be searched in
// full (without the time budget of #106, so the budget cannot hide a slower
// search) at a bounded cost. This used to be a wall-clock limit, which failed
// now and then when the suite ran alongside other CPU-heavy test files: wall
// time measures the machine's load as much as the search. The search's cost is
// dominated by enumerating the opponent's replies and valuing their final
// positions, so those are counted instead. The counts are the same on any
// machine under any load.
//
// Counts do not see a search that does the same work more slowly, though, so
// two loose time caps (#283) back them up, each set far above the normal cost
// so that a slow or busy CI runner stays well under it, but low enough that an
// order-of-magnitude regression goes over. Both are the CPU time of the test's
// own thread (process.threadCpuUsage), not wall time, so other test files
// running alongside do not count, and neither does garbage collection on
// helper threads.
// - The full search normally takes about 0.4 s; the cap is 2 s. A 10x slower
//   legalTurnSequences() takes it to about 2.6 s.
// - evaluate() is timed on its own: with the search's evaluation cache it is a
//   small share of the search, so even a 10x slower evaluate() adds well under
//   the search cap. It is timed per position over a few thousand reply
//   positions. It normally takes about 1.5 us; the cap is 5 us. A 10x slower
//   evaluate() takes about 10 us.
//
// The engine is the real one, wrapped to count calls.

import { jest } from "@jest/globals";
import * as engine from "./engine.js";

const counts = { enumerations: 0, sequences: 0, checkWins: 0 };
jest.unstable_mockModule("./engine.js", () => ({
  ...engine,
  legalTurnSequences: (...args) => {
    const seqs = engine.legalTurnSequences(...args);
    counts.enumerations++;
    counts.sequences += seqs.length;
    return seqs;
  },
  checkWin: (...args) => {
    counts.checkWins++;
    return engine.checkWin(...args);
  },
}));

const { computeBestTurnSequence, evaluate } = await import("./expectimax.js");

const MAX_OWN_CANDIDATES = 20;  // expectimax.js: turns searched to 2 ply
const ROLLS = 21;               // distinct dice outcomes

const SEARCH_CPU_CAP_MS = 2000;
const EVALUATE_CAP_US   = 5;
const EVALUATE_ROUNDS   = 30;
// A slow runner may take far longer in wall time than the CPU-time cap;
// Jest's default 5 s must not fail the test first.
const TEST_TIMEOUT_MS   = 60_000;

// CPU milliseconds (user + system) this thread spends in fn.
function cpuMs(fn) {
  const start = process.threadCpuUsage();
  const result = fn();
  const { user, system } = process.threadCpuUsage(start);
  return { result, ms: (user + system) / 1000 };
}

// Many blots and short stacks on both sides, white rolls 2-2.
function wideOpenDoubles() {
  return {
    board: [2, 2, -2, -2, 0, -2, -2, 0, 1, 2, 0, 1, 0, -2, -2, 1, 1, 2, 1, -2, 0, 0, 2, -1],
    bar:   { white: 0, black: 0 },
    off:   { white: 0, black: 0 },
    turn:  "white",
    phase: "moving",
    dice:  [2, 2, 2, 2],
    rolledDice: [2, 2, 2, 2],
    legalMoves: [],
    moveSeq: 0,
    firstMove: false,
  };
}

test("a wide-open doubles position is searched in full at a bounded cost", () => {
  const gs = wideOpenDoubles();
  const ownTurns = engine.legalTurnSequences(gs, "white");
  expect(ownTurns.length).toBeGreaterThan(MAX_OWN_CANDIDATES);   // so pruning applies

  const { result: moves, ms } = cpuMs(() => computeBestTurnSequence(gs, "white", Infinity));
  expect(ownTurns.map(s => s.moves)).toContainEqual(moves);
  expect(ms).toBeLessThan(SEARCH_CPU_CAP_MS);

  // Our turns are enumerated once, then each searched candidate's reply
  // sequences once per roll: at most 20 candidates, never all of our turns.
  expect(counts.enumerations).toBe(1 + MAX_OWN_CANDIDATES * ROLLS);
  // Every reply of every roll is scored (#62): this position has about 52,000
  // of them over the search. Well above that means the enumeration grew.
  expect(counts.sequences).toBeGreaterThan(40_000);
  expect(counts.sequences).toBeLessThan(65_000);
  // Reply positions reached more than once are valued once (the search's
  // evaluation cache): far fewer win checks than replies enumerated.
  expect(counts.checkWins).toBeLessThan(counts.sequences / 4);
}, TEST_TIMEOUT_MS);

test("evaluate() values a reply position at a bounded cost", () => {
  // Black's replies to two rolls after each of white's turns in the
  // wide-open position: the kind of positions the search values.
  const positions = [];
  for (const { finalGs } of engine.legalTurnSequences(wideOpenDoubles(), "white")) {
    for (const dice of [[3, 1], [5, 5, 5, 5]]) {
      const replies = engine.legalTurnSequences({ ...finalGs, dice, moveSeq: 0 }, "black");
      for (const reply of replies) positions.push(reply.finalGs);
    }
  }
  const sample = positions.filter((_, i) => i % 4 === 0);
  expect(sample.length).toBeGreaterThan(2000);

  let sink = 0;   // uses every result, so no call can be optimised away
  const valueAll = () => { for (const p of sample) sink += evaluate(p, "white"); };
  valueAll();     // warm-up, so compiling evaluate() is not timed

  // Many rounds, so the total is far above the CPU clock's resolution
  // (about 16 ms on Windows).
  const { ms } = cpuMs(() => { for (let r = 0; r < EVALUATE_ROUNDS; r++) valueAll(); });
  expect(Number.isFinite(sink)).toBe(true);
  expect(ms * 1000 / (EVALUATE_ROUNDS * sample.length)).toBeLessThan(EVALUATE_CAP_US);
}, TEST_TIMEOUT_MS);
