// ── Grandmaster's search worker (#106) ───────────────────────────────────────
// searchOffThread runs computeBestTurnSequence in a worker thread:
//   1. it answers what the search answers on the main thread;
//   2. the main thread's event loop keeps running while it searches;
//   3. a search that throws in the worker rejects, and the worker goes on;
//   4. if the worker exits, pending searches reject and the next search
//      starts a new worker;
//   5. a worker exiting after a new one started rejects only its own
//      searches, not the new worker's;
//   6. a worker that does not answer a search in time is stopped: that
//      search rejects, and the searches queued behind it are answered by a
//      new worker (#124); an answer it posts after the timeout is dropped
//      (#131);
//   7. searches queued behind a slow one are not timed until the worker
//      starts on them, so a long queue is not taken for a hang;
//   8. the worker does not keep the process from exiting, even when the
//      first search fails before reaching it;
//   9. the worker searches with a budget, not unbudgeted (Infinity) (#294).

import { jest } from "@jest/globals";
import { setInterval, clearInterval, setImmediate } from "node:timers";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchOffThread, stopSearchWorker, configureSearchWorker } from "./expectimaxThread.js";
import { computeBestTurnSequence } from "./expectimax.js";
import { pathToIdx } from "./engine.js";

function gsWith(color, dice, placements) {
  const gs = {
    board: new Array(24).fill(0),
    bar:   { white: 0, black: 0 },
    off:   { white: 0, black: 0 },
    turn:  color,
    phase: "moving",
    dice:  dice.slice(),
    rolledDice: dice.slice(),
    legalMoves: [],
    moveSeq: 0,
    firstMove: false,
  };
  for (const [c, pos, n] of placements) gs.board[pathToIdx(c, pos)] = c === "white" ? n : -n;
  return gs;
}

const midGame = () => gsWith("white", [2, 4], [
  ["white", 0, 11], ["white", 6, 1], ["white", 11, 1], ["white", 16, 1], ["white", 21, 1],
  ["black", 0, 15],
]);

afterAll(() => stopSearchWorker());

describe("with the real worker", () => {
  // The answer timeout (1000 ms by default) is raised: these tests do not
  // test it, and on a loaded machine a cold worker (module load and JIT
  // warm-up count against it) can take longer than that over a heavy search.
  // Jest's 5 s per-test timeout still applies.
  beforeEach(async () => {
    await stopSearchWorker();
    configureSearchWorker({ answerTimeoutMs: 60_000 });
  });
  afterEach(async () => {
    await stopSearchWorker();
    configureSearchWorker();
  });

  test("the event loop keeps running during a search", async () => {
    // A wide-open doubles position, one of the heaviest searches (see
    // expectimax.work.test.js).
    const board = [2, 2, -2, -2, 0, -2, -2, 0, 1, 2, 0, 1, 0, -2, -2, 1, 1, 2, 1, -2, 0, 0, 2, -1];
    const gs = { ...gsWith("white", [2, 2, 2, 2], []), board };
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      const search = searchOffThread(gs, "white");
      expect(ticks).toBe(0);
      const moves = await search;
      expect(moves.length).toBeGreaterThan(0);
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
    }
  });
});

// ── The worker searches with a budget, not unbudgeted (Infinity) ────────────
// expectimaxWorker.js must pass computeBestTurnSequence a budget, not search
// unbudgeted (Infinity). Checked without timing: with a clock that moves on a
// second at every reading (in the worker, and here on the main thread), a
// budgeted search answers its 1-ply choice, which in midGame() is not the
// move the full search picks. This tells a budget from none, not one budget
// from another: any finite budget below about 21 s gives the same answer.

describe("with a clock that moves on a second at every reading", () => {
  beforeEach(async () => {
    await stopSearchWorker();
    configureSearchWorker({
      workerUrl: new URL("./expectimaxWorker.fastclock.fixture.js", import.meta.url),
      answerTimeoutMs: 60_000, // as above; this one is not a heavy search
    });
  });
  afterEach(async () => {
    await stopSearchWorker();
    configureSearchWorker();
  });

  test("the worker answers what a search with the default budget answers", async () => {
    const gs = midGame();
    let now = 0;
    jest.spyOn(Date, "now").mockImplementation(() => (now += 1000));
    let budgeted;
    try {
      budgeted = computeBestTurnSequence(gs, "white");
    } finally {
      jest.restoreAllMocks();
    }
    // Precondition: the budget makes a difference here.
    expect(budgeted).not.toEqual(computeBestTurnSequence(gs, "white", Infinity));
    expect(await searchOffThread(gs, "white")).toEqual(budgeted);
  });
});

// ── Compared with the main thread ───────────────────────────────────────────
// With the search's 500 ms budget, a loaded machine can stop the worker's
// search and the main thread's at different points, so they pick different
// moves (#294). Here neither has a budget: the worker is the real one with its
// clock stopped, and the main thread searches with an infinite budget. The
// answer timeout (1000 ms by default) is raised too, so a cold worker on a
// loaded machine is not stopped as hung; these tests do not test it. Jest's
// 5 s per-test timeout still applies, far above these light searches.

