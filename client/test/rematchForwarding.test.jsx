// Rematch forwarding on the result page (Game.jsx + useSocket.js): when and
// how a player is sent on to the rematch room. Game renders for real, with
// the real useSocket over a fake WebSocket; only the router's navigate, the
// auth context and components unrelated to the result page are mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { I18nProvider } from "../src/i18n/I18nContext.jsx";
import { STORAGE_KEY } from "../src/i18n/core.js";
import en from "../src/i18n/en.js";
import Game from "../src/pages/Game.jsx";
import { FakeWebSocket, allSent, reconnect, socket } from "./fakeWebSocket.js";

// Hoisted with the vi.mock calls below, which run before the imports.
const { OLD_ROOM } = vi.hoisted(() => ({ OLD_ROOM: "OLDROOM1" }));
const NEW_ROOM = "NEWROOM2";
const ME       = "user-me";
const OPPONENT = "user-them";
const GUEST    = "guest-me";

const mocks = vi.hoisted(() => ({
  navigate: null,
  auth:     null,
}));

vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => mocks.navigate,
  useParams:   () => ({ roomId: OLD_ROOM }),
}));
vi.mock("../src/AuthContext.jsx", () => ({ useAuth: () => mocks.auth }));
vi.mock("../src/remoteLog.js", async (importOriginal) => ({
  ...(await importOriginal()),
  clientLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/components/Board.jsx",         () => ({ default: () => null }));
vi.mock("../src/components/RulesDrawer.jsx",   () => ({ default: () => null }));
vi.mock("../src/components/ReportProblem.jsx", () => ({ default: () => null }));
vi.mock("../src/components/TutorialCoach.jsx", () => ({ default: () => null }));

const rematchRequests = () => allSent().filter(m => m.type === "REMATCH");

function finishedRoom(over = {}) {
  return {
    status:        "finished",
    players:       { white: ME, black: OPPONENT },
    playerInfo:    { white: { display_name: "Me" }, black: { display_name: "Them" } },
    ready:         { white: false, black: false },
    matchLength:   1,
    score:         { white: 1, black: 0 },
    matchResult:   { winner: "white", winType: "normal", score: { white: 1, black: 0 } },
    rematch:       { white: false, black: false },
    rematchRoomId: null,
    isAi:          false,
    gameState:     null,
    ...over,
  };
}
// Both players asked, so the server made the rematch room.
const rematchMade = (over = {}) => finishedRoom({
  rematch: { white: true, black: true }, rematchRoomId: NEW_ROOM, ...over,
});

function signedIn() {
  mocks.auth = { user: { id: ME }, loading: false, token: "user-jwt", authFetch: vi.fn() };
}
// A guest seated as white in the old room, with the token stored for it.
function asGuest() {
  mocks.auth = { user: null, loading: false, token: null, authFetch: vi.fn() };
  sessionStorage.setItem(`guest_token_${OLD_ROOM}`, "old-guest-token");
  sessionStorage.setItem(`guest_id_${OLD_ROOM}`, GUEST);
}
const guestRoom = (over = {}) => ({ players: { white: GUEST, black: OPPONENT }, ...over });

// Renders the result page connected to OLD_ROOM, showing `room`.
function openPage(room) {
  render(
    <MemoryRouter>
      <I18nProvider>
        <Game />
      </I18nProvider>
    </MemoryRouter>
  );
  expect(FakeWebSocket.all).toHaveLength(1);
  expect(socket().url).toContain(`room=${OLD_ROOM}`);
  socket().open();
  socket().receive({ type: "ROOM_STATE", room });
}

function expectSentOnceTo(roomId) {
  expect(mocks.navigate).toHaveBeenCalledTimes(1);
  expect(mocks.navigate).toHaveBeenCalledWith(`/game/${roomId}`, { replace: true });
}

const startingButton = () => screen.queryByRole("button", { name: en.result.rematchCreating });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}"))));
  vi.spyOn(console, "info").mockImplementation(() => {});
  FakeWebSocket.all = [];
  mocks.navigate = vi.fn();
  localStorage.setItem(STORAGE_KEY, "en");
  signedIn();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});

