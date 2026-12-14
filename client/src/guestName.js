// Server tests import this module (server/src/routes/guestPlay.test.js) to
// check that it measures names like the server, so it must stay plain JS with
// no browser-only or Vite-only imports (e.g. import.meta.env) at module level.
//
// The name a signed-out player last chose, so they don't retype it for every
// game. Storage can be unavailable (private mode, blocked site data), so every
// access is guarded and a failure just means an empty field.
const KEY = "guest_name";

// Keep in sync with server/src/routes/guestName.js: GUEST_NAME_MAX,
// normalizeGuestName and VISIBLE below are copies of the server's, so the
// client measures a name the way the server does. The server also refuses the
// AI's name and its look-alikes; that check is left to the server.
export const GUEST_NAME_MAX = 30;

const BLANK_LETTERS = "ᅟᅠㅤﾠ\u{13441}\u{13442}";
const BLANK_SYMBOLS = "⠀\u303F\u{1D159}";
const INVISIBLE = new RegExp(
  `(?<=[\\p{L}\\p{M}](?<![${BLANK_LETTERS}]))([\\u200C\\u200D])(?=(?![${BLANK_LETTERS}])\\p{L})` +
  `|[\\p{Cc}\\p{Cf}${BLANK_LETTERS}${BLANK_SYMBOLS}]`,
  "gu",
);
const SPACES = /[\s\p{Zs}\p{Zl}\p{Zp}]+/gu;
// At most four non-spacing/enclosing marks in a row; spacing marks (\p{Mc}) don't count.
const EXTRA_MARKS = /([\p{Mn}\p{Me}]{4})[\p{Mn}\p{Me}]+/gu;

/**
 * The name as the server will show it: NFKC-normalised, invisible characters
 * removed (except joiners between letters), at most four stacked combining
 * marks in a row, whitespace collapsed and trimmed. NFKC can lengthen a name
 * (one "ﷺ" becomes 18 letters), so the length limit is checked on this form.
 */
export function normalizeGuestName(name) {
  return name.normalize("NFKC")
    .replace(INVISIBLE, (_m, joiner) => joiner ?? "")
    .normalize("NFKC")
    .replace(EXTRA_MARKS, "$1")
    .replace(SPACES, " ")
    .trim();
}

// True when the server would refuse the name as too long. The input field's
// maxLength counts what is typed; this counts what will be shown.
export function guestNameTooLong(name) {
  return normalizeGuestName(name).length > GUEST_NAME_MAX;
}

// At least one letter, digit, punctuation mark or symbol must be left once
// invisible characters are removed; combining marks alone show nothing.
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

// True when the server would refuse the name as invisible ("Name not
// visible"): e.g. only U+034F, a variation selector or a lone accent.
export function guestNameInvisible(name) {
  return !VISIBLE.test(normalizeGuestName(name));
}

// Why the server would refuse the name before it is sent, as a msg() object
// ({ key, params }), or null when the client sees no problem. Callers only ask
// once something is typed, so a name that cleans down to nothing ("ㅤ") is
// reported as invisible, as the server does.
export function guestNameProblem(name) {
  if (guestNameTooLong(name)) return { key: "home.guestNameTooLong", params: { max: GUEST_NAME_MAX } };
  if (guestNameInvisible(name)) return { key: "home.guestNameInvisible" };
  return null;
}

export function loadGuestName() {
  try { return localStorage.getItem(KEY) ?? ""; } catch { return ""; }
}

// Remember the name the server accepted. Pass the server's `displayName` (the
// cleaned name it will show); `fallback` is used with an older server that
// doesn't send one.
export function saveGuestName(serverName, fallback = "") {
  const name = typeof serverName === "string" && serverName ? serverName : fallback;
  if (!name) return;
  try { localStorage.setItem(KEY, name); } catch { /* not persisted */ }
}

// The reason the server refused a guest name, as a msg() object ({ server })
// with the server's text, or null when the response is not a name rejection.
export async function guestNameError(res) {
  if (res.status !== 400) return null;
  try {
    const data  = await res.json();
    const issue = data?.issues?.find(i => i.path?.[0] === "displayName");
    return issue?.message ? { server: issue.message } : null;
  } catch {
    return null;
  }
}
