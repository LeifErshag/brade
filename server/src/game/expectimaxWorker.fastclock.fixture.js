// ── Stand-in for expectimaxWorker.js in expectimaxThread.test.js (#294) ─────
// The real worker, with a clock that moves on a second at every reading.
// computeBestTurnSequence measures its time budget with Date.now(), so a
// search with the normal 500 ms budget runs out of time at its first check
// and answers its 1-ply choice, every time and however loaded the machine
// is. An unbudgeted search would still search in full. The clock is this
// worker thread's own; the main thread's is untouched.

let now = 0;
Date.now = () => (now += 1000);
await import("./expectimaxWorker.js");
