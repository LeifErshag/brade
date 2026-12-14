// A WebSocket the tests drive by hand, for pages that use the real useSocket:
// stub it in with vi.stubGlobal("WebSocket", FakeWebSocket), reset
// FakeWebSocket.all before each test, then open(), receive(msg), drop().
// Needs fake timers for reconnect().
import { expect, vi } from "vitest";
import { act } from "@testing-library/react";

export class FakeWebSocket {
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
  // 1006: the connection was lost, and useSocket reconnects. The server's
  // 4001–4003 reject the connection for good, and useSocket gives up.
  drop(code = 1006) {
    act(() => {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code, reason: "", wasClean: false });
    });
  }
}

// The newest socket, and every message the page sent on any of them.
export const socket  = () => FakeWebSocket.all.at(-1);
export const allSent = () => FakeWebSocket.all.flatMap(ws => ws.sent);

// Wait out useSocket's reconnect backoff, then open the new socket.
export function reconnect() {
  const before = FakeWebSocket.all.length;
  act(() => { vi.advanceTimersByTime(2000); });
  expect(FakeWebSocket.all.length).toBe(before + 1);
  socket().open();
}
