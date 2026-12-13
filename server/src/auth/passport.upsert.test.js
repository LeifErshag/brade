// ── OAuth login upsert (issue #238) ──────────────────────────────────────────
// Postgres is replaced with a fake. On a repeat login the upsert must refresh
// the avatar but keep display_name, so a name the user picked on their profile
// is not overwritten by the provider's name.

import { jest } from "@jest/globals";

const query = jest.fn(async () => ({
  rows: [{ id: "11111111-1111-1111-1111-111111111111", display_name: "Chosen", elo: 1200 }],
}));

jest.unstable_mockModule("../db/postgres.js", () => ({
  query,
  connectPostgres: async () => {},
}));

for (const p of ["GOOGLE", "GITHUB", "MICROSOFT", "DISCORD"]) {
  process.env[`${p}_CLIENT_ID`]     ??= "test-id";
  process.env[`${p}_CLIENT_SECRET`] ??= "test-secret";
  process.env[`${p}_CALLBACK_URL`]  ??= "http://localhost/cb";
}

const { default: passport } = await import("./passport.js");

function runVerify(provider, profile) {
  const strategy = passport._strategy(provider);
  return new Promise((resolve, reject) => {
    strategy._verify("access", "refresh", profile, (err, user) =>
      err ? reject(err) : resolve(user));
  });
}

describe("OAuth login upsert", () => {
  beforeEach(() => query.mockClear());

  // The last column is the full parameter list: provider, oauth_id, the
  // provider's name (only used for a first login) and the avatar URL.
  test.each([
    ["google",    { id: "g1", displayName: "Provider Name", photos: [{ value: "https://a/x.png" }] },
      ["google", "g1", "Provider Name", "https://a/x.png"]],
    ["github",    { id: "h1", username: "provider-name", photos: [{ value: "https://a/y.png" }] },
      ["github", "h1", "provider-name", "https://a/y.png"]],
    ["microsoft", { id: "m1", displayName: "Provider Name" },
      ["microsoft", "m1", "Provider Name", null]],
    ["discord",   { id: "d1", username: "provider", avatar: "abc" },
      ["discord", "d1", "provider", "https://cdn.discordapp.com/avatars/d1/abc.png"]],
  ])("%s: updates avatar_url only and returns the stored name", async (provider, profile, expectedParams) => {
    const user = await runVerify(provider, profile);

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    const updateClause = sql.slice(sql.indexOf("DO UPDATE SET"), sql.indexOf("RETURNING"));
    expect(updateClause).toMatch(/avatar_url\s*=\s*EXCLUDED\.avatar_url/);
    expect(updateClause).not.toMatch(/display_name/);
    // $3 (display_name) and $4 (avatar_url) are the provider's values: the
    // INSERT uses both, the UPDATE only $4 (via EXCLUDED.avatar_url).
    expect(sql).toMatch(/VALUES \(\$1, \$2, \$3, \$4\)/);
    expect(params).toEqual(expectedParams);
    expect(user.display_name).toBe("Chosen");
  });
});
