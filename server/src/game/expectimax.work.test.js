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

const { computeBestTurnSequence } = await import("./expectimax.js");

const MAX_OWN_CANDIDATES = 20;  // expectimax.js: turns searched to 2 ply
const ROLLS = 21;               // distinct dice outcomes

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

  const moves = computeBestTurnSequence(gs, "white", Infinity);
  expect(ownTurns.map(s => s.moves)).toContainEqual(moves);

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
});
