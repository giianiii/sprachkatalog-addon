// Schutz für den Dauerbetrieb: Prüfstand nie versehentlich verlieren, Störungen bei AIOStreams
// erkennen, bevor sie falsche „kein Deutsch“-Ergebnisse erzeugen, und melden, wenn länger nichts
// mehr geprüft werden konnte. Reine Funktionen, damit sie sich testen lassen.

const HOUR = 3600e3;
const DAY = 24 * HOUR;

// Von zwei Prüfständen (GitHub Pages, Sicherung) den neueren nehmen
export function newerState(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return (Date.parse(b.updatedAt) || 0) > (Date.parse(a.updatedAt) || 0) ? b : a;
}

// Kontroll-Titel: Filme, die sicher eine gecachte deutsche Fassung haben. Bevorzugt solche, die
// bei mehreren Diensten liegen (fällt ein Dienst weg, bleiben sie trotzdem deutsch).
export function canaryCandidates(results, imdb) {
  const solid = [], any = [];
  for (const [key, r] of Object.entries(results || {})) {
    if (!key.startsWith("movie:") || !r?.ok || r.unc || r.loose || !imdb?.[key]) continue;
    any.push(key);
    if ((r.svc || []).length >= 2) solid.push(key);
  }
  return solid.length >= 20 ? solid : any;
}

export function pickRandom(list, count, random = Math.random) {
  const pool = [...list];
  const out = [];
  while (pool.length && out.length < count) out.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  return out;
}

// Eine Reihe, die plötzlich leer oder stark geschrumpft zurückkommt, ist fast immer eine Störung
// der Quelle. Erst wenn das länger anhält (z. B. weil die Reihe bewusst verkleinert wurde), gilt es.
export function suspiciousShrink(cached, items, now, { minOld = 20, ratio = 0.3, acceptAfterHours = 48 } = {}) {
  const old = cached?.items?.length || 0;
  if (old < minOld || items.length >= old * ratio) return false;
  return now - cached.at < acceptAfterHours * HOUR;
}

// Zustand über mehrere Läufe: Wann lief zuletzt alles normal, und muss jetzt gemeldet werden?
// run: { good, problem } – good = es wurde geprüft oder es war nichts fällig.
// Gemeldet wird nach staleHours ohne normalen Lauf, danach höchstens einmal täglich.
export function updateHealth(prev, run, now, { staleHours = 8, repeatHours = 24 } = {}) {
  const h = { lastGoodAt: now, ...(prev || {}) };
  let alarm = "";
  if (run.good) {
    h.lastGoodAt = now;
    delete h.problem;
    delete h.alarmAt;
  } else {
    if (run.problem) h.problem = run.problem; else delete h.problem;
    const stale = now - h.lastGoodAt;
    if (stale > staleHours * HOUR && (!h.alarmAt || now - h.alarmAt > repeatHours * HOUR)) {
      h.alarmAt = now;
      alarm = `Seit ${Math.round(stale / HOUR)} Stunden konnte nichts mehr geprüft werden: ${h.problem || "AIOStreams-Limit dauerhaft erreicht"}.`;
    }
  }
  return { health: h, alarm };
}

// Reihen, die seit Tagen nicht mehr frisch geladen werden konnten (es wird der alte Stand gezeigt)
export function staleRows(rows, rowState, now, maxAgeHours = 48) {
  return rows
    .filter((row) => rowState?.[row.id] && now - rowState[row.id].at > maxAgeHours * HOUR)
    .map((row) => `${row.name} (${row.type === "movie" ? "Filme" : "Serien"})`);
}

export { HOUR, DAY };
