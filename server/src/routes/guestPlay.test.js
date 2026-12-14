// ── Guest play: named guests, guest-hosted lobbies, user-only routes ─────────
// Postgres and Redis are replaced with in-memory fakes. A signed-out player
// picks a name, which goes into their guest token; they can host a human lobby
// (unrated, white_id NULL); and guest tokens are refused on routes that need a
// users row (rated games, matchmaking, profile and tournaments).

import { jest } from "@jest/globals";

const query = jest.fn(async (sql) =>
  (/^SELECT id FROM games/.test(sql) ? { rows: [{ id: "game-uuid" }] } : { rows: [] }));
jest.unstable_mockModule("../db/postgres.js", () => ({
  query,
  connectPostgres: async () => {},
}));

const store = new Map();
jest.unstable_mockModule("../db/redis.js", () => ({
  getRedis: () => ({
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => { store.set(k, v); return "OK"; },
    ttl: async () => 100,
  }),
  keys: {
    room: (id) => `room:${id}`,
    matchResult: (id) => `match:result:${id}`,
    matchQueue: () => "queue:match",
    matchInfo: (id) => `match:info:${id}`,
  },
  TTL: { room: 86400 },
}));

process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.CLIENT_ORIGIN = "http://client.test";

const { default: guestRouter } = await import("./guest.js");
const { default: gamesRouter } = await import("./games.js");
const { default: usersRouter } = await import("./users.js");
const { default: matchmakingRouter } = await import("./matchmaking.js");
const { default: tournamentsRouter } = await import("./tournaments.js");
const { signAccessToken, signGuestToken, verifyAccessToken } = await import("../auth/tokens.js");
const { normalizeGuestName, isReservedGuestName, isVisibleGuestName, guestNameSkeleton, GUEST_NAME_MAX } =
  await import("./guestName.js");
// The client keeps a copy of the normaliser to check the length before sending.
const clientGuestName = await import("../../../client/src/guestName.js");
const { default: express } = await import("express");

let server, base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/guest", guestRouter);
  app.use("/api/games", gamesRouter);
  app.use("/api/users", usersRouter);
  app.use("/api/matchmaking", matchmakingRouter);
  app.use("/api/tournaments", tournamentsRouter);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((resolve) => {
  server.closeAllConnections();
  server.close(resolve);
}));

beforeEach(() => {
  store.clear();
  query.mockClear();
});

