// ── authIfPresent vs optionalAuth ─────────────────────────────────────────────
// Both let a request without an Authorization header through anonymously; they
// differ on a header with a bad token: authIfPresent rejects it, optionalAuth
// treats the request as anonymous.

import { jest } from "@jest/globals";

process.env.JWT_ACCESS_SECRET = "test-access-secret";

const { authIfPresent, optionalAuth } = await import("./auth.js");
const { signAccessToken, signGuestToken } = await import("../auth/tokens.js");

const USER  = "11111111-1111-1111-1111-111111111111";
const GUEST = "44444444-4444-4444-4444-444444444444";

function run(mw, authorization) {
  const req = { headers: authorization ? { authorization } : {} };
  const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
  const next = jest.fn();
  mw(req, res, next);
  return { req, res, next };
}

describe("authIfPresent", () => {
  test("no header: passes on anonymously", () => {
    const { req, res, next } = run(authIfPresent);
    expect(next).toHaveBeenCalled();
    expect(req.userId).toBeUndefined();
    expect(res.status).not.toHaveBeenCalled();
  });

  test("valid user token: sets req.userId", () => {
    const { req, next } = run(authIfPresent, `Bearer ${signAccessToken(USER)}`);
    expect(next).toHaveBeenCalled();
    expect(req.userId).toBe(USER);
    expect(req.isGuest).toBeUndefined();
  });

  test("valid guest token: sets req.userId and req.isGuest", () => {
    const { req, next } = run(authIfPresent, `Bearer ${signGuestToken(GUEST, "Kalle")}`);
    expect(next).toHaveBeenCalled();
    expect(req.userId).toBe(GUEST);
    expect(req.isGuest).toBe(true);
  });

  test.each(["Bearer nope", "Basic abc"])("bad header %p: rejected with 401", (header) => {
    const { req, res, next } = run(authIfPresent, header);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(req.userId).toBeUndefined();
  });
});

describe("optionalAuth", () => {
  test("bad token: treated as anonymous, not rejected", () => {
    const { req, res, next } = run(optionalAuth, "Bearer nope");
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(req.userId).toBeUndefined();
  });
});
