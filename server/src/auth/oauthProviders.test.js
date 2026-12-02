// ── Microsoft and Discord OAuth through the strategies in passport.js ─────────
// Uses the real strategies and verify handler that passport.js registers. The
// provider round-trips (code exchange and profile fetch) are stubbed on each
// strategy's OAuth2 client, so the strategy's own userProfile still parses a
// provider-shaped response, and the database is mocked to capture the upsert.

import { jest } from "@jest/globals";
import { URLSearchParams } from "url";
import express from "express";
import cookieParser from "cookie-parser";

const query = jest.fn(async () => ({ rows: [{ id: "user-1", display_name: "Bo", elo: 1200 }] }));
jest.unstable_mockModule("../db/postgres.js", () => ({ query }));

for (const name of ["GOOGLE", "GITHUB", "MICROSOFT", "DISCORD"]) {
  process.env[`${name}_CLIENT_ID`] = "id";
  process.env[`${name}_CLIENT_SECRET`] = "secret";
  process.env[`${name}_CALLBACK_URL`] = `http://localhost/auth/${name.toLowerCase()}/callback`;
}

const { default: passport } = await import("./passport.js");
const { oauthCallback, STATE_COOKIE } = await import("./stateStore.js");

// What each provider's profile endpoint returns for the test user.
const PROVIDERS = {
  microsoft: {
    scope:        "User.Read",
    authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    profileUrl:   "https://graph.microsoft.com/v1.0/me/",
    body:         { id: "ms-1", displayName: "Bo Ek", givenName: "Bo", surname: "Ek" },
    expected:     ["microsoft", "ms-1", "Bo Ek", null],
  },
  discord: {
    scope:        "identify",
    authorizeUrl: "https://discord.com/api/oauth2/authorize",
    profileUrl:   "https://discord.com/api/users/@me",
    body:         { id: "123", username: "bo_ek", global_name: "Bo", avatar: "abc" },
    expected:     ["discord", "123", "Bo", "https://cdn.discordapp.com/avatars/123/abc.png"],
  },
};

// Replaces every network call the strategy's OAuth2 client could make.
function stubProvider(name, { profileUrl, body }) {
  const oauth2 = passport._strategy(name)._oauth2;
  oauth2.getOAuthAccessToken = (code, _params, cb) =>
    (code === "good-code" ? cb(null, "access", "refresh", {}) : cb(new Error("bad code")));
  oauth2.get = (url, accessToken, cb) =>
    (url === profileUrl && accessToken === "access"
      ? cb(null, JSON.stringify(body))
      : cb(new Error(`unexpected GET ${url}`)));
  oauth2._request = () => { throw new Error("network call in test"); };
}

let server, base;

beforeAll(async () => {
  const app = express();
  app.use(cookieParser("test-secret"));
  for (const [name, { scope }] of Object.entries(PROVIDERS)) {
    stubProvider(name, PROVIDERS[name]);
    app.get(`/auth/${name}`, passport.authenticate(name, { scope: [scope], session: false }));
    app.get(`/auth/${name}/callback`,
      oauthCallback(passport, name, "/failed"),
      (req, res) => res.json(req.user));
  }
  app.use((_err, _req, res, _next) => res.status(500).send("error"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => query.mockClear());

async function startLogin(name) {
  const res = await fetch(`${base}/auth/${name}`, { redirect: "manual" });
  const state = new URL(res.headers.get("location")).searchParams.get("state");
  const cookie = res.headers.getSetCookie().find(c => c.startsWith(`${STATE_COOKIE}=`)).split(";")[0];
  return { state, cookie };
}

function callback(name, params, cookie) {
  const qs = new URLSearchParams(params).toString();
  return fetch(`${base}/auth/${name}/callback?${qs}`, {
    redirect: "manual", headers: cookie ? { cookie } : {},
  });
}

const names = Object.keys(PROVIDERS);

test.each(names)("/auth/%s redirects to the provider with a state bound to a cookie", async (name) => {
  const { authorizeUrl, scope } = PROVIDERS[name];
  const res = await fetch(`${base}/auth/${name}`, { redirect: "manual" });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location"));
  expect(`${location.origin}${location.pathname}`).toBe(authorizeUrl);
  expect(location.searchParams.get("scope")).toBe(scope);
  expect(location.searchParams.get("state")).toBeTruthy();
  expect(res.headers.getSetCookie().some(c => c.startsWith(`${STATE_COOKIE}=`))).toBe(true);
});

test.each(names)("a successful %s callback upserts the user under that provider", async (name) => {
  const { state, cookie } = await startLogin(name);
  const res = await callback(name, { code: "good-code", state }, cookie);

  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ id: "user-1", display_name: "Bo", elo: 1200 });
  expect(query).toHaveBeenCalledTimes(1);
  const [sql, params] = query.mock.calls[0];
  expect(sql).toMatch(/INSERT INTO users \(oauth_provider, oauth_id, display_name, avatar_url\)/);
  expect(sql).toMatch(/ON CONFLICT \(oauth_provider, oauth_id\)/);
  expect(params).toEqual(PROVIDERS[name].expected);
});

test.each(names)("a failed %s code exchange reaches the error handler without an upsert", async (name) => {
  const { state, cookie } = await startLogin(name);
  const res = await callback(name, { code: "bad-code", state }, cookie);
  expect(res.status).toBe(500);
  expect(query).not.toHaveBeenCalled();
});

test.each(names)("a %s callback with a forged state redirects to failure without an upsert", async (name) => {
  const { cookie } = await startLogin(name);
  const res = await callback(name, { code: "good-code", state: "forged" }, cookie);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("/failed");
  expect(query).not.toHaveBeenCalled();
});