describe("compared with an unbudgeted search on the main thread", () => {
  const unbudgeted = (gs, color) => computeBestTurnSequence(gs, color, Infinity);

  beforeEach(async () => {
    await stopSearchWorker();
    configureSearchWorker({
      workerUrl: new URL("./expectimaxWorker.unbudgeted.fixture.js", import.meta.url),
      answerTimeoutMs: 60_000,
    });
  });
  afterEach(async () => {
    await stopSearchWorker();
    configureSearchWorker();
  });

  test("answers what the search answers on the main thread", async () => {
    const gs = midGame();
    expect(await searchOffThread(gs, "white")).toEqual(unbudgeted(gs, "white"));
  });

  test("a search that throws rejects, and the worker answers the next one", async () => {
    await expect(searchOffThread({ dice: [1, 2] }, "white")).rejects.toThrow();
    const gs = midGame();
    expect(await searchOffThread(gs, "white")).toEqual(unbudgeted(gs, "white"));
  });

  test("pending searches reject when the worker exits; the next search starts a new one", async () => {
    const gs = midGame();
    const pending = searchOffThread(gs, "white");
    const settled = expect(pending).rejects.toThrow(/exited/);
    await stopSearchWorker();
    await settled;
    expect(await searchOffThread(gs, "white")).toEqual(unbudgeted(gs, "white"));
  });

  test("an old worker exiting does not reject the new worker's searches", async () => {
    const gs = midGame();
    await searchOffThread(gs, "white"); // the worker is up
    const old = searchOffThread(gs, "white");
    const oldSettled = expect(old).rejects.toThrow(/exited/);
    const stopping = stopSearchWorker(); // not awaited: the old worker exits later
    const fresh = searchOffThread(gs, "white"); // starts a new worker
    await stopping;
    await oldSettled;
    expect(await fresh).toEqual(unbudgeted(gs, "white"));
  });

  test("a game state that cannot be cloned rejects, and the worker goes on", async () => {
    const gs = midGame();
    await expect(searchOffThread({ ...gs, extra: () => {} }, "white")).rejects.toThrow();
    expect(await searchOffThread(gs, "white")).toEqual(unbudgeted(gs, "white"));
  });
});

// ── Slow and hung workers (#124) ─────────────────────────────────────────────

describe("with a stand-in worker that is busy for busyMs per search", () => {
  const busy = busyMs => searchOffThread({ busyMs }, "white");

  beforeEach(async () => {
    await stopSearchWorker();
    configureSearchWorker({ workerUrl: new URL("./expectimaxWorker.fixture.js", import.meta.url), answerTimeoutMs: 1000 });
  });
  afterEach(async () => {
    await stopSearchWorker();
    configureSearchWorker();
  });

  test("a hung worker is stopped: its search rejects, and the queued ones move to a new worker", async () => {
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const hung = busy(60000);
      const queued = [busy(0), busy(1)];
      await expect(hung).rejects.toThrow("did not answer within 1000 ms");
      expect(await Promise.all(queued)).toEqual([[0], [1]]);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("did not answer"));
    } finally {
      error.mockRestore();
    }
    expect(await busy(0)).toEqual([0]);
  });

  test("an answer that arrives after the timeout is dropped", async () => {
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await busy(0)).toEqual([0]); // the worker is online, so timed
      const late = busy(100);
      const settled = expect(late).rejects.toThrow("did not answer within 1000 ms");
      // Block the main thread past the timeout: the worker answers meanwhile,
      // but the timer runs before that answer is handled and stops the worker.
      // Blocked from the check phase, so the next loop turn starts with timers.
      await new Promise(resolve => setImmediate(() => {
        const end = Date.now() + 1500;
        while (Date.now() < end);
        resolve();
      }));
      await settled;
      expect(error).toHaveBeenCalledWith(expect.stringContaining("main thread"));
    } finally {
      error.mockRestore();
    }
    expect(await busy(0)).toEqual([0]);
  });

  test("searches queued behind a slow one are not timed out while they wait", async () => {
    // 4 × 400 ms in all, well past the 1000 ms timeout; each one is within it.
    const searches = [busy(400), busy(400), busy(400), busy(400)];
    expect(await Promise.all(searches)).toEqual([[400], [400], [400], [400]]);
  });
});

describe("the worker does not keep the process alive", () => {
  const moduleUrl = new URL("./expectimaxThread.js", import.meta.url).href;
  let dir;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "brade-worker-")); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // Runs `body` as a script file (the worker inherits the process's flags,
  // so not with -e) in a new Node process that has imported searchOffThread,
  // and returns how it ended. A process kept alive by the worker is killed by
  // the timeout.
  const run = (name, body) => {
    const file = join(dir, `${name}.mjs`);
    writeFileSync(file, `import { searchOffThread } from ${JSON.stringify(moduleUrl)};
${body}`);
    return spawnSync(process.execPath, [file], { timeout: 10000, encoding: "utf8" });
  };

  test.each([
    ["after a search answers", "answers",
      `const moves = await searchOffThread(${JSON.stringify(midGame())}, "white");
       console.log(moves.length > 0 ? "answered" : "no moves");`,
      "answered"],
    ["when the first search cannot be sent to it", "uncloneable",
      `await searchOffThread({ f() {} }, "white").catch(() => console.log("rejected"));`,
      "rejected"],
  ])("%s", (_label, name, body, stdout) => {
    const result = run(name, body);
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe(stdout);
    expect(result.status).toBe(0);
  }, 15000);
});
