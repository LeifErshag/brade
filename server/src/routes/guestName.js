import { z } from "zod";
import { AI_DISPLAY } from "../game/ai.js";

// The client measures a name the same way before sending it
// (client/src/guestName.js); keep the two in sync.
export const GUEST_NAME_MAX = 30;

// Characters that render as nothing: control and format characters (\p{Cc},
// \p{Cf}: zero-width spaces and joiners, bidi overrides, soft hyphen, BOM...)
// and letters/symbols that are drawn blank (Hangul fillers, braille blank).
//
// The exception is the zero-width non-joiner and joiner (U+200C/U+200D) between
// letters: Persian and several Indic scripts need them to spell names right,
// e.g. "می‌خواهم" or a half-form after a virama (a combining mark, hence
// \p{M} in the look-behind). Elsewhere they are dropped like the rest, which
// splits emoji ZWJ sequences: the parts still show, just side by side.
// The replacer keeps capture group 1 (a kept joiner) and drops everything else.
const BLANK_LETTERS = "ᅟᅠㅤﾠ";
const INVISIBLE = new RegExp(
  `(?<=[\\p{L}\\p{M}](?<![${BLANK_LETTERS}]))([\\u200C\\u200D])(?=(?![${BLANK_LETTERS}])\\p{L})` +
  `|[\\p{Cc}\\p{Cf}${BLANK_LETTERS}⠀]`,
  "gu",
);
// Any run of whitespace (incl. non-breaking, ideographic and line separators).
const SPACES = /[\s\p{Zs}\p{Zl}\p{Zp}]+/gu;
// More stacked combining marks in a row than any real name uses. Only
// non-spacing and enclosing marks (\p{Mn}, \p{Me}) count: they are drawn on
// top of or below the letter, so piling them up ("Zalgo" text) spills out of
// the line. Spacing marks (\p{Mc}, e.g. Burmese and Indic vowel signs) take
// their own width, so they are left alone and end a run. Pointed Hebrew with
// a meteg needs four (shin dot, dagesh, vowel, meteg); extra marks are dropped.
const MAX_MARKS = 4;
const EXTRA_MARKS = new RegExp(`([\\p{Mn}\\p{Me}]{${MAX_MARKS}})[\\p{Mn}\\p{Me}]+`, "gu");

/**
 * The name as it will be shown: NFKC-normalised (so full-width or styled
 * letters become plain ones), invisible characters removed, at most
 * MAX_MARKS stacked combining marks in a row, whitespace runs collapsed to one
 * space and trimmed.
 */
export function normalizeGuestName(name) {
  return name.normalize("NFKC")
    .replace(INVISIBLE, (_m, joiner) => joiner ?? "")
    // Removing a character can bring a letter and its accent together again.
    .normalize("NFKC")
    .replace(EXTRA_MARKS, "$1")
    .replace(SPACES, " ")
    .trim();
}

// Letters from other scripts (and small capitals) that look like Latin ones.
// Not a full confusables table: enough to stop the obvious look-alikes of the
// reserved names below. Applied before lower-casing, because e.g. Greek "Μ"
// looks like "M" but its lower-case "μ" looks like "u".
const CONFUSABLES = {
  // Cyrillic
  "А": "A", "а": "a", "В": "B", "в": "b", "С": "C", "с": "c", "Е": "E", "е": "e",
  "Н": "H", "н": "h", "І": "I", "і": "i", "Ј": "J", "ј": "j", "К": "K", "к": "k",
  "М": "M", "м": "m", "О": "O", "о": "o", "Р": "P", "р": "p", "Ѕ": "S", "ѕ": "s",
  "Т": "T", "т": "t", "Х": "X", "х": "x", "У": "Y", "у": "y", "г": "r", "п": "n",
  "ԁ": "d", "Ԁ": "D", "ҽ": "e", "ɡ": "g",
  // Greek
  "Α": "A", "α": "a", "Β": "B", "Ε": "E", "Η": "H", "Ι": "I", "ι": "i", "Κ": "K",
  "κ": "k", "Μ": "M", "μ": "u", "Ν": "N", "ν": "v", "Ο": "O", "ο": "o", "Ρ": "P",
  "ρ": "p", "Τ": "T", "τ": "t", "Υ": "Y", "υ": "u", "Χ": "X", "χ": "x", "Ζ": "Z",
  "ϲ": "c", "Ϲ": "C",
  // Armenian
  "օ": "o", "ս": "u", "ո": "n", "ց": "g", "հ": "h",
  // Latin small capitals and other look-alikes
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ɢ": "g", "ʜ": "h", "ɪ": "i",
  "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ʀ": "r",
  "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
  "ı": "i", "ɑ": "a", "ɩ": "i", "ø": "o", "Ø": "O", "σ": "o",
  // Digits and symbols used as letters
  "0": "o", "1": "l", "3": "e", "|": "l", "$": "s", "@": "a",
};
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join("").replace(/[\]\\^$|-]/g, "\\$&")}]`, "gu");

/**
 * The form a name is compared in, never shown: as displayed, then without
 * accents and other combining marks, look-alike letters folded to Latin,
 * lower-cased, and with everything but letters and digits removed ("rn" also
 * reads as "m"). So "Computer.", "C o m p u t e r", "Cómputer" and
 * "Сomputer" (Cyrillic С) all compare equal to "computer".
 */
export function guestNameSkeleton(name) {
  return normalizeGuestName(name)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(CONFUSABLE_RE, c => CONFUSABLES[c])
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "")
    .replace(/rn/g, "m");
}

// Names a guest may not take because they would pass for the AI opponent.
// "Dator(n)" is what the Swedish texts call the AI.
const RESERVED = new Set(
  [AI_DISPLAY.display_name, "Computer", "Dator", "Datorn"].map(guestNameSkeleton),
);

export function isReservedGuestName(name) {
  return RESERVED.has(guestNameSkeleton(name));
}

// The display name a guest picks before playing. Same length messages as the
// profile name in users.js, so the client already has translations for them.
// The limit applies to the name as shown, which is also what the client
// measures before sending.
export const GuestNameSchema = z.string()
  .transform(normalizeGuestName)
  .pipe(z.string()
    .min(1, "Name too short")
    .max(GUEST_NAME_MAX, "Name too long")
    .refine(n => !isReservedGuestName(n), "Name reserved"));
