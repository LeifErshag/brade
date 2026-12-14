// The start page's "Join with code" (Home.jsx) for a signed-in player whose
// code names a game already under way, or already over, that they are not
// playing in: the lookup refuses it (403) without saying which, and the page
// offers to watch it instead.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { I18nProvider } from "../src/i18n/I18nContext.jsx";
import { STORAGE_KEY } from "../src/i18n/core.js";
import en from "../src/i18n/en.js";
import Home from "../src/pages/Home.jsx";

const CODE = "PLAYING1";

const mocks = vi.hoisted(() => ({ navigate: null, auth: null }));

vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => mocks.navigate,
}));
vi.mock("../src/AuthContext.jsx", () => ({ useAuth: () => mocks.auth }));

// The lookup of CODE answers with `status`; the active-games list is empty.
function signedIn(status) {
  const authFetch = vi.fn((path) => Promise.resolve(
    path === "/api/games/active"
      ? new Response("[]", { status: 200 })
      : new Response(JSON.stringify(status === 403 ? { error: "Forbidden" } : { roomId: CODE, status: "waiting" }), { status })
  ));
  mocks.auth = { user: { id: "user-me", display_name: "Me" }, loading: false, logout: vi.fn(), authFetch };
  return authFetch;
}

async function joinWithCode(code) {
  render(
    <MemoryRouter>
      <I18nProvider>
        <Home />
      </I18nProvider>
    </MemoryRouter>
  );
  fireEvent.change(screen.getByPlaceholderText(en.home.roomCodePlaceholder), { target: { value: code } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.common.join }));
  });
}

const watchButton = () => screen.queryByRole("button", { name: en.home.watchButton });

beforeEach(() => {
  mocks.navigate = vi.fn();
  localStorage.setItem(STORAGE_KEY, "en");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("joining a game in progress by code", () => {
  it("offers to watch it, and Watch opens the game page", async () => {
    const authFetch = signedIn(403);
    await joinWithCode(CODE);
    expect(authFetch).toHaveBeenCalledWith(`/api/games/${CODE}`);
    expect(screen.getByRole("status").textContent).toContain(en.home.watchOffer);
    expect(mocks.navigate).not.toHaveBeenCalled();

    fireEvent.click(watchButton());
    expect(mocks.navigate).toHaveBeenCalledWith(`/game/${CODE}`);
  });

  it("drops the offer when the code is changed", async () => {
    signedIn(403);
    await joinWithCode(CODE);
    expect(watchButton()).not.toBeNull();
    fireEvent.change(screen.getByPlaceholderText(en.home.roomCodePlaceholder), { target: { value: "OTHER123" } });
    expect(watchButton()).toBeNull();
  });

  it("goes straight to a room that can be joined", async () => {
    signedIn(200);
    await joinWithCode(CODE);
    expect(watchButton()).toBeNull();
    expect(mocks.navigate).toHaveBeenCalledWith(`/game/${CODE}`);
  });
});