const post = (path, body, headers = {}) => fetch(`${base}${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: body === undefined ? undefined : JSON.stringify(body),
});

describe("POST /api/guest", () => {
  test("puts the trimmed name into the guest token", async () => {
    const res = await post("/api/guest", { displayName: "  Kalle  " });
    expect(res.status).toBe(200);
    const { token, guestId } = await res.json();
    const payload = verifyAccessToken(token);
    expect(payload).toMatchObject({ sub: guestId, isGuest: true, display_name: "Kalle" });
  });

  test("defaults to Guest when no body is sent", async () => {
    const res = await fetch(`${base}/api/guest`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(verifyAccessToken((await res.json()).token).display_name).toBe("Guest");
  });

  test.each([["empty", "   "], ["too long", "x".repeat(31)], ["not a string", 42],
    ["only zero-width characters", "\u200B\u200D\uFEFF"]])(
    "rejects a name that is %s", async (_label, displayName) => {
      const res = await post("/api/guest", { displayName });
      expect(res.status).toBe(400);
    });

  test("strips invisible characters and collapses whitespace", async () => {
    const res = await post("/api/guest", { displayName: "\u202EKa\u200Blle\u00A0\u00A0 Anka\u0007" });
    expect(res.status).toBe(200);
    expect(verifyAccessToken((await res.json()).token).display_name).toBe("Kalle Anka");
  });

  test.each(["Computer", "computer", " COMPUTER ", "Com\u200Bputer", "\uFF23omputer", "Datorn", "dator"])(
    "rejects the AI's name %j", async (displayName) => {
      const res = await post("/api/guest", { displayName });
      expect(res.status).toBe(400);
      expect((await res.json()).issues[0].message).toBe("Name reserved");
    });
});

describe("normalizeGuestName / isReservedGuestName", () => {
  test("normalises full-width letters and keeps ordinary names", () => {
    expect(normalizeGuestName("\uFF2B\uFF41\uFF4C\uFF4C\uFF45")).toBe("Kalle");
    expect(normalizeGuestName("  Åsa  Öberg ")).toBe("Åsa Öberg");
    expect(isReservedGuestName("Computer 2")).toBe(false);
    expect(isReservedGuestName("Åsa")).toBe(false);
    expect(isReservedGuestName("\u2060Computer")).toBe(true);
  });
});

// Issue #267: look-alikes of reserved names, joiners in real names, stacked
// combining marks and names that NFKC makes longer.
describe("reserved names are compared after normalising", () => {
  test.each([
    ["trailing punctuation", "Computer."],
    ["punctuation inside", "C.o.m.p.u.t.e.r"],
    ["spaced out", "C o m p u t e r"],
    ["combining accent", "Co\u0301mputer"],
    ["precomposed accent", "Cömpüter"],
    ["Cyrillic С", "\u0421omputer"],
    ["Cyrillic о and е", "C\u043Emput\u0435r"],
    ["all-Cyrillic look-alike", "\u0421\u041E\u041C\u0420UT\u0415R"],
    ["Greek Ο and Τ", "C\u039FMPU\u03A4ER"],
    ["small capitals", "\u1D04\u1D0F\u1D0D\u1D18\u1D1C\u1D1B\u1D07\u0280"],
    ["digit zero for o", "C0mputer"],
    ["rn for m", "Cornputer"],
    ["emoji added", "Computer \u{1F916}"],
    ["Swedish, dotted", "D.a.t.o.r.n"],
    ["Swedish, accented", "Dätor"],
    ["ø for o", "Cømputer"],
    ["Greek σ for o", "C\u03C3mputer"],
    ["digit three for e", "Comput3r"],
  ])("rejects %s (%j)", async (_label, displayName) => {
    expect(isReservedGuestName(displayName)).toBe(true);
    const res = await post("/api/guest", { displayName });
    expect(res.status).toBe(400);
    expect((await res.json()).issues[0].message).toBe("Name reserved");
  });

  test.each(["Computer 2", "Computerkalle", "Datorer", "Corneliu", "Сергей", "Åsa", "Dagny"])(
    "allows %j", (name) => {
      expect(isReservedGuestName(name)).toBe(false);
    });

  test("only the comparison is folded; the name is shown as typed", async () => {
    // Folded for comparison only: Cyrillic look-alikes become Latin, marks go.
    expect(guestNameSkeleton("Сергей Öberg")).toBe("cepre\u0438oberg");
    const res = await post("/api/guest", { displayName: "Сергей Öberg" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.displayName).toBe("Сергей Öberg");
    expect(verifyAccessToken(body.token).display_name).toBe("Сергей Öberg");
  });
});

// Issue #280: look-alikes from rarer scripts and symbols, "rn" folded only in
// the name being checked, and names that show nothing.
describe("issue #280: look-alikes, rn and invisible names", () => {
  test.each([
    ["Lisu", "\uA4DA\uA4F3\uA4DF\uA4D1\uA4F4\uA4D4\uA4F0\uA4E3"],   // ꓚꓳꓟꓑꓴꓔꓰꓣ
    ["Cherokee", "\u13DFOMPUTER"],                                  // ᏟOMPUTER
    ["Cherokee small letter", "\uABAFomputer"],                     // ꮯomputer
    ["Canadian Syllabics", "\u1455omputer"],                        // ᑕomputer
    ["Coptic", "C\u2C9Fmputer"],                                    // Cⲟmputer
    ["l with bar for t", "Compu\u019Aer"],                          // Compuƚer
    ["estimated symbol for e", "Comput\u212Er"],                    // Comput℮r
    ["brackets for o", "C()mputer"],
    ["modifier letter", "Computer\u02D0"],                          // Computerː
    ["Datorn", "Datorn"],
    ["Datorn in capitals", "DATORN"],
    ["Datorn with a zero", "Dat0rn"],
    ["rn for m", "Cornputer"],
    ["rn for m with a zero", "C0rnputer"],
    // Review of #285: circles, small-capital gamma, the mill sign, "<>".
    ["ideographic zero for o", "C\u3007mputer"],                   // C〇mputer
    ["white circle for o", "C\u25CBmputer"],                       // C○mputer
    ["large circle for o", "C\u25EFmputer"],                       // C◯mputer
    ["heavy circle for o", "C\u2B58mputer"],                       // C⭘mputer
    ["medium white circle for o", "C\u26AAmputer"],                // C⚪mputer
    ["emoji circle for o", "C\u26AA\uFE0Fmputer"],                 // C⚪️mputer
    ["black circle for o", "C\u25CFmputer"],                       // C●mputer
    ["degree sign for o", "C\u00B0mputer"],                        // C°mputer
    ["small-capital gamma for r", "Dato\u1D26n"],                  // Datoᴦn
    ["small-capital gamma for r at the end", "Compute\u1D26"],     // Computeᴦ
    ["mill sign for m", "Co\u20A5puter"],                          // Co₥puter
    ["angle brackets for o", "C<>mputer"],
    ["Lisu TSA for F, all-Lisu look-alike", "\uA4DA\uA4F3\uA4DF\uA4D1\uA4F4\uA4D4\uA4F0\uA4E3"],
    ["Cherokee O with a bar", "C\u13BEmputer"],                    // CᎾmputer
  ])("rejects %s (%j) as reserved", async (_label, displayName) => {
    expect(isReservedGuestName(displayName)).toBe(true);
    const res = await post("/api/guest", { displayName });
    expect(res.status).toBe(400);
    expect((await res.json()).issues[0].message).toBe("Name reserved");
  });

  test.each([
    ["Datom", "Datom"],
    ["Dat0m", "Dat0m"],
    ["Lisu", "\uA4E1\uA4F2\uA4E2\uA4F4"],                           // ꓡꓲꓢꓴ
    ["Cherokee", "\u13E3\u13B3\u13A9"],                             // ᏣᎳᎩ
    ["Canadian Syllabics", "\u14C0\u1426\u1403\u152D\u140D\u140F\u1423"], // ᓀᐦᐃᔭᐍᐏᐣ
    ["Coptic", "\u2CA0\u2C81\u2CA9\u2C97\u2C9F\u2CA5"],             // Ⲡⲁⲩⲗⲟⲥ
    ["Polish", "Łukasz"],
    ["Serbian", "Đorđe"],
    ["brackets in a name", "Kalle (Anka)"],
    ["angle brackets in a name", "<Kalle>"],
    ["Tifinagh", "\u2D5C\u2D30\u2D4E\u2D30\u2D63\u2D49\u2D56\u2D5C"], // ⵜⴰⵎⴰⵣⵉⵖⵜ
    ["Japanese with a long-vowel mark", "\u30B1\u30FC\u30BF"],     // ケータ
  ])("allows %s %j", async (_label, displayName) => {
    expect(isReservedGuestName(displayName)).toBe(false);
    const res = await post("/api/guest", { displayName });
    expect(res.status).toBe(200);
    expect((await res.json()).displayName).toBe(displayName);
  });

  const invisible = [
    ["combining grapheme joiner", "\u034F"],
    ["variation selector", "\uFE0F"],
    ["lone accent", "\u0301"],
    ["Hangul filler and grapheme joiner", "\u115F\u034F"],
    ["spaced-out marks", " \u0301 \uFE0F "],
    ["musical null notehead", "\u{1D159}"],
    ["null notehead with a mark", "\u{1D159}\u0301"],
    ["ideographic half fill space and a mark", "\u303F\u034F"],
    ["Egyptian hieroglyph blank and a mark", "\u{13441}\u034F"],
    ["Hangul filler", "\u3164"],
  ];

  test.each(invisible)("rejects a name of only a %s", async (_label, displayName) => {
    expect(isVisibleGuestName(displayName)).toBe(false);
    expect(clientGuestName.guestNameInvisible(displayName)).toBe(true);
    expect(clientGuestName.guestNameProblem(displayName)).toEqual({ key: "home.guestNameInvisible" });
    for (const path of ["/api/guest", "/api/games/guest", "/api/games/ai-guest"]) {
      const res = await post(path, { matchLength: 1, displayName });
      expect(res.status).toBe(400);
      expect((await res.json()).issues[0].message).toBe("Name not visible");
    }
  });

  test("a name of only whitespace is still too short, not invisible", async () => {
    const res = await post("/api/guest", { displayName: " \u3000 " });
    expect(res.status).toBe(400);
    expect((await res.json()).issues[0].message).toBe("Name too short");
  });

  const legitimate = [
    ["Swedish", "Åsa Öberg"],
    ["Burmese letter", "\u1000"],                                   // က
    ["Burmese Kyaw", "ကျော်"],
    ["Burmese Myo", "မျိုး"],
    ["Arabic", "\u0645\u062D\u0645\u062F"],                         // محمد
    ["CJK", "\u738B\u5C0F\u660E"],                                  // 王小明
    ["Devanagari", "\u0905\u0928\u093F\u0930\u0941\u0926\u094D\u0927"],
    ["Persian with ZWNJ", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"],
    ["Devanagari with ZWJ", "\u0915\u094D\u200D\u0937"],
    ["emoji", "\u{1F916}"],
  ];

  test.each(legitimate)("still allows a %s name unchanged", async (_label, displayName) => {
    expect(isVisibleGuestName(displayName)).toBe(true);
    expect(isReservedGuestName(displayName)).toBe(false);
    expect(clientGuestName.guestNameProblem(displayName)).toBeNull();
    const res = await post("/api/guest", { displayName });
    expect(res.status).toBe(200);
    expect((await res.json()).displayName).toBe(displayName);
  });

  test("the client decides visibility like the server", () => {
    for (const [, name] of [...invisible, ...legitimate, ["blank letter", "\u3164"], ["punctuation", "?"]]) {
      expect(clientGuestName.normalizeGuestName(name)).toBe(normalizeGuestName(name));
      expect(clientGuestName.guestNameInvisible(name)).toBe(!isVisibleGuestName(name));
    }
  });
});

describe("zero-width joiners", () => {
  test.each([
    ["Persian ZWNJ", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"],
    ["Persian name with ZWNJ", "\u0639\u0628\u062F\u0627\u0644\u0644\u0647\u200C\u0632\u0627\u062F\u0647"],
    ["Devanagari ZWJ after virama", "\u0915\u094D\u200D\u0937"],
    ["Devanagari ZWNJ after virama", "\u0915\u094D\u200C\u0937"],
  ])("keeps a %s between letters", async (_label, displayName) => {
    expect(normalizeGuestName(displayName)).toBe(displayName);
    const res = await post("/api/guest", { displayName });
    expect(res.status).toBe(200);
    expect((await res.json()).displayName).toBe(displayName);
  });

  test.each([
    ["at the start", "\u200CKalle", "Kalle"],
    ["at the end", "Kalle\u200D", "Kalle"],
    ["next to a space", "Kalle \u200C Anka", "Kalle Anka"],
    ["between emoji", "\u{1F468}\u200D\u{1F469}", "\u{1F468}\u{1F469}"],
    ["next to a digit", "Kalle\u200C2", "Kalle2"],
    ["next to a Hangul filler", "a\u200C\u3164", "a"],
  ])("drops one %s", (_label, input, shown) => {
    expect(normalizeGuestName(input)).toBe(shown);
  });

  test("a joiner between letters does not hide a reserved name", () => {
    expect(isReservedGuestName("Comp\u200Cuter")).toBe(true);
  });
});

describe("combining marks", () => {
  // Lengths of the runs of stacking (non-spacing or enclosing) marks.
  const stacked = (s) => s.match(/[\p{Mn}\p{Me}]+/gu)?.map(m => m.length) ?? [];

  test("caps stacked marks at four in a row", async () => {
    const zalgo = [..."Kalle"].map(c => c + "\u0300\u0301\u0302\u0303\u0304\u0305\u0306\u0307".repeat(5)).join("");
    const shown = normalizeGuestName(zalgo);
    expect(Math.max(...stacked(shown))).toBe(4);
    expect(shown.normalize("NFD").replace(/\p{M}/gu, "")).toBe("Kalle");

    const res = await post("/api/guest", { displayName: zalgo });
    expect(res.status).toBe(200);
    expect((await res.json()).displayName).toBe(shown);
  });

  test("a huge run of marks is cut down rather than passed through", () => {
    expect(normalizeGuestName("x" + "\u0301".repeat(10000)).length).toBeLessThanOrEqual(5);
    expect(normalizeGuestName("x" + "\u20DD".repeat(100))).toBe("x" + "\u20DD".repeat(4)); // enclosing
  });

  test("spacing marks between stacking ones do not let a pile through", () => {
    // Devanagari vowel sign AA (Mc) is drawn beside the letter, so it ends a
    // run; the stacking marks around it are each capped at four.
    const shown = normalizeGuestName("\u0915" + ("\u0301".repeat(10) + "\u093E").repeat(3));
    expect(Math.max(...stacked(shown))).toBe(4);
  });

  // Burmese spells common names with several marks in a row, most of them
  // spacing marks (\p{Mc}); counting every \p{M} used to cut them short.
  test.each([
    ["Kyaw", "ကျော်"],
    ["Myo", "မျိုး"],
    ["Myo (town)", "မြို့"],
    ["Hmyaw", "မြှော်"],
    ["Aung Kyaw Myo", "အောင်ကျော်မျိုး"],
  ])("leaves the Burmese name %s alone", async (_label, name) => {
    expect(Math.max(...(name.match(/\p{M}+/gu) ?? []).map(m => m.length))).toBeGreaterThanOrEqual(3);
    expect(normalizeGuestName(name)).toBe(name);
    const res = await post("/api/guest", { displayName: name });
    expect(res.status).toBe(200);
    expect((await res.json()).displayName).toBe(name);
  });

  test.each([
    ["Vietnamese", "Nguyễn Thị Hương"],
    ["Thai", "\u0E19\u0E49\u0E33\u0E1D\u0E19"],
    ["Hindi", "\u0905\u0928\u093F\u0930\u0941\u0926\u094D\u0927"],
    ["Hebrew with points", "\u05E9\u05C1\u05BC\u05B8\u05DC\u05D5\u05B9\u05DD"],
    // Shin dot, dagesh, qamats and meteg: four stacked marks on one letter.
    ["Hebrew with a meteg", "\u05E9\u05C1\u05BC\u05B8\u05BD\u05DC\u05D5\u05B9\u05DD"],
  ])("leaves %s names alone", (_label, name) => {
    expect(normalizeGuestName(name)).toBe(name.normalize("NFKC"));
  });
});

describe("length is measured on the name as shown", () => {
  test("a name that NFKC lengthens past the limit is refused as too long", async () => {
    const displayName = "\uFDFA\uFDFA"; // two characters, 37 after NFKC
    expect(displayName.length).toBeLessThanOrEqual(GUEST_NAME_MAX);
    expect(normalizeGuestName(displayName).length).toBeGreaterThan(GUEST_NAME_MAX);
    const res = await post("/api/guest", { displayName });
    expect(res.status).toBe(400);
    expect((await res.json()).issues[0].message).toBe("Name too long");
  });

  test("invisible characters and extra spaces do not count", async () => {
    const displayName = "a".repeat(15) + "\u200B  " + "b".repeat(14);
    expect(displayName.length).toBeGreaterThan(GUEST_NAME_MAX);
    const res = await post("/api/guest", { displayName });
    expect(res.status).toBe(200);
    expect((await res.json()).displayName).toBe("a".repeat(15) + " " + "b".repeat(14));
  });

  test("the client measures the same way as the server", () => {
    expect(clientGuestName.GUEST_NAME_MAX).toBe(GUEST_NAME_MAX);
    for (const name of ["\uFDFA", "\uFF2Balle", "Ka\u200Blle  Anka", "\u0645\u06CC\u200C\u062E",
      "e" + "\u0301\u0302\u0303\u0304\u0305", "\u{1F468}\u200D\u{1F469}", " \u3164x\u2800 ", "ကျော်",
      "x" + "\u0301".repeat(9) + "\u093E" + "\u20DD".repeat(6)]) {
      expect(clientGuestName.normalizeGuestName(name)).toBe(normalizeGuestName(name));
    }
    expect(clientGuestName.guestNameTooLong("\uFDFA\uFDFA")).toBe(true);
    expect(clientGuestName.guestNameTooLong("x".repeat(GUEST_NAME_MAX))).toBe(false);
  });
});

describe("the cleaned name is returned for the client to remember", () => {
  test.each([
    ["/api/guest", {}, 200],
    ["/api/games/guest", { matchLength: 3 }, 201],
    ["/api/games/ai-guest", { matchLength: 1 }, 201],
  ])("%s", async (path, body, status) => {
    const res = await post(path, { ...body, displayName: "  \uFF2Balle\u200B  Anka " });
    expect(res.status).toBe(status);
    expect((await res.json()).displayName).toBe("Kalle Anka");
  });
});

describe("POST /api/games/guest", () => {
  test("creates an unrated lobby hosted by the guest", async () => {
    const res = await post("/api/games/guest", { matchLength: 3, displayName: "Kalle" });
    expect(res.status).toBe(201);
    const { roomId, inviteUrl, token, guestId } = await res.json();
    expect(roomId).toMatch(/^[A-Z0-9]{8}$/);
    expect(inviteUrl).toBe(`http://client.test/game/${roomId}`);
    expect(verifyAccessToken(token)).toMatchObject({ sub: guestId, isGuest: true, display_name: "Kalle" });

    const room = JSON.parse(store.get(`room:${roomId}`));
    expect(room).toMatchObject({
      matchLength: 3,
      createdBy:   guestId,
      hasGuest:    true,
      status:      "waiting",
      players:     { white: guestId, black: null },
      playerInfo:  { white: { display_name: "Kalle", isGuest: true }, black: null },
    });

    const sql = query.mock.calls.map(([s, p]) => [s, p]);
    expect(sql).toHaveLength(1);
    expect(sql[0][0]).toMatch(/INSERT INTO games \(room_id, white_id, match_length\) VALUES \(\$1, NULL, \$2\)/);
    expect(sql[0][1]).toEqual([roomId, 3]);
    for (const [s] of sql) expect(s).not.toMatch(/users/i);
  });

  test("requires a name", async () => {
    expect((await post("/api/games/guest", { matchLength: 5 })).status).toBe(400);
    expect((await post("/api/games/guest", { matchLength: 5, displayName: " " })).status).toBe(400);
    expect(store.size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});

test("POST /api/games/ai-guest uses the chosen name", async () => {
  const res = await post("/api/games/ai-guest", { matchLength: 1, displayName: "Kalle" });
  expect(res.status).toBe(201);
  const { roomId, token } = await res.json();
  expect(verifyAccessToken(token).display_name).toBe("Kalle");
  const room = JSON.parse(store.get(`room:${roomId}`));
  expect(room.playerInfo.white).toMatchObject({ display_name: "Kalle", isGuest: true });

  // Unrated: the games row writes no ELO columns.
  const insert = query.mock.calls.find(([s]) => /INSERT INTO games/.test(s));
  expect(insert[0]).not.toMatch(/elo/i);
  expect(insert[1]).toEqual([roomId, "00000000-0000-0000-0000-000000000001", 1]);
});

test("POST /api/games/ai-guest refuses the AI's name", async () => {
  const res = await post("/api/games/ai-guest", { matchLength: 1, displayName: "computer" });
  expect(res.status).toBe(400);
  expect(store.size).toBe(0);
  expect(query).not.toHaveBeenCalled();
});

describe("guest tokens on user-only routes", () => {
  const auth = { Authorization: `Bearer ${signGuestToken("44444444-4444-4444-4444-444444444444", "Kalle")}` };

  // Every row fills the body slot: jest would treat a missing one as `done`.
  test.each([
    ["POST", "/api/games", { matchLength: 5 }],
    ["POST", "/api/matchmaking/join", { matchLength: 5 }],
    ["GET",  "/api/users/me", null],
    ["PATCH", "/api/users/me", { display_name: "X" }],
    ["GET",  "/api/users/search?q=ab", null],
    ["POST", "/api/tournaments", { name: "Cup" }],
    ["POST", "/api/tournaments/55555555-5555-5555-5555-555555555555/join", {}],
    ["POST", "/api/tournaments/55555555-5555-5555-5555-555555555555/start", {}],
  ])("%s %s is forbidden", async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json", ...auth } : auth,
      body: body ? JSON.stringify(body) : undefined,
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Forbidden");
    expect(query).not.toHaveBeenCalled();
  });
});

