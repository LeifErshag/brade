// Shared by the home page and the tournament pages.

/**
 * Display label of a match length: "1 parti" / "1 game", "3 partier" /
 * "3 games". A match always plays all n games (the server stops at
 * `room.gameNum >= room.matchLength`), so this is a count, not "best of n".
 */
export function matchLengthLabel(n, t) {
  return Number(n) === 1 ? t("matchLength.one") : t("matchLength.games", { n });
}
