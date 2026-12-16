// Herkunftsfilter: Titel bestimmter Originalsprachen ausblenden (werden auch nicht geprüft),
// ausser sie sind sehr bekannt (viele Bewertungen auf TMDB). Einstellungen: settings.json → exclude.

// info = { lang, votes } (aus TMDB). Ohne bekannte Sprache wird nie ausgeblendet.
export function isExcluded(info, cfg) {
  if (!cfg?.active || !info?.lang) return false;
  const langs = cfg.originalLanguages || [];
  if (!langs.includes(info.lang)) return false;
  const keep = cfg.keepIfVotesAtLeast || 0;
  if (keep <= 0) return true;
  // Stimmenzahl noch unbekannt (Nachschlagen folgt in einem späteren Lauf): vorerst nicht ausblenden,
  // damit kein Hit versehentlich verschwindet
  if (!Number.isFinite(info.votes)) return false;
  return info.votes < keep;
}

// Muss für einen Titel bei TMDB nachgeschlagen werden?
// Nur wenn die Sprache unbekannt ist oder zur Ausblende-Liste gehört (dann für die Stimmenzahl).
export function needsLookup(origLang, cached, cfg) {
  if (!cfg?.active) return false;
  if (cached) return false;
  return !origLang || (cfg.originalLanguages || []).includes(origLang);
}