describe("REMATCH_READY", () => {
  it("sends a signed-in player once to the new room", () => {
    openPage(finishedRoom({ rematch: { white: true, black: false } }));
    socket().receive({ type: "REMATCH_READY", roomId: NEW_ROOM });
    expectSentOnceTo(NEW_ROOM);
    expect(rematchRequests()).toHaveLength(0);
    expect(startingButton()).not.toBeNull();
  });

  it("stores a guest's fresh token and id under the new room", () => {
    asGuest();
    openPage(finishedRoom(guestRoom({ rematch: { white: true, black: false } })));
    socket().receive({ type: "REMATCH_READY", roomId: NEW_ROOM, guestToken: "fresh-guest-token" });
    expectSentOnceTo(NEW_ROOM);
    expect(sessionStorage.getItem(`guest_token_${NEW_ROOM}`)).toBe("fresh-guest-token");
    expect(sessionStorage.getItem(`guest_id_${NEW_ROOM}`)).toBe(GUEST);
  });

  it("ignores a room id that is not a room id", () => {
    openPage(finishedRoom());
    socket().receive({ type: "REMATCH_READY", roomId: "../evil" });
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("is not followed by a second navigation when ROOM_STATE names the same room", () => {
    openPage(finishedRoom({ rematch: { white: true, black: false } }));
    socket().receive({ type: "REMATCH_READY", roomId: NEW_ROOM });
    // The old page may still be up when the broadcast that names the new room arrives.
    socket().receive({ type: "ROOM_STATE", room: rematchMade() });
    socket().receive({ type: "ROOM_STATE", room: rematchMade() });
    expectSentOnceTo(NEW_ROOM);
    expect(rematchRequests()).toHaveLength(0);
  });

  it("is not followed by a second navigation against the AI either", () => {
    openPage(finishedRoom({ isAi: true }));
    fireEvent.click(screen.getByRole("button", { name: en.result.playAgain }));
    expect(rematchRequests()).toHaveLength(1);
    socket().receive({ type: "REMATCH_READY", roomId: NEW_ROOM });
    socket().receive({ type: "ROOM_STATE", room: finishedRoom({ isAi: true, rematchRoomId: NEW_ROOM }) });
    expectSentOnceTo(NEW_ROOM);
    expect(rematchRequests()).toHaveLength(1);
  });
});

describe("ROOM_STATE naming a rematch room", () => {
  it("after a reconnect, asks with one REMATCH instead of navigating with the old guest token", () => {
    asGuest();
    openPage(finishedRoom(guestRoom({ rematch: { white: true, black: false } })));
    // The socket drops; the room is made meanwhile and REMATCH_READY is missed.
    socket().drop();
    reconnect();
    socket().receive({ type: "ROOM_STATE", room: rematchMade(guestRoom()) });

    expect(socket().sent).toEqual([{ type: "REMATCH" }]);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(`guest_token_${NEW_ROOM}`)).toBeNull();
    expect(startingButton()).not.toBeNull();

    // A repeated state asks no second time.
    socket().receive({ type: "ROOM_STATE", room: rematchMade(guestRoom()) });
    expect(rematchRequests()).toHaveLength(1);

    socket().receive({ type: "REMATCH_READY", roomId: NEW_ROOM, guestToken: "fresh-guest-token" });
    expectSentOnceTo(NEW_ROOM);
    expect(sessionStorage.getItem(`guest_token_${NEW_ROOM}`)).toBe("fresh-guest-token");
  });

  it("asks once against the AI too, where one click is asking", () => {
    openPage(finishedRoom({ isAi: true }));
    socket().receive({ type: "ROOM_STATE", room: finishedRoom({ isAi: true, rematchRoomId: NEW_ROOM }) });
    socket().receive({ type: "ROOM_STATE", room: finishedRoom({ isAi: true, rematchRoomId: NEW_ROOM }) });
    expect(rematchRequests()).toHaveLength(1);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("does not forward a player who did not ask for the rematch", () => {
    openPage(finishedRoom());
    socket().receive({ type: "ROOM_STATE", room: rematchMade({ rematch: { white: false, black: true } }) });
    expect(rematchRequests()).toHaveLength(0);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("does not forward from a result page opened after the rematch was made", () => {
    openPage(rematchMade());
    socket().receive({ type: "ROOM_STATE", room: rematchMade() });
    expect(rematchRequests()).toHaveLength(0);
    expect(mocks.navigate).not.toHaveBeenCalled();

    // "Go to the new game" asks the server rather than going straight there.
    fireEvent.click(screen.getByRole("button", { name: en.result.rematchGoTo }));
    expect(rematchRequests()).toHaveLength(1);
    expect(mocks.navigate).not.toHaveBeenCalled();
    socket().receive({ type: "REMATCH_READY", roomId: NEW_ROOM });
    expectSentOnceTo(NEW_ROOM);
  });

  it("never forwards a spectator", () => {
    openPage(finishedRoom({ players: { white: "someone", black: "someone-else" } }));
    socket().receive({
      type: "ROOM_STATE",
      room: rematchMade({ players: { white: "someone", black: "someone-else" } }),
    });
    socket().receive({
      type: "ROOM_STATE",
      room: finishedRoom({ isAi: true, players: { white: "someone", black: "ai" }, rematchRoomId: NEW_ROOM }),
    });
    expect(rematchRequests()).toHaveLength(0);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: en.result.rematchGoTo })).toBeNull();
  });
});

describe("waiting for the answer to REMATCH (\"Starting a new game\")", () => {
  // The page has asked for a rematch room it learned of from ROOM_STATE.
  function waiting() {
    asGuest();
    openPage(finishedRoom(guestRoom({ rematch: { white: true, black: false } })));
    socket().receive({ type: "ROOM_STATE", room: rematchMade(guestRoom()) });
    expect(rematchRequests()).toHaveLength(1);
    expect(startingButton()).not.toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();
  }

  it("survives the socket closing: after the reconnect it asks again, once", () => {
    waiting();
    socket().drop();
    // Still waiting, with nothing stored for the new room.
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(startingButton()).not.toBeNull();
    expect(sessionStorage.getItem(`guest_token_${NEW_ROOM}`)).toBeNull();

    // Nothing is sent before the new connection's first state: the server
    // would not read it yet.
    reconnect();
    expect(socket().sent).toEqual([]);
    socket().receive({ type: "ROOM_STATE", room: rematchMade(guestRoom()) });
    expect(socket().sent).toEqual([{ type: "REMATCH" }]);
    expect(startingButton()).not.toBeNull();

    // A repeated state asks no second time on this connection.
    socket().receive({ type: "ROOM_STATE", room: rematchMade(guestRoom()) });
    expect(rematchRequests()).toHaveLength(2);
    expect(mocks.navigate).not.toHaveBeenCalled();

    socket().receive({ type: "REMATCH_READY", roomId: NEW_ROOM, guestToken: "fresh-guest-token" });
    expectSentOnceTo(NEW_ROOM);
    expect(sessionStorage.getItem(`guest_token_${NEW_ROOM}`)).toBe("fresh-guest-token");
    expect(sessionStorage.getItem(`guest_id_${NEW_ROOM}`)).toBe(GUEST);
  });

  it("asks once per connection, however often the socket closes", () => {
    waiting();
    for (let i = 0; i < 2; i++) {
      socket().drop();
      reconnect();
      socket().receive({ type: "ROOM_STATE", room: rematchMade(guestRoom()) });
      socket().receive({ type: "ROOM_STATE", room: rematchMade(guestRoom()) });
      expect(socket().sent).toEqual([{ type: "REMATCH" }]);
    }
    expect(rematchRequests()).toHaveLength(3);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(startingButton()).not.toBeNull();
  });

  it("after a reconnect, asks nothing if the rematch room has expired meanwhile", () => {
    waiting();
    socket().drop();
    reconnect();
    // The server forgot the expired room when the page reconnected.
    socket().receive({
      type: "ROOM_STATE",
      room: finishedRoom(guestRoom({ rematch: { white: true, black: false } })),
    });
    expect(socket().sent).toEqual([]);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(startingButton()).toBeNull();
    expect(screen.getByRole("button", { name: en.result.rematchCancel })).not.toBeNull();
  });

  it("goes on with the token it has when reconnecting fails", () => {
    waiting();
    // The server rejects the connection for good (room not found):
    // useSocket gives up.
    socket().drop(4003);
    expectSentOnceTo(NEW_ROOM);
    expect(sessionStorage.getItem(`guest_token_${NEW_ROOM}`)).toBe("old-guest-token");
    expect(sessionStorage.getItem(`guest_id_${NEW_ROOM}`)).toBe(GUEST);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(FakeWebSocket.all).toHaveLength(1);
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
  });

  it("goes on when the server sends an error after the reconnect's ask", () => {
    waiting();
    socket().drop();
    reconnect();
    socket().receive({ type: "ROOM_STATE", room: rematchMade(guestRoom()) });
    expect(rematchRequests()).toHaveLength(2);
    socket().receive({ type: "ERROR", message: "Game record not found" });
    expectSentOnceTo(NEW_ROOM);
    expect(rematchRequests()).toHaveLength(2);
    expect(sessionStorage.getItem(`guest_token_${NEW_ROOM}`)).toBe("old-guest-token");
  });

  it("ends when the server sends an error", () => {
    waiting();
    socket().receive({ type: "ERROR", message: "Game record not found" });
    expectSentOnceTo(NEW_ROOM);
    // The error moves requestEpoch on, which re-runs the forwarding effect:
    // it must not ask a second time.
    expect(rematchRequests()).toHaveLength(1);
    expect(sessionStorage.getItem(`guest_token_${NEW_ROOM}`)).toBe("old-guest-token");
  });

  it("never overwrites a fresh token already stored for the new room", () => {
    waiting();
    sessionStorage.setItem(`guest_token_${NEW_ROOM}`, "fresh-guest-token");
    socket().drop(4003);
    expectSentOnceTo(NEW_ROOM);
    expect(sessionStorage.getItem(`guest_token_${NEW_ROOM}`)).toBe("fresh-guest-token");
  });

  it("ends without navigating when the room no longer names that rematch", () => {
    waiting();
    // The rematch room had expired: the server forgot it and records this
    // player's offer again.
    socket().receive({
      type: "ROOM_STATE",
      room: finishedRoom(guestRoom({ rematch: { white: true, black: false } })),
    });
    expect(startingButton()).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: en.result.rematchCancel })).not.toBeNull();
  });

  it("goes straight to the room when the socket is already down", () => {
    openPage(rematchMade());
    socket().drop();
    fireEvent.click(screen.getByRole("button", { name: en.result.rematchGoTo }));
    expect(rematchRequests()).toHaveLength(0);
    expectSentOnceTo(NEW_ROOM);
  });
});

