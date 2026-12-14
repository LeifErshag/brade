// ── Stand-in for expectimaxWorker.js in expectimaxThread.test.js (#294) ─────
// The real worker, with its clock stopped. computeBestTurnSequence measures
// its time budget with Date.now(), so here no search is ever cut short: the
// worker's answer no longer depends on how loaded the machine is, and can be
// compared with an unbudgeted search on the main thread. The stopped clock
// is this worker thread's own; the main thread's is untouched.

Date.now = () => 0;
await import("./expectimaxWorker.js");
