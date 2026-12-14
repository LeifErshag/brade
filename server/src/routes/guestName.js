import { z } from "zod";
import { AI_DISPLAY } from "../game/ai.js";

// The client measures a name the same way before sending it
// (client/src/guestName.js); keep the two in sync.
export const GUEST_NAME_MAX = 30;

// Characters that render as nothing: control and format characters (\p{Cc},
// \p{Cf}: zero-width spaces and joiners, bidi overrides, soft hyphen, BOM...)
// and letters/symbols that are drawn blank: Hangul fillers, the Egyptian
// hieroglyph full and half blanks, braille blank, ideographic half fill space
// and the musical null notehead.
//
// The exception is the zero-width non-joiner and joiner (U+200C/U+200D) between
// letters: Persian and several Indic scripts need them to spell names right,
// e.g. "می‌خواهم" or a half-form after a virama (a combining mark, hence
// \p{M} in the look-behind). Elsewhere they are dropped like the rest, which
// splits emoji ZWJ sequences: the parts still show, just side by side.
// The replacer keeps capture group 1 (a kept joiner) and drops everything else.
const BLANK_LETTERS = "ᅟᅠㅤﾠ\u{13441}\u{13442}";
const BLANK_SYMBOLS = "⠀\u303F\u{1D159}";
const INVISIBLE = new RegExp(
  `(?<=[\\p{L}\\p{M}](?<![${BLANK_LETTERS}]))([\\u200C\\u200D])(?=(?![${BLANK_LETTERS}])\\p{L})` +
  `|[\\p{Cc}\\p{Cf}${BLANK_LETTERS}${BLANK_SYMBOLS}]`,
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
// Not the full Unicode confusables table, but whole classes of look-alikes:
// Cyrillic, Greek, Armenian and Coptic letters, the Lisu alphabet (made from
// Latin capitals), Cherokee and Canadian Syllabics letters shaped like Latin
// ones, Latin letters with a stroke or hook that NFD does not take apart, and
// symbols drawn like letters. Applied before lower-casing, because e.g. Greek
// "Μ" looks like "M" but its lower-case "μ" looks like "u".
const CONFUSABLES = {
  // Cyrillic
  "А": "A", "а": "a", "В": "B", "в": "b", "С": "C", "с": "c", "Е": "E", "е": "e",
  "Н": "H", "н": "h", "І": "I", "і": "i", "Ј": "J", "ј": "j", "К": "K", "к": "k",
  "М": "M", "м": "m", "О": "O", "о": "o", "Р": "P", "р": "p", "Ѕ": "S", "ѕ": "s",
  "Т": "T", "т": "t", "Х": "X", "х": "x", "У": "Y", "у": "y", "г": "r", "п": "n",
  "ԁ": "d", "Ԁ": "D", "ҽ": "e", "ɡ": "g", "һ": "h", "Һ": "H", "ӏ": "l", "Ӏ": "l",
  "ԛ": "q", "ԝ": "w", "Ԝ": "W", "ү": "y", "Ү": "Y", "ѵ": "v", "Ѵ": "V",
  // Greek
  "Α": "A", "α": "a", "Β": "B", "Ε": "E", "Η": "H", "Ι": "I", "ι": "i", "Κ": "K",
  "κ": "k", "Μ": "M", "μ": "u", "Ν": "N", "ν": "v", "Ο": "O", "ο": "o", "Ρ": "P",
  "ρ": "p", "Τ": "T", "τ": "t", "Υ": "Y", "υ": "u", "Χ": "X", "χ": "x", "Ζ": "Z",
  "ϲ": "c", "Ϲ": "C", "ϳ": "j",
  // Armenian
  "օ": "o", "ս": "u", "ո": "n", "ց": "g", "հ": "h",
  // Latin small capitals and other look-alikes
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ɢ": "g", "ʜ": "h", "ɪ": "i",
  "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ʀ": "r",
  "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
  "ı": "i", "ɑ": "a", "ɩ": "i", "ø": "o", "Ø": "O", "σ": "o",
  // Greek small capitals
  "ᴦ": "r", "ᴨ": "n", "ᴩ": "p",
  // Digits and symbols used as letters
  "0": "o", "1": "l", "3": "e", "|": "l", "$": "s", "@": "a",
};
// More look-alikes, written as "<look-alike><Latin letter>" pairs.
const LOOKALIKE_PAIRS = [
  // Lisu (as in Unicode's confusables.txt)
  "ꓮA ꓐB ꓚC ꓒd ꓓD ꓰE ꓝF ꓖG ꓧH ꓲl ꓙJ ꓗK ꓡL ꓟM ꓠN ꓳO ꓑP ꓣR ꓢS ꓔT ꓴU ꓦV ꓪW ꓫX ꓬY ꓜZ",
  // Cherokee (the lower-case forms are added below); "Ꭴ", "Ꮎ" and "Ꮻ" are
  // an "O" with a horn or bar, read as "o" like "ø"
  "ᎪA ᏴB ᏟC ᎠD ᎬE ᏀG ᏳG ᎻH Ꮒh ᎥI ᎫJ ᏦK ᏞL ᎷM ᎤO ᎾO ᏫO ᏢP ᎡR ᏒR ᏚS ᏕS ᎢT " +
  "ᏙV ᎳW ᏔW ᎩY ᎽY ᏃZ Ꮟb Ꮷd",
  // Canadian Syllabics
  "ᗅA ᗷB ᑕC ᗞD ᗴE ᖴF ᕼH ᒍJ ᒪL ᗰM ᑎn ᑭP ᖇR ᔕS ᑌU ᐯV ᗯW ᘔZ ᑲb ᑯd",
  // Coptic
  "ⲀA ⲁa ⲂB ⲃb ⲈE ⲉe ⲎH ⲏh ⲒI ⲓi ⲔK ⲕk ⲘM ⲙm ⲚN ⲛn ⲞO ⲟo ⲢP ⲣp ⲤC ⲥc " +
  "ⲦT ⲧt ⲨY ⲩy ⲬX ⲭx ⲌZ ⲍz ⲅr",
  // Latin letters with a stroke, bar or hook (no decomposition); "ƚ" reads as "t"
  "ƀb Ƀb ƈc Ƈc ȼc Ȼc ɗd Ɗd đd Đd ɖd Ɖd Ðd ɇe Ɇe ƒf Ƒf ǥg Ǥg ɠg Ɠg ħh Ħh ɦh " +
  "ɨi Ɨi ɉj Ɉj ƙk Ƙk łl Łl Ƚl ƚt ɱm Ɱm ɲn Ɲn ɳn ƞn ƥp Ƥp ɋq ɍr Ɍr ɽr ʂs ŧt " +
  "Ŧt ƭt Ƭt ʈt Ʈt ʉu Ʉu ʋv Ʋv ƴy Ƴy ɏy Ɏy ƶz Ƶz ȥz Ȥz ʐz",
  // Symbols drawn like letters
  "℮e €e ©c ¢c ®r ₥m",
  // Circles read as "o": geometric shapes, emoji, the ideographic zero, degree sign
  "○o ◯o ⭘o ⚪o ⚬o ◦o ∘o ⭕o ◌o ❍o ●o ⚫o ⬤o 🔴o 🔵o 🟠o 🟡o 🟢o 🟣o 🟤o 〇o ⵔo °o",
];
for (const [lookalike, latin] of LOOKALIKE_PAIRS.join(" ").split(" ").map(p => [...p])) {
  CONFUSABLES[lookalike] = latin;
  // Cherokee small letters are drawn like small capitals of the same letters.
  if (/\p{Script=Cherokee}/u.test(lookalike)) CONFUSABLES[lookalike.toLowerCase()] = latin;
}
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join("").replace(/[\]\\^$|-]/g, "\\$&")}]`, "gu");
// An empty pair of brackets, "()", "[]" or "<>", reads as "o".
const EMPTY_BRACKETS = /[\p{Ps}<‹«]\s*[\p{Pe}>›»]/gu;

/**
 * The form a name is compared in, never shown: as displayed, then without
 * accents and other combining marks, empty brackets read as "o", look-alike
 * letters folded to Latin, lower-cased, and with everything but letters and
 * digits removed, modifier letters ("ː", "ʼ") included. So "Computer.",
 * "C o m p u t e r", "Cómputer", "C()mputer", "C○mputer" and "Сomputer"
 * (Cyrillic С) all become "computer". "rn" reading as "m" is handled by
 * isReservedGuestName.
 */
export function guestNameSkeleton(name) {
  return normalizeGuestName(name)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(EMPTY_BRACKETS, "o")
    .replace(CONFUSABLE_RE, c => CONFUSABLES[c])
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]|\p{Lm}/gu, "");
}

// Names a guest may not take because they would pass for the AI opponent.
// "Dator(n)" is what the Swedish texts call the AI. "rn" in a name reads as
// "m", so each "m" of a reserved name also matches "rn" ("Cornputer"). Only
// that way round: folding the reserved names too would turn "Datorn" into
// "Datom" and refuse that unrelated name. Skeletons hold only letters and
// digits, so they need no escaping in a regular expression.
const RESERVED = [AI_DISPLAY.display_name, "Computer", "Dator", "Datorn"]
  .map(n => new RegExp(`^${guestNameSkeleton(n).replace(/m/g, "(?:m|rn)")}$`, "u"));

export function isReservedGuestName(name) {
  const skeleton = guestNameSkeleton(name);
  return RESERVED.some(re => re.test(skeleton));
}

// A name must show something once invisible characters are removed: at least
// one letter, digit, punctuation mark or symbol. Combining marks alone (an
// accent on nothing, U+034F, a variation selector) draw nothing to read.
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

export function isVisibleGuestName(name) {
  return VISIBLE.test(normalizeGuestName(name));
}

// The display name a guest picks before playing. Same length messages as the
// profile name in users.js, so the client already has translations for them.
// The limit applies to the name as shown, which is also what the client
// measures before sending. A name with nothing but whitespace is too short;
// one with other characters but none left to see ("ㅤ", "\u034F") is refused
// as not visible, checked on the name as sent so the two can be told apart.
export const GuestNameSchema = z.string()
  .refine(n => !n.replace(SPACES, "") || isVisibleGuestName(n), { message: "Name not visible", abort: true })
  .transform(normalizeGuestName)
  .pipe(z.string()
    .min(1, "Name too short")
    .max(GUEST_NAME_MAX, "Name too long")
    .refine(n => !isReservedGuestName(n), "Name reserved"));
