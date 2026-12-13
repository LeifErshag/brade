// Server tests import this module (server/src/routes/guestPlay.test.js) to
// check that it measures names like the server, so it must stay plain JS with
// no browser-only or Vite-only imports (e.g. import.meta.env) at module level.
//
// The name a signed-out player last chose, so they don't retype it for every
// game. Storage can be unavailable (private mode, blocked site data), so every
// access is guarded and a failure just means an empty field.
const KEY = "guest_name";

// Keep in sync with server/src/routes/guestName.js: GUEST_NAME_MAX and
// normalizeGuestName below are copies of the server's, so the client measures
// a name the way the server does. The server also refuses the AI's name.
export const GUEST_NAME_MAX = 30;

const BLANK_LETTERS = "ᅟᅠㅤﾠ";
const INVISIBLE = new RegExp(
  `(?<=[\\p{L}\\p{M}](?<![${BLANK_LETTERS}]))([\\u200C\\u200D])(?=(?![${BLANK_LETTERS}])\\p{L})` +
  `|[\\p{Cc}\\p{Cf}${BLANK_LETTERS}⠀]`,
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
