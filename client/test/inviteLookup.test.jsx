// The game page's invite screen (Game.jsx, signed out with no guest token):
// it looks the room up before showing the name form, and gives a lookup that
// hangs up after ROOM_LOOKUP_TIMEOUT_MS, as it does after any failed lookup.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { I18nProvider } from "../src/i18n/I18nContext.jsx";
import { STORAGE_KEY } from "../src/i18n/core.js";
import en from "../src/i18n/en.js";
import Game from "../src/pages/Game.jsx";
import { ROOM_LOOKUP_TIMEOUT_MS } from "../src/roomLookup.js";
import { FakeWebSocket } from "./fakeWebSocket.js";

const { ROOM } = vi.hoisted(() => ({ ROOM: "INVITE01" }));

vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
  useParams:   () => ({ roomId: ROOM }),
}));
vi.mock("../src/AuthContext.jsx", () => ({
  useAuth: () => ({ user: null, loading: false, token: null, authFetch: vi.fn() }),
}));
vi.mock("../src/remoteLog.js", async (importOriginal) => ({
  ...(await importOriginal()),
  clientLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/components/Board.jsx",         () => ({ default: () => null }));
vi.mock("../src/components/RulesDrawer.jsx",   () => ({ default: () => null }));
vi.mock("../src/components/ReportProblem.jsx", () => ({ default: () => null }));
vi.mock("../src/components/TutorialCoach.jsx", () => ({ default: () => null }));

// A lookup that never answers, but fails (as fetch does) once aborted.
function hangingFetch() {
  return vi.fn((url, { signal } = {}) => new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
  }));
}

function openInvite() {
  render(
    <MemoryRouter>
      <I18nProvider>
        <Game />
      </I18nProvider>
    </MemoryRouter>
  );
}

const nameForm    = () => screen.queryByRole("textbox", { name: en.home.guestNameLabel });
const placeholder = () => screen.queryByText("…");

// Moves the fake clock on and lets the lookup's promise settle.
async function wait(ms) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.spyOn(console, "info").mockImplementation(() => {});
  FakeWebSocket.all = [];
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

describe("invite screen room lookup", () => {
  it("gives a hanging lookup up after the timeout and shows the name form", async () => {
    const fetch = hangingFetch();
    vi.stubGlobal("fetch", fetch);
    openInvite();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(`/api/games/${ROOM}`);
    const { signal } = fetch.mock.calls[0][1];

    await wait(ROOM_LOOKUP_TIMEOUT_MS - 1);
    expect(signal.aborted).toBe(false);
    expect(placeholder()).not.toBeNull();
    expect(nameForm()).toBeNull();

    await wait(1);
    expect(signal.aborted).toBe(true);
    expect(placeholder()).toBeNull();
    expect(nameForm()).not.toBeNull();
    expect(screen.queryByText(en.home.roomNotFound)).toBeNull();
    // Signed out with no guest token: no socket until a name is chosen.
    expect(FakeWebSocket.all).toHaveLength(0);
  });

  it("still reports a missing room that answers in time, and aborts nothing later", async () => {
    const fetch = vi.fn(() => Promise.resolve(
      new Response(JSON.stringify({ error: "Room not found or expired" }), { status: 404 })
    ));
    vi.stubGlobal("fetch", fetch);
    openInvite();
    await wait(0);
    expect(screen.queryByText(en.home.roomNotFound)).not.toBeNull();
    expect(nameForm()).toBeNull();

    await wait(ROOM_LOOKUP_TIMEOUT_MS);
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(false);
    expect(screen.queryByText(en.home.roomNotFound)).not.toBeNull();
  });

  it("shows the name form at once when the room is there", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(
      new Response(JSON.stringify({ roomId: ROOM, status: "waiting" }), { status: 200 })
    )));
    openInvite();
    await wait(0);
    expect(nameForm()).not.toBeNull();
  });
});
