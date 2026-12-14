// useSocket's reconnect backoff after the server closes the socket with 1008
// (policy violation: too many messages, issue #292). The socket had opened,
// which resets the normal backoff, so without more a client that floods on
// every connect would reconnect about every second. Each 1008 in a row
// doubles a minimum wait instead; a close for another reason resets it.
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

describe("useSocket after a 1008 close", () => {
  it("waits 2 s, then twice as long after each 1008 in a row, up to 30 s", () => {
    mount();
    const waits = [];
    for (let i = 0; i < 6; i++) {
      socket().open();
      socket().drop(1008);
      waits.push(waitForNextSocket());
    }
    // Base wait (2 s, 4 s, …, capped at 30 s) plus up to 25 % jitter.
    const base = [2000, 4000, 8000, 16000, 30000, 30000];
    waits.forEach((wait, i) => {
      expect(wait).toBeGreaterThanOrEqual(base[i]);
      expect(wait).toBeLessThanOrEqual(base[i] * 1.25 + 100);
    });
  });

  it("keeps reconnecting (1008 is not terminal)", () => {
    mount();
    socket().open();
    socket().drop(1008);
    expect(waitForNextSocket()).toBeLessThan(Infinity);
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
