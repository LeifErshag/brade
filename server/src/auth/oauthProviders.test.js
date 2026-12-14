// ── OAuth through the real /auth routes and the strategies in passport.js ────
// Mounts routes/auth.js itself, so the scopes, callbacks and failure redirect
// under test are the ones the server uses, not copies of them. The provider
// round-trips (code exchange and profile fetch) are stubbed at the lowest
// level of each strategy's OAuth2 client (_request), so the strategy still
// builds its real token and profile requests and parses a provider-shaped
// response. Postgres and Redis are fakes; the rate limiter is a pass-through
// so the number of logins started here does not matter.

import { jest } from "@jest/globals";
import { URLSearchParams } from "url";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";

const query = jest.fn(async () => ({ rows: [{ id: "user-1", display_name: "Bo", elo: 1200 }] }));
jest.unstable_mockModule("../db/postgres.js", () => ({ query }));

const redisSet = jest.fn(async () => "OK");
jest.unstable_mockModule("../db/redis.js", () => ({
  getRedis: () => ({ set: redisSet }),
  keys: { refreshToken: (id) => `refresh:${id}` },
  TTL:  { refresh: 604800 },
}));

jest.unstable_mockModule("../middleware/ratelimit.js", () => ({
  rateLimitAuth: (_req, _res, next) => next(),
}));

for (const name of ["GOOGLE", "GITHUB", "MICROSOFT", "DISCORD"]) {
  process.env[`${name}_CLIENT_ID`] = "id";
  process.env[`${name}_CLIENT_SECRET`] = "secret";
  process.env[`${name}_CALLBACK_URL`] = `http://localhost/auth/${name.toLowerCase()}/callback`;
}
process.env.JWT_ACCESS_SECRET  = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
const CLIENT = "http://client.test";
process.env.CLIENT_ORIGIN = CLIENT;

const { default: passport } = await import("./passport.js");
const { STATE_COOKIE } = await import("./stateStore.js");
const { default: authRoutes } = await import("../routes/auth.js");