describe("GET /api/games/:roomId", () => {
  const HOST = "66666666-6666-6666-6666-666666666666";
  const room = (status) => ({
    roomId:      "ROOM0001",
    status,
    matchLength: 3,
    players:     { white: HOST, black: null },
    playerInfo:  { white: { display_name: "Host", avatar_url: null }, black: null },
  });

  test.each(["waiting", "playing"])(
    "signed out: a %s room reports only that it exists", async (status) => {
      store.set("room:ROOM0001", JSON.stringify(room(status)));
      const res = await fetch(`${base}/api/games/ROOM0001`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ roomId: "ROOM0001", status });
    });

  test("signed out: a missing room is 404", async () => {
    const res = await fetch(`${base}/api/games/NOPE0001`);
    expect(res.status).toBe(404);
  });

  test("signed out: a malformed room id is 400", async () => {
    const res = await fetch(`${base}/api/games/abc`);
    expect(res.status).toBe(400);
  });

  test("an invalid token is still refused", async () => {
    store.set("room:ROOM0001", JSON.stringify(room("waiting")));
    const res = await fetch(`${base}/api/games/ROOM0001`, { headers: { Authorization: "Bearer nope" } });
    expect(res.status).toBe(401);
  });

  test("with a token, a waiting room returns the full lobby info", async () => {
    store.set("room:ROOM0001", JSON.stringify(room("waiting")));
    const auth = { Authorization: `Bearer ${signGuestToken("44444444-4444-4444-4444-444444444444", "Kalle")}` };
    const res = await fetch(`${base}/api/games/ROOM0001`, { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ roomId: "ROOM0001", status: "waiting", matchLength: 3, players: { white: HOST } });
  });

  test("signed in: a room in progress is 403 for a non-participant", async () => {
    store.set("room:ROOM0001", JSON.stringify(room("playing")));
    const auth = { Authorization: `Bearer ${signAccessToken("77777777-7777-7777-7777-777777777777")}` };
    const res = await fetch(`${base}/api/games/ROOM0001`, { headers: auth });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Forbidden");
  });
});
