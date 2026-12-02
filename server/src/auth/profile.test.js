import { profileFields } from "./profile.js";

describe("profileFields", () => {
  test("uses passport's standard profile shape for Google, GitHub and Microsoft", () => {
    expect(profileFields("google", {
      id: "g1", displayName: "Anna", photos: [{ value: "https://example.com/a.png" }],
    })).toEqual({ oauthId: "g1", name: "Anna", avatar: "https://example.com/a.png" });
    expect(profileFields("github", { id: "7", username: "octo" }))
      .toEqual({ oauthId: "7", name: "octo", avatar: null });
    expect(profileFields("microsoft", { id: "m1", displayName: "Bo Ek", name: {} }))
      .toEqual({ oauthId: "m1", name: "Bo Ek", avatar: null });
  });

  test("maps Discord's raw user object, preferring the global name", () => {
    expect(profileFields("discord", {
      id: "123", username: "bo_ek", global_name: "Bo", avatar: "abc",
    })).toEqual({
      oauthId: "123", name: "Bo", avatar: "https://cdn.discordapp.com/avatars/123/abc.png",
    });
    expect(profileFields("discord", { id: "123", username: "bo_ek", global_name: null, avatar: null }))
      .toEqual({ oauthId: "123", name: "bo_ek", avatar: null });
  });

  test("falls back to a placeholder name", () => {
    expect(profileFields("discord", { id: "1" }).name).toBe("Player");
    expect(profileFields("microsoft", { id: "1" }).name).toBe("Player");
    expect(profileFields("google", { id: "1", displayName: "   " }).name).toBe("Player");
  });

  test("trims names and clamps them to the 50-character display_name column", () => {
    const long = "Lastname, Firstname (Department of Something / Company AB)";
    expect(profileFields("microsoft", { id: "1", displayName: `  ${long}  ` }).name)
      .toBe(long.slice(0, 50));
    // Truncation counts code points, so a trailing emoji is kept whole.
    const emoji = profileFields("discord", { id: "1", global_name: `${"å".repeat(49)}😀😀` }).name;
    expect(Array.from(emoji)).toHaveLength(50);
    expect(emoji.endsWith("😀")).toBe(true);
  });
});
