// Herkunftsfilter: Titel bestimmter Originalsprachen ausblenden (werden auch nicht geprüft),
// ausser sie sind ein grosser Hit oder hoch bewertet. Einstellungen: settings.json → exclude.
//
// info = { lang, votes, rating } (aus TMDB), ageDays = Alter seit Erscheinen (unbekannt: Infinity).
// Ein Titel bleibt sichtbar, wenn eine dieser Bedingungen zutrifft:
//   - keepIfVotesAtLeast: genug Bewertungen (grosser Hit)
//   - keepIfAcclaimed: Stufen aus Bewertungen UND Note, z. B. ab 1000 Stimmen Note 7,0, ab 500 Note 7,5
//   - keepIfNewAndAcclaimed: junger Titel mit hoher Note und wenigstens ein paar Bewertungen
//     (neue Hits haben anfangs noch wenige Stimmen)
//   - keepSeries: zusätzliche Stufe nur für Serien (weniger Stimmen üblich)
export function isExcluded(info, cfg, ageDays = Infinity, type = "") {
  if (!cfg?.active || !info?.lang) return false;
  if (!(cfg.originalLanguages || []).includes(info.lang)) return false;
  // Zahlen noch unbekannt (Nachschlagen folgt in einem späteren Lauf): vorerst nicht ausblenden,
  // damit kein Hit versehentlich verschwindet
  if (!Number.isFinite(info.votes) || !Number.isFinite(info.rating)) return false;
  const { votes, rating } = info;
  if (cfg.keepIfVotesAtLeast > 0 && votes >= cfg.keepIfVotesAtLeast) return false;
  // keepIfAcclaimed: eine Stufe oder eine Liste von Stufen (mehr Stimmen → tiefere Note reicht)
  const tiers = [].concat(cfg.keepIfAcclaimed || []);
  if (tiers.some((s) => votes >= s.minVotes && rating >= s.minRating)) return false;
  // Serien bekommen auf TMDB viel weniger Stimmen als Filme: eigene Stufe(n)
  if (type === "series" && [].concat(cfg.keepSeries || []).some((s) => votes >= s.minVotes && rating >= s.minRating)) return false;
  const n = cfg.keepIfNewAndAcclaimed;
  if (n && ageDays <= n.maxAgeDays && votes >= n.minVotes && rating >= n.minRating) return false;
  return true;
}

// Muss für einen Titel bei TMDB nachgeschlagen werden?
// Nur wenn die Sprache unbekannt ist oder zur Ausblende-Liste gehört (dann für Stimmen und Note).
export function needsLookup(origLang, cached, cfg) {
  if (!cfg?.active) return false;
  if (cached) return false;
  return !origLang || (cfg.originalLanguages || []).includes(origLang);
}