// Where /auth/<provider> sends the browser and with which scope. Discord asks
// for `identify` only (see passport.js).
const AUTHORIZE = {
  google:    { url: "https://accounts.google.com/o/oauth2/v2/auth",                     scope: "profile" },
  github:    { url: "https://github.com/login/oauth/authorize",                         scope: "read:user" },
  microsoft: { url: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",   scope: "User.Read" },
  discord:   { url: "https://discord.com/api/oauth2/authorize",                         scope: "identify" },
};

// Every provider's callback is run end to end: its token endpoint, what its
// profile endpoint returns for the test user, and the upsert parameters that
// profile must produce. Microsoft is configured with tenant "common" (personal
// and work/school accounts), so both its authorize and its token endpoint must
// be under /common/. Google's userinfo is OpenID-shaped (`sub`, `picture`);
// GitHub's id is a number that must be stored as a string, and a GitHub
// account with no name set falls back to its login. With the `read:user`
// scope GitHub's strategy must not fetch the user's emails.
const CALLBACK = {
  google: {
    tokenUrl:   "https://www.googleapis.com/oauth2/v4/token",
    profileUrl: "https://www.googleapis.com/oauth2/v3/userinfo",
    body:       { sub: "g-1", name: "Bo Ek", given_name: "Bo", family_name: "Ek",
                  picture: "https://lh3.googleusercontent.com/a/bo" },
    expected:   ["google", "g-1", "Bo Ek", "https://lh3.googleusercontent.com/a/bo"],
  },
  github: {
    tokenUrl:   "https://github.com/login/oauth/access_token",
    profileUrl: "https://api.github.com/user",
    body:       { id: 42, login: "bo-ek", name: null,
                  avatar_url: "https://avatars.githubusercontent.com/u/42?v=4" },
    expected:   ["github", "42", "bo-ek", "https://avatars.githubusercontent.com/u/42?v=4"],
  },
  microsoft: {
    tokenUrl:   "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    profileUrl: "https://graph.microsoft.com/v1.0/me/",
    body:       { id: "ms-1", displayName: "Bo Ek", givenName: "Bo", surname: "Ek" },
    expected:   ["microsoft", "ms-1", "Bo Ek", null],
  },
  discord: {
    tokenUrl:   "https://discord.com/api/oauth2/token",
    profileUrl: "https://discord.com/api/users/@me",
    body:       { id: "123", username: "bo_ek", global_name: "Bo", avatar: "abc" },
    expected:   ["discord", "123", "Bo", "https://cdn.discordapp.com/avatars/123/abc.png"],
  },
};

// Every request a strategy's OAuth2 client made, as { name, method, url }.
const requests = [];

// Replaces the one function every network call of the client goes through.
// The access token reaches the profile endpoint either as a Bearer header
// (GitHub, Microsoft, Discord) or, when the client sets no Authorization
// header, as the access_token query parameter _request appends (Google).
function stubProvider(name, { tokenUrl, profileUrl, body }) {
  passport._strategy(name)._oauth2._request = (method, url, headers, postBody, accessToken, cb) => {
    requests.push({ name, method, url });
    if (method === "POST" && url === tokenUrl) {
      return new URLSearchParams(postBody).get("code") === "good-code"
        ? cb(null, JSON.stringify({ access_token: "access", refresh_token: "refresh" }))
        : cb({ statusCode: 400, data: "bad code" });
    }
    const tokenSent = "Authorization" in headers
      ? headers.Authorization === "Bearer access"
      : accessToken === "access";
    if (method === "GET" && url === profileUrl && tokenSent) {
      return cb(null, JSON.stringify(body));
    }
    return cb(new Error(`unexpected ${method} ${url}`));
  };
}

for (const [name, provider] of Object.entries(CALLBACK)) stubProvider(name, provider);

let server, base;

beforeAll(async () => {
  const app = express();
  app.use(cookieParser("test-secret"));
  app.use("/auth", authRoutes);
  app.use((_err, _req, res, _next) => res.status(500).send("error"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  query.mockClear();
  redisSet.mockClear();
  requests.length = 0;
});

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

test.each(Object.keys(AUTHORIZE))("/auth/%s redirects to the provider with the route's scope and a state bound to a cookie", async (name) => {
  const { url, scope } = AUTHORIZE[name];
  const res = await fetch(`${base}/auth/${name}`, { redirect: "manual" });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location"));
  expect(`${location.origin}${location.pathname}`).toBe(url);
  expect(location.searchParams.get("scope")).toBe(scope);
  expect(location.searchParams.get("state")).toBeTruthy();
  expect(res.headers.getSetCookie().some(c => c.startsWith(`${STATE_COOKIE}=`))).toBe(true);
  expect(requests).toEqual([]);
});

const names = Object.keys(CALLBACK);

test("every provider with a login route has its callback tested", () => {
  expect([...names].sort()).toEqual(Object.keys(AUTHORIZE).sort());
});

test.each(names)("a successful %s callback upserts the user and signs them in", async (name) => {
  const { tokenUrl, profileUrl, expected } = CALLBACK[name];
  const { state, cookie } = await startLogin(name);
  const res = await callback(name, { code: "good-code", state }, cookie);

  // The code is exchanged at the provider's (for Microsoft: the tenant's)
  // token endpoint, then the profile is fetched with the access token.
  expect(requests).toEqual([
    { name, method: "POST", url: tokenUrl },
    { name, method: "GET",  url: profileUrl },
  ]);

  expect(query).toHaveBeenCalledTimes(1);
  const [sql, params] = query.mock.calls[0];
  expect(sql).toMatch(/INSERT INTO users \(oauth_provider, oauth_id, display_name, avatar_url\)/);
  expect(sql).toMatch(/ON CONFLICT \(oauth_provider, oauth_id\)/);
  expect(params).toEqual(expected);

  // issueTokens: refresh token stored and set as a cookie, access token in
  // the fragment of the redirect back to the client.
  expect(res.status).toBe(302);
  const location = res.headers.get("location");
  expect(location.startsWith(`${CLIENT}/auth/callback#token=`)).toBe(true);
  const accessToken = location.split("#token=")[1];
  expect(jwt.verify(accessToken, process.env.JWT_ACCESS_SECRET).sub).toBe("user-1");
  expect(redisSet).toHaveBeenCalledWith("refresh:user-1", expect.any(String), "EX", 604800);
  expect(res.headers.getSetCookie().some(c => c.startsWith("refresh_token="))).toBe(true);
});

test.each(names)("a failed %s code exchange reaches the error handler without an upsert", async (name) => {
  const { state, cookie } = await startLogin(name);
  const res = await callback(name, { code: "bad-code", state }, cookie);
  expect(res.status).toBe(500);
  expect(requests).toEqual([{ name, method: "POST", url: CALLBACK[name].tokenUrl }]);
  expect(query).not.toHaveBeenCalled();
  expect(redisSet).not.toHaveBeenCalled();
});

test.each(names)("a %s callback with a forged state redirects to the client's error page without an upsert", async (name) => {
  const { cookie } = await startLogin(name);
  const res = await callback(name, { code: "good-code", state: "forged" }, cookie);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe(`${CLIENT}/?error=auth`);
  expect(requests).toEqual([]);
  expect(query).not.toHaveBeenCalled();
});