describe("taking back a rematch offer", () => {
  const cancelButton = () => screen.getByRole("button", { name: en.result.rematchCancel });
  const cancels      = () => allSent().filter(m => m.type === "REMATCH_CANCEL");
  // This player has offered a rematch and is waiting for the other.
  function offered() {
    openPage(finishedRoom({ rematch: { white: true, black: false } }));
    expect(cancelButton().disabled).toBe(false);
  }

  it("sends one REMATCH_CANCEL for a double click", () => {
    offered();
    fireEvent.click(cancelButton());
    fireEvent.click(cancelButton());
    expect(cancels()).toHaveLength(1);
    expect(cancelButton().disabled).toBe(true);
  });

  it("is enabled again after a few seconds if no state arrives", () => {
    offered();
    fireEvent.click(cancelButton());
    act(() => { vi.advanceTimersByTime(3900); });
    expect(cancelButton().disabled).toBe(true);
    act(() => { vi.advanceTimersByTime(100); });
    expect(cancelButton().disabled).toBe(false);
    fireEvent.click(cancelButton());
    expect(cancels()).toHaveLength(2);
  });

  it("is enabled again by the next state, even one that still shows the offer", () => {
    offered();
    fireEvent.click(cancelButton());
    expect(cancelButton().disabled).toBe(true);
    // E.g. a spectator arrived: the server ignored the take-back.
    socket().receive({ type: "ROOM_STATE", room: finishedRoom({ rematch: { white: true, black: false } }), spectatorCount: 1 });
    expect(cancelButton().disabled).toBe(false);
    // The timer of the earlier click does not disable it again or misfire.
    fireEvent.click(cancelButton());
    expect(cancels()).toHaveLength(2);
    expect(cancelButton().disabled).toBe(true);
    act(() => { vi.advanceTimersByTime(4000); });
    expect(cancelButton().disabled).toBe(false);
  });

  it("leaves \"Play again\" once the state shows the offer taken back", () => {
    offered();
    fireEvent.click(cancelButton());
    socket().receive({ type: "ROOM_STATE", room: finishedRoom() });
    const playAgain = screen.getByRole("button", { name: en.result.playAgain });
    expect(playAgain.disabled).toBe(false);
  });
});
