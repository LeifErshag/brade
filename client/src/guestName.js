// The name a signed-out player last chose, so they don't retype it for every
// game. Storage can be unavailable (private mode, blocked site data), so every
// access is guarded and a failure just means an empty field.
const KEY = "guest_name";

// Keep in sync with GuestNameSchema in server/src/routes/guestName.js (which
// also strips invisible characters and refuses the AI's name).
export const GUEST_NAME_MAX = 30;

export function loadGuestName() {
  try { return localStorage.getItem(KEY) ?? ""; } catch { return ""; }
}

export function saveGuestName(name) {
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
