// useSocket's reconnect backoff after the server closes the socket with 1008
// (policy violation: too many messages) or 1009 (message too big), issue
// #292. The socket had opened, which resets the normal backoff, so without
// more a client that does it again on every connect would reconnect about
// every second. Each such close in a row doubles a minimum wait instead; a
// close for another reason resets it. Moving to another room starts it
// afresh (issue #296).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { FakeWebSocket, socket } from "./fakeWebSocket.js";
import { useSocket } from "../src/hooks/useSocket.js";

vi.mock("../src/remoteLog.js", async (importOriginal) => ({
  ...(await importOriginal()),
  clientLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

beforeEach(() => {
  FakeWebSocket.all = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubGlobal("WebSocket", FakeWebSocket);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mount() {
  renderHook(() => useSocket({ roomId: "ABCD1234", token: "t", onMessage: () => {} }));
  expect(FakeWebSocket.all).toHaveLength(1);
}

// How long, in ms, until the next socket is made (checked in 100 ms steps).
function waitForNextSocket() {
  const before = FakeWebSocket.all.length;
  for (let ms = 100; ms <= 60_000; ms += 100) {
    act(() => { vi.advanceTimersByTime(100); });
    if (FakeWebSocket.all.length > before) return ms;
  }
  return Infinity;
}

describe("useSocket after a 1008 or 1009 close", () => {
  it("waits 2 s, then twice as long after each such close in a row, up to 30 s", () => {
    mount();
    const waits = [];
    for (let i = 0; i < 6; i++) {
      socket().open();
      socket().drop(i % 2 === 0 ? 1008 : 1009);
      waits.push(waitForNextSocket());
    }
    // Base wait (2 s, 4 s, …, capped at 30 s) plus up to 25 % jitter.
    const base = [2000, 4000, 8000, 16000, 30000, 30000];
    waits.forEach((wait, i) => {
      expect(wait).toBeGreaterThanOrEqual(base[i]);
      expect(wait).toBeLessThanOrEqual(base[i] * 1.25 + 100);
    });
  });

  it.each([1008, 1009])("keeps reconnecting after %i (not terminal), but not within 2 s", (code) => {
    mount();
    socket().open();
    socket().drop(code);
    const wait = waitForNextSocket();
    expect(wait).toBeGreaterThanOrEqual(2000);
    expect(wait).toBeLessThan(Infinity);
  });

  it("is forgotten after a close for another reason", () => {
    mount();
    socket().open();
    socket().drop(1008);
    waitForNextSocket();
    socket().open();
    socket().drop(1008);
    expect(waitForNextSocket()).toBeGreaterThanOrEqual(4000);

    // A lost connection reconnects quickly again.
    socket().open();
    socket().drop(1006);
    expect(waitForNextSocket()).toBeLessThan(2000);
  });
});

describe("useSocket on a room change", () => {
  it("starts the 1008/1009 wait afresh in the new room", () => {
    const { rerender } = renderHook(
      ({ roomId }) => useSocket({ roomId, token: "t", onMessage: () => {} }),
      { initialProps: { roomId: "ABCD1234" } },
    );
    // Two 1008 closes in a row in the first room; the page moves to another
    // room (e.g. a rematch) before the 4 s wait is over.
    socket().open();
    socket().drop(1008);
    waitForNextSocket();
    socket().open();
    socket().drop(1008);

    rerender({ roomId: "EFGH5678" });
    expect(FakeWebSocket.all).toHaveLength(3);
    expect(socket().url).toContain("room=EFGH5678");

    // The first 1008 in the new room waits 2 s, as the first one ever does,
    // not 8 s as a third in a row would.
    socket().open();
    socket().drop(1008);
    const wait = waitForNextSocket();
    expect(wait).toBeGreaterThanOrEqual(2000);
    expect(wait).toBeLessThanOrEqual(2000 * 1.25 + 100);
  });
});
