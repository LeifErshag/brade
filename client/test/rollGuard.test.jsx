// The roll guard (Board.jsx rollSentFor, fed by Game.jsx): one ROLL per
// chance to roll, named by the server's gameState.rollCount (issue #281).
// Game and Board render for real, with the real useSocket over a fake
// WebSocket; only the router's navigate, the auth context and components
// unrelated to rolling are mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { I18nProvider } from "../src/i18n/I18nContext.jsx";
import { STORAGE_KEY } from "../src/i18n/core.js";
import en from "../src/i18n/en.js";
import Game from "../src/pages/Game.jsx";

// Hoisted with the vi.mock calls below, which run before the imports.
const { ROOM } = vi.hoisted(() => ({ ROOM: "ROLLROOM" }));
const ME       = "user-me";
const OPPONENT = "user-them";

const mocks = vi.hoisted(() => ({
  navigate: null,
  auth:     null,
}));

vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => mocks.navigate,
  useParams:   () => ({ roomId: ROOM }),
}));
vi.mock("../src/AuthContext.jsx", () => ({ useAuth: () => mocks.auth }));
vi.mock("../src/remoteLog.js", async (importOriginal) => ({
  ...(await importOriginal()),
  clientLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/components/RulesDrawer.jsx",   () => ({ default: () => null }));
vi.mock("../src/components/ReportProblem.jsx", () => ({ default: () => null }));
vi.mock("../src/components/TutorialCoach.jsx", () => ({ default: () => null }));

// A WebSocket the test drives by hand: open(), receive(msg), drop().
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN       = 1;
  static CLOSING    = 2;
  static CLOSED     = 3;
  static all = [];

  constructor(url) {
    this.url        = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent       = [];
    FakeWebSocket.all.push(this);
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close()    { this.readyState = FakeWebSocket.CLOSED; }

  open() {
    act(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    });
  }
  receive(msg) {
    act(() => { this.onmessage?.({ data: JSON.stringify(msg) }); });
  }
  drop() {
    act(() => {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code: 1006, reason: "", wasClean: false });
    });
  }
}

const socket = () => FakeWebSocket.all.at(-1);
const rolls  = () => FakeWebSocket.all.flatMap(ws => ws.sent).filter(m => m.type === "ROLL");

// Wait out useSocket's reconnect backoff, then open the new socket.
function reconnect() {
  const before = FakeWebSocket.all.length;
  act(() => { vi.advanceTimersByTime(2000); });
  expect(FakeWebSocket.all.length).toBe(before + 1);
  socket().open();
}

// A game in progress; I am white. rollCount undefined leaves the field out,
// as in state saved by a server from before it existed.
function playingRoom({ turn = "white", phase = "rolling", rollCount, gameNum = 1 } = {}) {
  const board = new Array(24).fill(0);
  board[0]  = 15;
  board[12] = -15;
  const gameState = {
    board,
    bar:        { white: 0, black: 0 },
    off:        { white: 0, black: 0 },
    turn,
    phase,
    dice:       phase === "moving" ? [6, 5] : [],
    rolledDice: phase === "moving" ? [6, 5] : [],
    legalMoves: phase === "moving" ? [{ from: 0, to: 6, die: 6 }] : [],
    moveSeq:    0,
    firstMove:  false,
    ...(rollCount === undefined ? {} : { rollCount }),
  };
  return {
    roomId:      ROOM,
    status:      "playing",
    players:     { white: ME, black: OPPONENT },
    playerInfo:  { white: { display_name: "Me" }, black: { display_name: "Them" } },
    ready:       { white: true, black: true },
    matchLength: 3,
    score:       { white: 0, black: 0 },
    gameNum,
    isAi:        false,
    gameState,
  };
}

const state = (over) => ({ type: "ROOM_STATE", room: playingRoom(over), spectatorCount: 0 });

function openPage(over) {
  render(
    <MemoryRouter>
      <I18nProvider>
        <Game />
      </I18nProvider>
    </MemoryRouter>
  );
  expect(FakeWebSocket.all).toHaveLength(1);
  socket().open();
  socket().receive(state(over));
}

