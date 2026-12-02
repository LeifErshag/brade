import { z } from "zod";
import { AI_DISPLAY } from "../game/ai.js";

// Characters that render as nothing: control and format characters (\p{Cc},
// \p{Cf}: zero-width spaces and joiners, bidi overrides, soft hyphen, BOM...)
// and letters/symbols that are drawn blank (Hangul fillers, braille blank).
// Removing \p{Cf} also removes the zero-width joiner inside emoji sequences;
// the parts still show, just side by side.
const INVISIBLE = /[\p{Cc}\p{Cf}ᅟᅠ⠀ㅤﾠ]/gu;
// Any run of whitespace (incl. non-breaking, ideographic and line separators).
const SPACES = /[\s\p{Zs}\p{Zl}\p{Zp}]+/gu;

/**
 * The name as it will be shown: NFKC-normalised (so full-width or styled
 * letters become plain ones), invisible characters removed, whitespace runs
 * collapsed to one space and trimmed.
 */
export function normalizeGuestName(name) {
  return name.normalize("NFKC").replace(INVISIBLE, "").replace(SPACES, " ").trim();
}

// Names a guest may not take because they would pass for the AI opponent.
// Compared case-insensitively after normalising. "Dator(n)" is what the
// Swedish texts call the AI.
const RESERVED = new Set(
  [AI_DISPLAY.display_name, "Computer", "Dator", "Datorn"].map(n => n.toLocaleLowerCase("sv")),
);

export function isReservedGuestName(name) {
  return RESERVED.has(normalizeGuestName(name).toLocaleLowerCase("sv"));
}

// The display name a guest picks before playing. Same length messages as the
// profile name in users.js, so the client already has translations for them.
export const GuestNameSchema = z.string()
  .transform(normalizeGuestName)
  .pipe(z.string()
    .min(1, "Name too short")
    .max(30, "Name too long")
    .refine(n => !isReservedGuestName(n), "Name reserved"));