const rollButton = () => screen.queryByRole("button", { name: en.board.roll });
function clickRoll() {
  const btn = rollButton();
  expect(btn).not.toBeNull();
  fireEvent.click(btn);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}"))));
  vi.spyOn(console, "info").mockImplementation(() => {});
  FakeWebSocket.all = [];
  mocks.navigate = vi.fn();
  mocks.auth = { user: { id: ME }, loading: false, token: "user-jwt", authFetch: vi.fn() };
  localStorage.setItem(STORAGE_KEY, "en");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});

describe("one ROLL per chance to roll", () => {
  it("sends one ROLL for a double click and for Space after a click", () => {
    openPage({ rollCount: 4 });
    clickRoll();
    clickRoll();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", bubbles: true }));
    });
    expect(rolls()).toHaveLength(1);
  });

  it("does not let a ROOM_STATE that changes nothing through", () => {
    openPage({ rollCount: 4 });
    clickRoll();
    // A spectator joining: the same state again.
    socket().receive(state({ rollCount: 4 }));
    clickRoll();
    expect(rolls()).toHaveLength(1);
  });
});

describe("after a reconnect", () => {
  it("does not send a second ROLL while the old rolling state is still shown", () => {
    openPage({ rollCount: 4 });
    clickRoll();
    socket().drop();
    reconnect();
    // Connected again, but the server's state has not arrived yet: the page
    // still shows me to roll.
    clickRoll();
    expect(rolls()).toHaveLength(1);

    // The server had the roll.
    socket().receive(state({ phase: "moving", rollCount: 5 }));
    expect(rollButton()).toBeNull();
    expect(rolls()).toHaveLength(1);
  });

  it("lets the player roll again when the server's state shows the ROLL never arrived", () => {
    openPage({ rollCount: 4 });
    clickRoll();
    socket().drop();
    reconnect();
    socket().receive(state({ rollCount: 4 }));
    clickRoll();
    expect(rolls()).toHaveLength(2);
    expect(socket().sent).toEqual([{ type: "ROLL", rollCount: 4 }]);
  });
});

describe("a new chance to roll", () => {
  it("comes with the next turn, even without the states in between", () => {
    openPage({ rollCount: 4 });
    clickRoll();
    // My move and the opponent's whole turn arrive as one update.
    socket().receive(state({ rollCount: 6 }));
    clickRoll();
    expect(rolls()).toHaveLength(2);
  });

  it("comes with the next game of a match", () => {
    openPage({ rollCount: 0 });
    clickRoll();
    // The game ended at once (say by a resignation) and I start the next.
    socket().receive(state({ rollCount: 0, gameNum: 2 }));
    clickRoll();
    expect(rolls()).toHaveLength(2);
  });

  it("comes with a server error", () => {
    openPage({ rollCount: 4 });
    clickRoll();
    socket().receive({ type: "ERROR", message: "Server error" });
    clickRoll();
    expect(rolls()).toHaveLength(2);
  });

  it("comes with the next turn in state saved without rollCount", () => {
    openPage({});
    clickRoll();
    socket().receive(state({ phase: "moving" }));
    socket().receive(state({ turn: "black" }));
    socket().receive(state({}));
    clickRoll();
    expect(rolls()).toHaveLength(2);
  });
});

describe("the rollCount sent with ROLL (issue #288)", () => {
  it("is the one on screen when the player rolls", () => {
    openPage({ rollCount: 4 });
    clickRoll();
    socket().receive(state({ rollCount: 6 }));
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", bubbles: true }));
    });
    expect(rolls()).toEqual([{ type: "ROLL", rollCount: 4 }, { type: "ROLL", rollCount: 6 }]);
  });

  it("is left out for state saved without rollCount", () => {
    openPage({});
    clickRoll();
    expect(rolls()).toEqual([{ type: "ROLL" }]);
  });
});

describe("a ROLL that could not be sent", () => {
  it("can be retried", () => {
    openPage({ rollCount: 4 });
    socket().drop();
    clickRoll();
    clickRoll();
    expect(rolls()).toHaveLength(0);
    expect(screen.getAllByText(en.game.notConnected)).toHaveLength(2);
    reconnect();
    socket().receive(state({ rollCount: 4 }));
    clickRoll();
    expect(rolls()).toHaveLength(1);
  });
});
