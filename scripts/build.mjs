// Baut den statischen Stremio-Katalog: Reihen von TMDB holen, pro Titel über
// AIOStreams prüfen, ob eine Fassung in der Zielsprache existiert, und nur diese
// Titel als JSON-Kataloge nach public/ schreiben (wird von GitHub Pages ausgeliefert).
//
// Sicherheit: TMDB_KEY, AIOSTREAMS_URL und AIOMETADATA_URL kommen nur aus Umgebungsvariablen
// (GitHub Secrets). Sie werden nie geloggt und nie in Ausgabedateien geschrieben.

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectLanguage, isRateLimited, isCached, streamHasLanguage, languageInfo } from "./detect.mjs";
import { safePoster } from "./poster.mjs";
import { groupByGenre, genreFileName } from "./genres.mjs";
import { isExcluded, needsLookup } from "./origin.mjs";
import { newerState, canaryCandidates, pickRandom, suspiciousShrink, updateHealth, staleRows } from "./health.mjs";

// Öffentliche AIOStreams-Instanz: 100 Abfragen auf Vorrat, dann 1 pro Minute.
class RateLimitError extends Error {
  constructor() { super("AIOStreams-Limit erreicht"); this.name = "RateLimitError"; }
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env.OUT_DIR || join(ROOT, "public");
const TMDB_KEY = process.env.TMDB_KEY || "";
const AIO_URL = process.env.AIOSTREAMS_URL || "";
const PAGES_URL = (process.env.PAGES_URL || "").replace(/\/+$/, "");
// Optional: Reihen 1:1 aus deinem AIOMetadata übernehmen (sonst Rückfall auf TMDB)
const AIOM_URL = /^https:\/\/.+\/manifest\.json$/.test(process.env.AIOMETADATA_URL || "") ? process.env.AIOMETADATA_URL : "";
// Sicherung des Prüfstands (im Workflow über den Actions-Cache aufbewahrt)
const STATE_BACKUP = process.env.STATE_BACKUP || "";
const CHECK_ALL = process.env.CHECK_ALL === "true";
const AIOM_BASE = AIOM_URL ? AIOM_URL.slice(0, -"manifest.json".length) : "";

const settings = JSON.parse(await readFile(join(ROOT, "config", "settings.json"), "utf8"));
const now = Date.now();
const HOUR = 3600e3;
const DAY = 24 * HOUR;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

if (!TMDB_KEY) throw new Error("TMDB_KEY fehlt (GitHub Secret).");
if (!/^https:\/\/.+\/manifest\.json$/.test(AIO_URL)) {
  throw new Error("AIOSTREAMS_URL fehlt oder endet nicht auf /manifest.json (GitHub Secret).");
}
const AIO_BASE = AIO_URL.slice(0, -"manifest.json".length);

// ---------- TMDB ----------
async function tmdb(path, params = {}) {
  const url = new URL("https://api.themoviedb.org/3" + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const headers = { accept: "application/json" };
  // v4-Token (JWT) als Bearer, sonst klassischer v3-Key als Parameter
  if (TMDB_KEY.startsWith("eyJ")) headers.authorization = `Bearer ${TMDB_KEY}`;
  else url.searchParams.set("api_key", TMDB_KEY);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers });
    if (res.status === 429) { await sleep(2000 * (attempt + 1)); continue; }
    if (!res.ok) throw new Error(`TMDB ${path}: HTTP ${res.status}`);
    return res.json();
  }
  throw new Error(`TMDB ${path}: zu viele Anfragen`);
}

async function fetchRow(row, lang) {
  const kind = row.type === "movie" ? "movie" : "tv";
  const items = [];
  for (let page = 1; page <= (settings.pagesPerRow || 3); page++) {
    let data;
    if (row.source.discover) {
      data = await tmdb(`/discover/${kind}`, {
        language: lang.tmdbLanguage,
        watch_region: lang.watchRegion,
        with_watch_providers: row.source.providers,
        with_watch_monetization_types: "flatrate",
        sort_by: "popularity.desc",
        page,
      });
    } else {
      data = await tmdb(row.source.path, { language: lang.tmdbLanguage, region: lang.watchRegion, page });
    }
    for (const r of data.results || []) {
      items.push({
        key: `${row.type}:${r.id}`,
        tmdbId: r.id,
        type: row.type,
        name: r.title || r.name,
        poster: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : undefined,
        description: r.overview || undefined,
        releaseDate: r.release_date || r.first_air_date || "",
        origLang: r.original_language,
        votes: r.vote_count,
        rating: r.vote_average,
      });
    }
    if (page >= (data.total_pages || 1)) break;
  }
  return items;
}

// ---------- Bestand (Pool): bekannteste Titel von TMDB, nur für „Alle – <Sprache>“ ----------
const genreNames = {};
async function tmdbGenres(kind, lang) {
  const k = `${kind}:${lang.tmdbLanguage}`;
  if (!genreNames[k]) {
    const data = await tmdb(`/genre/${kind}/list`, { language: lang.tmdbLanguage });
    genreNames[k] = Object.fromEntries((data.genres || []).map((g) => [g.id, g.name]));
  }
  return genreNames[k];
}

async function fetchPool(type, count, lang) {
  const kind = type === "movie" ? "movie" : "tv";
  const names = await tmdbGenres(kind, lang);
  const items = [];
  const pages = Math.min(Math.ceil(count / 20), 500);
  for (let page = 1; page <= pages; page++) {
    const data = await tmdb(`/discover/${kind}`, {
      language: lang.tmdbLanguage,
      sort_by: settings.pool.sort || "vote_count.desc",
      include_adult: false,
      page,
    });
    for (const r of data.results || []) {
      const date = r.release_date || r.first_air_date || "";
      items.push({
        key: `${type}:${r.id}`, tmdbId: r.id, type, pool: true, origLang: r.original_language, votes: r.vote_count, rating: r.vote_average,
        name: r.title || r.name,
        poster: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : undefined,
        description: r.overview || undefined,
        releaseDate: date,
        extra: {
          ...(date ? { year: date.slice(0, 4), releaseInfo: date.slice(0, 4) } : {}),
          ...(r.vote_average ? { imdbRating: r.vote_average.toFixed(1) } : {}),
          genres: (r.genre_ids || []).map((id) => names[id]).filter(Boolean).slice(0, 6),
        },
      });
    }
    if (page >= (data.total_pages || 1)) break;
    await sleep(60);
  }
  return items.slice(0, count);
}

// Bestand nur alle paar Tage neu holen (ändert sich kaum)
async function getPool(lang, state) {
  if (!settings.pool?.active) return [];
  state.pool ||= {};
  const cached = state.pool[lang.tmdbLanguage];
  // Neu laden, wenn die Grösse in settings.json geändert wurde (sonst erst nach refreshHours)
  const sameSize = cached && cached.movie === (settings.pool.movie || 0) && cached.series === (settings.pool.series || 0);
  if (cached && sameSize && now - cached.at < (settings.pool.refreshHours || 168) * HOUR) return cached.items;
  try {
    const items = [
      ...(await fetchPool("movie", settings.pool.movie || 0, lang)),
      ...(await fetchPool("series", settings.pool.series || 0, lang)),
    ];
    state.pool[lang.tmdbLanguage] = { at: now, movie: settings.pool.movie || 0, series: settings.pool.series || 0, items };
    return items;
  } catch (e) {
    log(`Bestand nicht geladen: ${e.message}`);
    return cached?.items || [];
  }
}

// ---------- AIOMetadata (deine eigenen Reihen) ----------
let aiomCatalogs = null;
async function aiomManifest() {
  if (aiomCatalogs) return aiomCatalogs;
  const res = await fetch(AIOM_URL, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`AIOMetadata HTTP ${res.status}`);
  aiomCatalogs = (await res.json()).catalogs || [];
  return aiomCatalogs;
}

// Nur harmlose Anzeigefelder übernehmen; Bild-Links nur, wenn sie nichts Geheimes enthalten
function pickExtra(m) {
  const out = {};
  for (const k of ["releaseInfo", "year", "imdbRating", "runtime"]) {
    if (typeof m[k] === "string" || typeof m[k] === "number") out[k] = String(m[k]).slice(0, 40);
  }
  if (Array.isArray(m.genres)) out.genres = m.genres.filter((g) => typeof g === "string").slice(0, 6);
  for (const k of ["background", "logo"]) {
    const safe = safePoster(m[k], AIOM_URL);
    if (safe) out[k] = safe;
  }
  return out;
}

// Reihe über Typ und Namen finden (die internen IDs ändern sich, wenn du AIOMetadata umbaust)
async function fetchRowAiom(row, state) {
  const wanted = row.source.aiometadata;
  const cat = (await aiomManifest()).find((c) => c.type === row.type && c.name === wanted);
  if (!cat) throw new Error(`AIOMetadata-Reihe „${wanted}“ (${row.type}) nicht gefunden`);
  const reverse = {};
  for (const [k, v] of Object.entries(state.imdb)) if (v) reverse[v] = k;
  const items = [];
  const limit = settings.itemsPerRow || 60;
  while (items.length < limit) {
    const extra = items.length ? `/skip=${items.length}` : "";
    const res = await fetch(`${AIOM_BASE}catalog/${row.type}/${encodeURIComponent(cat.id)}${extra}.json`);
    if (!res.ok) throw new Error(`AIOMetadata HTTP ${res.status}`);
    const metas = (await res.json()).metas || [];
    if (!metas.length) break;
    const before = items.length;
    for (const m of metas) {
      let key, tmdbId;
      const tmdbMatch = /^tmdb:(\d+)$/.exec(m.id || "");
      if (tmdbMatch) { tmdbId = Number(tmdbMatch[1]); key = `${row.type}:${tmdbId}`; }
      else if (/^tt\d+$/.test(m.id || "")) {
        key = reverse[m.id] || `${row.type}:${m.id}`;
        if (state.imdb[key] === undefined) state.imdb[key] = m.id;
      } else continue;
      items.push({
        // Rating-Poster nur übernehmen, wenn der Link nichts Geheimes enthält (siehe safePoster)
        key, tmdbId, type: row.type, name: m.name, poster: safePoster(m.poster, AIOM_URL),
        origLang: typeof m._originalLanguage === "string" ? m._originalLanguage : undefined,
        description: m.description || undefined,
        // Anzeige-Infos wie in deinen normalen Reihen (Jahr, Genres, Bewertung, Hintergrund, Logo)
        extra: pickExtra(m),
        releaseDate: m.released || ((m.year || m.releaseInfo) ? `${String(m.year || m.releaseInfo).slice(0, 4)}-01-01` : ""),
      });
    }
    // Liefert AIOMetadata nichts Neues mehr (z. B. weil skip ignoriert wird), hier aufhören
    if (items.length === before) break;
    if (metas.length < 10) break;
    await sleep(300);
  }
  return items.slice(0, limit);
}

// Reihen nur alle paar Stunden neu holen (schont das ElfHosted-Limit), dazwischen aus dem Zwischenspeicher
async function getRowItems(row, lang, state) {
  state.rows ||= {};
  const cached = state.rows[row.id];
  const fresh = cached && now - cached.at < (settings.rowRefreshHours || 6) * HOUR;
  // Zwischenspeicher aus älteren Versionen (ohne Jahr/Genres) nicht weiterverwenden
  const complete = sourceKind(row) !== "aiometadata" || (cached?.items || []).every((it) => it.extra);
  const limit = settings.itemsPerRow || 60;
  if (fresh && complete && cached.source === sourceKind(row) && cached.limit === limit) return cached.items;
  try {
    const items = sourceKind(row) === "aiometadata" ? await fetchRowAiom(row, state) : await fetchRow(row, lang);
    // Kommt die Reihe plötzlich leer oder stark geschrumpft zurück, vorerst beim alten Stand bleiben
    if (cached?.source === sourceKind(row) && cached.limit === limit && suspiciousShrink(cached, items, now)) {
      log(`Reihe ${row.name} (${row.type}): nur ${items.length} statt ${cached.items.length} Titel geliefert, alter Stand bleibt vorerst`);
      return cached.items;
    }
    state.rows[row.id] = { at: now, source: sourceKind(row), limit, items };
    return items;
  } catch (e) {
    log(`Reihe ${row.name} (${row.type}) nicht geladen: ${e.message}`);
    if (cached) return cached.items;
    if (row.source.path || row.source.discover) return fetchRow(row, lang); // Rückfall auf TMDB
    return [];
  }
}

function sourceKind(row) {
  return row.source.aiometadata && AIOM_URL ? "aiometadata" : "tmdb";
}

async function imdbIdFor(item, state) {
  if (state.imdb[item.key] !== undefined) return state.imdb[item.key];
  if (!item.tmdbId) return null;
  const kind = item.type === "movie" ? "movie" : "tv";
  const ext = await tmdb(`/${kind}/${item.tmdbId}/external_ids`);
  const id = ext.imdb_id && /^tt\d+$/.test(ext.imdb_id) ? ext.imdb_id : null;
  state.imdb[item.key] = id;
  await sleep(40);
  return id;
}

// ---------- AIOStreams ----------
let lastInfo = null; // Auswertung der letzten Abfrage (Dienste, lockere Regel)
async function checkStream(type, id, lang) {
  const url = `${AIO_BASE}stream/${type}/${encodeURIComponent(id)}.json`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90e3);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: "application/json" } });
    // Fehlermeldungen bewusst ohne URL, damit nichts Geheimes im Log landet
    if (!res.ok) throw new Error(`AIOStreams HTTP ${res.status}`);
    const data = await res.json();
    if (isRateLimited(data.streams || [])) throw new RateLimitError();
    lastInfo = languageInfo(data.streams || [], lang, { onlyCached: settings.check.onlyCached, minSeeders: settings.check.minSeedersUncached || 0 });
    return lastInfo.ok;
  } catch (e) {
    if (e instanceof RateLimitError) throw e;
    throw new Error(e.name === "AbortError" ? "AIOStreams Zeitüberschreitung" : e.message);
  } finally {
    clearTimeout(timer);
  }
}

// Neueste ausgestrahlte Staffel von TMDB (zählt nicht zum AIOStreams-Limit), 7 Tage zwischengespeichert
async function latestSeason(item, imdbId, state) {
  state.seasons ||= {};
  const cached = state.seasons[imdbId];
  if (cached && now - cached.at < 7 * DAY) return cached.season;
  let season = 1;
  try {
    let tmdbId = item.tmdbId;
    if (!tmdbId) {
      const found = await tmdb(`/find/${imdbId}`, { external_source: "imdb_id" });
      tmdbId = found.tv_results?.[0]?.id;
    }
    if (tmdbId) {
      const tv = await tmdb(`/tv/${tmdbId}`);
      const s = tv.last_episode_to_air?.season_number;
      if (Number.isInteger(s) && s >= 1) season = s;
    }
  } catch (e) {
    log(`Staffel für ${item.name} nicht ermittelt: ${e.message}`);
  }
  state.seasons[imdbId] = { season, at: now };
  return season;
}

// Filme: eine Abfrage. Serien: erst Folge 1 der neuesten Staffel (am ehesten gecacht),
// nur wenn dort nichts Deutsches ist zusätzlich S01E01. Gibt Ergebnis und verbrauchte Abfragen zurück.
async function checkTitle(item, imdbId, lang, state, budget) {
  if (item.type !== "series") return { ok: await checkStream("movie", imdbId, lang), used: 1 };
  const latest = await latestSeason(item, imdbId, state);
  // Nachprüfung eines Titels ohne Deutsch: nur die neueste Staffel (dort kommen neue Synchros zuerst)
  const prev = state.results?.[lang.code]?.[item.key];
  const candidates = prev && !prev.ok
    ? [`${imdbId}:${latest}:1`]
    : [...new Set([`${imdbId}:${latest}:1`, `${imdbId}:1:1`])];
  let used = 0;
  for (const id of candidates) {
    if (used >= budget) return { ok: false, used, incomplete: true };
    if (used > 0) await sleep(settings.check.delayMs);
    used++;
    if (await checkStream("series", id, lang)) return { ok: true, used };
  }
  return { ok: false, used };
}

// ---------- Herkunftsfilter (settings.json → exclude) ----------
const hiddenList = []; // für status-de.json: welche Titel ausgeblendet sind (zum Kontrollieren)
// Liefert die Menge der auszublendenden Titel-Schlüssel. Sprache/Stimmenzahl werden bei Bedarf
// bei TMDB nachgeschlagen (zählt nicht zum AIOStreams-Limit) und 30 Tage zwischengespeichert.
async function excludedKeys(items, state) {
  const cfg = settings.exclude;
  const out = new Set();
  if (!cfg?.active) return out;
  state.origin ||= {};
  let lookups = 0;
  const seen = new Set();
  for (const it of items) {
    if (seen.has(it.key)) continue;
    seen.add(it.key);
    let cached = state.origin[it.key];
    if (cached && now - cached.at > 30 * DAY) cached = null;
    let info = cached || (it.origLang ? { lang: it.origLang, votes: it.votes, rating: it.rating } : null);
    // Stimmen und Note schon mitgeliefert (TMDB-Reihen/Bestand): kein Nachschlagen nötig
    const known = info?.lang && (!(cfg.originalLanguages || []).includes(info.lang) || (Number.isFinite(info.votes) && Number.isFinite(info.rating)));
    if (!known && needsLookup(it.origLang, cached, cfg) && lookups < (cfg.maxLookupsPerRun || 1000)) {
      lookups++;
      try {
        const kind = it.type === "movie" ? "movie" : "tv";
        let d = null;
        if (it.tmdbId) d = await tmdb(`/${kind}/${it.tmdbId}`);
        else {
          const imdb = state.imdb[it.key] || (/tt\d+$/.exec(it.key) || [])[0];
          if (imdb) {
            const f = await tmdb(`/find/${imdb}`, { external_source: "imdb_id" });
            d = (kind === "movie" ? f.movie_results : f.tv_results)?.[0] || null;
          }
        }
        info = { lang: d?.original_language || it.origLang, votes: d?.vote_count, rating: d?.vote_average, at: now };
        state.origin[it.key] = info;
        await sleep(25);
      } catch (e) {
        log(`Herkunft für ${it.name} nicht ermittelt: ${e.message}`);
      }
    }
    const released = Date.parse(it.releaseDate);
    if (isExcluded(info, cfg, Number.isFinite(released) ? (now - released) / DAY : Infinity, it.type)) {
      out.add(it.key);
      hiddenList.push({ name: it.name, typ: it.type, sprache: info.lang, stimmen: info.votes, note: info.rating });
    }
  }
  log(`Herkunftsfilter: ${out.size} Titel ausgeblendet, ${lookups} bei TMDB nachgeschlagen`);
  return out;
}

// ---------- Zustand (Cache) ----------
// Der Prüfstand liegt auf GitHub Pages, eine Sicherung im Actions-Cache. Genommen wird der neuere.
// Ist keiner von beiden lesbar, bricht der Lauf ab, statt mit leerem Stand alles zu überschreiben.
async function fetchPagesState() {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(15e3 * attempt);
    try {
      const res = await fetch(`${PAGES_URL}/state.json?t=${now}`, { headers: { "cache-control": "no-cache" } });
      if (res.status === 404) { lastError = new Error("HTTP 404"); lastError.missing = true; continue; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data || typeof data.results !== "object") throw new Error("Inhalt ist kein Prüfstand");
      return data;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

async function readStateFile(path) {
  try {
    const data = JSON.parse(await readFile(path, "utf8"));
    return data && typeof data.results === "object" ? data : null;
  } catch {
    return null;
  }
}

async function loadState() {
  const empty = { version: 1, imdb: {}, results: {} };
  let pages = null, pagesError = null;
  if (PAGES_URL) {
    try { pages = await fetchPagesState(); } catch (e) { pagesError = e; }
  }
  const backup = STATE_BACKUP ? await readStateFile(STATE_BACKUP) : null;
  const local = PAGES_URL ? null : await readStateFile(join(OUT, "state.json"));
  const found = newerState(newerState(pages, backup), local);
  if (pagesError) log(`Prüfstand von GitHub Pages nicht lesbar (${pagesError.message})${backup ? ", Sicherung wird verwendet" : ""}`);
  else if (found && found === backup && pages) log("Sicherung ist neuer als GitHub Pages und wird verwendet");
  if (found) return { ...empty, ...found };
  // Leer starten nur lokal oder bei bewusster Erstinstallation (und nur, wenn die Seite wirklich noch nicht existiert)
  if (PAGES_URL && !(CHECK_ALL && pagesError?.missing)) {
    throw new Error("Prüfstand weder auf GitHub Pages noch in der Sicherung gefunden. Lauf abgebrochen, damit nichts überschrieben wird. Bei einer Neuinstallation „Katalog bauen“ mit Haken bei „Erstinstallation“ starten.");
  }
  return empty;
}

const POSITIVES_BEFORE = Date.parse(settings.recheck.positivesCheckedBefore || "");
const ROW_NEGATIVES_BEFORE = Date.parse(settings.recheck.rowNegativesCheckedBefore || "");

// Fokus: Titel-Schlüssel → kürzeste Höchstwartezeit (Tage) aus settings.recheck.focus, pro Lauf gefüllt
const focusDays = new Map();
function fillFocus(rowItems) {
  focusDays.clear();
  const focus = settings.recheck.focus || {};
  for (const { row, items } of rowItems) {
    const f = focus[row.id];
    if (!f || !(f.maxDays > 0)) continue;
    for (const it of f.top > 0 ? items.slice(0, f.top) : items) {
      focusDays.set(it.key, Math.min(focusDays.get(it.key) ?? Infinity, f.maxDays));
    }
  }
}

// Tatsächlicher Abstand: Fokus-Titel ohne Treffer höchstens alle maxDays Tage
function effectiveRecheck(result, item) {
  const base = recheckAfter(result, item);
  const f = !result.ok && focusDays.get(item.key);
  return f ? Math.min(base, f * DAY) : base;
}

function isDue(result, item) {
  if (!result) return true;
  // Titel der Hauptreihen ohne Treffer aus der Zeit vor einer Regeländerung einmalig neu prüfen (siehe settings.json → recheck)
  if (!result.ok && !item.pool && Number.isFinite(ROW_NEGATIVES_BEFORE) && result.at < ROW_NEGATIVES_BEFORE) return true;
  // Treffer aus der Zeit vor einem Regelwechsel sofort neu prüfen (siehe settings.json → recheck)
  if (result.ok && Number.isFinite(POSITIVES_BEFORE) && result.at < POSITIVES_BEFORE) return true;
  return now - result.at > effectiveRecheck(result, item);
}

// Nachprüf-Abstand nach Alter des Titels und Vorgeschichte (siehe config/settings.json → recheck)
function recheckAfter(result, item) {
  const r = settings.recheck;
  const released = Date.parse(item.releaseDate);
  const ageDays = Number.isFinite(released) ? (now - released) / DAY : 0; // ohne Datum: wie neu behandeln
  if (result.ok) {
    // Nur ungecacht (mit Seedern) gefunden: oft nachprüfen, damit Titel mit schwindenden Seedern rasch verschwinden
    if (result.unc) return (r.positiveUncachedDays || 5) * DAY;
    if (result.origDe) return r.positiveGermanOriginalDays * DAY;
    return (ageDays > 365 ? r.positiveOldDays : r.positiveNewDays) * DAY;
  }
  const step = r.negative.find((s) => ageDays < s.maxAgeDays) || r.negative[r.negative.length - 1];
  const misses = Math.max(result.misses || 1, 1);
  return Math.min(step.firstDays * 2 ** (misses - 1), step.maxDays) * DAY;
}

// ---------- Ausgabe ----------
async function writeJson(path, data) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data));
}

// Sammelreihen „Alle – <Sprache>“: alle bestätigten Titel aus allen Reihen, ohne Doppelte
const ALL_ROWS = [
  { id: "all-movie", type: "movie", name: "Alle" },
  { id: "all-series", type: "series", name: "Alle" },
];

// Seitenweise ausgeben, wie die Apps beim Scrollen nachfragen: …/genre=X&skip=100.json
const PAGE = 100;
async function writePaged(dir, catalogId, extra, metas) {
  for (let skip = 0; skip === 0 || skip < metas.length; skip += PAGE) {
    const page = { metas: metas.slice(skip, skip + PAGE) };
    const parts = [extra, skip ? `skip=${skip}` : ""].filter(Boolean).join("&");
    await writeJson(parts ? join(dir, catalogId, `${parts}.json`) : join(dir, `${catalogId}.json`), page);
  }
}

function manifestFor(code, lang, rows, genresByRow = {}) {
  return {
    id: `community.sprachkatalog.${code}`,
    version: "1.4.0",
    name: `Sprachkatalog ${lang.label}`,
    description: `Bekannte Reihen, aber nur Titel, für die eine Fassung auf ${lang.label} verfügbar ist.`,
    resources: ["catalog"],
    types: ["movie", "series"],
    idPrefixes: ["tt"],
    catalogs: rows.map((r) => ({
      type: r.type,
      id: `${r.id}-${code}`,
      name: `${r.name}${lang.suffix}`,
      // Genre-Auswahl in Nuvio/Stremio (nur Genres, die in dieser Reihe vorkommen)
      ...(genresByRow[r.id]?.length
        ? { extra: [{ name: "genre", options: genresByRow[r.id], isRequired: false }, { name: "skip" }] }
        : {}),
    })),
    behaviorHints: { configurable: false, configurationRequired: false },
  };
}

// ---------- Fehlersuche (nur wenn in settings.json "debugIds" gesetzt) ----------
// Gibt pro Titel nur Anzeige-Infos aus: Anzahl Streams, ⚡ ja/nein, Tonspur-Zeile, Sprachtreffer.
// Keine Links, keine Dateinamen (die Logs sind öffentlich).
async function debugStreams(ids, lang) {
  for (const id of ids) {
    const type = id.includes(":") ? "series" : "movie";
    try {
      const res = await fetch(`${AIO_BASE}stream/${type}/${encodeURIComponent(id)}.json`);
      const streams = res.ok ? (await res.json()).streams || [] : [];
      log(`DEBUG ${id}: HTTP ${res.status}, ${streams.length} Streams, ${streams.filter(isCached).length} gecacht, Ergebnis ${detectLanguage(streams, lang, { onlyCached: true })}`);
      for (const st of streams.slice(0, 12)) {
        const desc = (st.description || st.title || "").split("\n");
        const audio = desc.find((l) => l.includes("🔊")) || "(keine 🔊-Zeile)";
        const nameLine = (st.name || "").split("\n").join(" | ").slice(0, 60);
        log(`  ${isCached(st) ? "⚡" : "·"} ${streamHasLanguage(st, lang) ? "DE" : "--"} [${nameLine}] ${audio.slice(0, 80)} (Zeilen: ${desc.length})`);
      }
    } catch (e) {
      log(`DEBUG ${id}: Fehler ${e.message}`);
    }
    await sleep(1500);
  }
}

// ---------- Ablauf ----------
if (Array.isArray(settings.debugIds) && settings.debugIds.length) {
  await debugStreams(settings.debugIds.slice(0, 6), settings.languages.de);
}
const state = await loadState();
// Erstinstallation: volles Kontingent nutzen (bei vollem Vorrat 100 Abfragen)
let checksLeft = CHECK_ALL ? settings.check.maxChecksFirstRun : settings.check.maxChecksPerRun;
if (CHECK_ALL) log("Modus: Erstinstallation");
let failuresInRow = 0;
const summary = [];
// Für die Überwachung: Was ist in diesem Lauf passiert?
const run = { checked: 0, errors: 0, due: 0, outage: false, limited: false };

for (const [code, lang] of Object.entries(settings.languages)) {
  if (!lang.active) continue;
  lang.code = code;
  state.results[code] ||= {};
  const results = state.results[code];

  // 1) Reihen holen
  const rowItems = [];
  for (const row of settings.rows) {
    const items = await getRowItems(row, lang, state);
    rowItems.push({ row, items });
    log(`Reihe ${row.name} (${row.type}): ${items.length} Titel`);
  }

  fillFocus(rowItems);
  const poolItems = await getPool(lang, state);
  if (poolItems.length) log(`Bestand: ${poolItems.length} Titel`);
  const hidden = await excludedKeys([...rowItems.flatMap((r) => r.items), ...poolItems], state);

  // 2) Prüfreihenfolge: Reihen vor Bestand, jeweils zuerst nie geprüfte Titel, dann fällige Wiederholungen
  const seen = new Set();
  const queue = [];
  for (const it of [...rowItems.flatMap((r) => r.items), ...poolItems]) {
    if (seen.has(it.key)) continue;
    seen.add(it.key);
    if (hidden.has(it.key)) continue; // Herkunftsfilter: gar nicht erst prüfen
    if (isDue(results[it.key], it)) queue.push(it);
  }
  // Treffer von vor einem Regelwechsel zuerst: falsche Einträge sollen schnell aus den Listen verschwinden
  const stale = (it) => results[it.key]?.ok && Number.isFinite(POSITIVES_BEFORE) && results[it.key].at < POSITIVES_BEFORE;
  const rank = (it) => stale(it) ? (it.pool ? -1 : -2) : (it.pool ? 2 : 0) + (results[it.key] ? 1 : 0);
  queue.sort((a, b) => rank(a) - rank(b));

  // 3) Prüfen (begrenzt pro Lauf, Rest folgt in den nächsten Läufen)
  let checked = 0, found = 0;
  // Titel ohne IMDb-Nummer lassen sich nie prüfen und zählen nicht als Rückstand
  const dueCount = queue.filter((it) => state.imdb[it.key] !== null).length;
  run.due += dueCount;

  // Vorab-Kontrolle: ein Film, der sicher eine deutsche Fassung hat. Meldet AIOStreams dort und bei
  // einem zweiten nichts Deutsches, ist etwas gestört (Dienst, Zugang, Anzeigeformat). Dann wird in
  // diesem Lauf nichts geprüft, damit keine falschen „kein Deutsch“-Ergebnisse entstehen.
  let outage = false;
  if (dueCount && checksLeft > 2) {
    const canaries = pickRandom(canaryCandidates(results, state.imdb), 2);
    if (canaries.length === 2) {
      try {
        const seen = [];
        for (const key of canaries) {
          if (seen.length) await sleep(settings.check.delayMs);
          const ok = await checkStream("movie", state.imdb[key], lang);
          checksLeft--;
          seen.push({ key, ok, info: lastInfo });
          lastInfo = null;
          if (ok) break;
        }
        if (seen.some((c) => c.ok)) {
          // Zählt gleichzeitig als normale Nachprüfung dieser Titel
          for (const c of seen) {
            const prev = results[c.key];
            results[c.key] = c.ok
              ? { ...prev, at: now, svc: c.info?.services || prev.svc }
              : { ok: false, at: now, misses: 1, ...(c.info ? { svc: c.info.services } : {}) };
            if (results[c.key].ok && c.info?.uncachedOnly) Object.assign(results[c.key], { unc: true, seed: c.info.seeds });
          }
          checked += seen.length; found += seen.filter((c) => c.ok).length;
        } else {
          outage = true;
          run.outage = true;
          log("Kontrolle fehlgeschlagen: Für zwei Filme mit bekannter deutscher Fassung meldet AIOStreams nichts Deutsches. In diesem Lauf wird nichts geprüft.");
        }
      } catch (e) {
        if (e instanceof RateLimitError) {
          log("AIOStreams-Limit erreicht, Rest beim nächsten Lauf.");
          run.limited = true;
          checksLeft = 0;
        } else {
          failuresInRow++; run.errors++;
          log(`Kontrolle fehlgeschlagen: ${e.message}`);
        }
      }
    }
  }

  for (const it of queue) {
    if (outage || checksLeft <= 0 || failuresInRow >= 5) break;
    const imdbId = await imdbIdFor(it, state);
    if (!imdbId) continue;
    try {
      const { ok, used, incomplete } = await checkTitle(it, imdbId, lang, state, checksLeft);
      if (incomplete) { checksLeft -= used; break; } // Kontingent erschöpft: nicht als „kein Deutsch“ werten
      const prev = results[it.key];
      results[it.key] = { ok, at: now, ...(ok ? {} : { misses: (prev && !prev.ok ? prev.misses || 1 : 0) + 1 }), ...(ok && it.origLang === lang.code ? { origDe: true } : {}),
        ...(lastInfo ? { svc: lastInfo.services, ...(lastInfo.onlyByLooseRule ? { loose: true } : {}),
          ...(ok && lastInfo.uncachedOnly ? { unc: true, seed: lastInfo.seeds } : {}) } : {}) };
      lastInfo = null;
      checked++; checksLeft -= used; failuresInRow = 0;
      if (ok) found++;
    } catch (e) {
      if (e instanceof RateLimitError) {
        log("AIOStreams-Limit erreicht, Rest beim nächsten Lauf.");
        run.limited = true;
        checksLeft = 0;
        break;
      }
      failuresInRow++; run.errors++;
      log(`Prüfung fehlgeschlagen (${it.name}): ${e.message}`);
    }
    await sleep(settings.check.delayMs);
  }
  if (failuresInRow >= 5) log("Abbruch nach 5 Fehlern in Folge, Rest beim nächsten Lauf.");
  run.checked += checked;

  // Übersicht pro Reihe (öffentlich, enthält nur Titelnamen): status-<sprache>.json
  // Rückstand nach diesem Lauf: fällige Titel, die nicht drankamen
  const status = {
    updatedAt: new Date(now).toISOString(),
    neuOffen: queue.filter((it) => !results[it.key]).length,
    wartendeNachpruefungen: queue.filter((it) => results[it.key] && results[it.key].at !== now).length,
    rows: [],
  };
  for (const { row, items } of rowItems) {
    const r = { id: row.id, name: row.name, type: row.type, total: items.length, ja: 0, nein: [], offen: [], ohneImdb: [], ausgeblendet: 0 };
    for (const it of items) {
      const res = results[it.key];
      if (hidden.has(it.key)) r.ausgeblendet++;
      else if (state.imdb[it.key] === null) r.ohneImdb.push(it.name);
      else if (!res) r.offen.push(it.name);
      else if (res.ok) r.ja++;
      else r.nein.push(it.name);
    }
    status.rows.push(r);
  }
  // Verbrauchsrechnung: geprüfte Titel nach Alter, und was die Nachprüfungen pro Tag kosten
  // (bei aktuellen Einstellungen und bei „bis 1 Jahr alle 2–4 Tage“)
  const buckets = { "<3 Monate": 90, "3–12 Monate": 365, "1–2 Jahre": 730, "älter/ohne Datum": Infinity };
  const usage = { titel: {}, proTagAktuell: 0, proTagVariante: 0 };
  const counted = new Set();
  const variant = { ...settings.recheck, negative: [{ maxAgeDays: 365, firstDays: 2, maxDays: 4 }, ...settings.recheck.negative.filter((x) => x.maxAgeDays > 365)] };
  for (const it of [...rowItems.flatMap((r) => r.items), ...poolItems]) {
    const res = results[it.key];
    if (!res || counted.has(it.key) || hidden.has(it.key)) continue;
    counted.add(it.key);
    const released = Date.parse(it.releaseDate);
    const age = Number.isFinite(released) ? (now - released) / DAY : Infinity;
    const b = Object.keys(buckets).find((k) => age < buckets[k]) || "älter/ohne Datum";
    usage.titel[b] ||= { mitDeutsch: 0, ohneDeutsch: 0 };
    usage.titel[b][res.ok ? "mitDeutsch" : "ohneDeutsch"]++;
    const cost = it.type === "series" && res.ok ? 1.2 : 1;
    usage.proTagAktuell += cost * DAY / effectiveRecheck(res, it);
    const saved = settings.recheck; settings.recheck = variant;
    usage.proTagVariante += cost * DAY / recheckAfter(res, it);
    settings.recheck = saved;
  }
  usage.proTagAktuell = Math.round(usage.proTagAktuell);
  usage.proTagVariante = Math.round(usage.proTagVariante);
  status.verbrauch = usage;
  // Welche Dienste liefern Deutsch? (nur Titel, die seit Einführung der Auswertung geprüft wurden)
  const dienste = { erfasst: 0, nurTB: 0, nurRD: 0, beide: 0, andere: 0, nurDurchGeratenesDeutsch: 0, nurUngecachtMitSeedern: 0 };
  for (const res of Object.values(results)) {
    if (!res.svc) continue;
    dienste.erfasst++;
    if (res.loose) dienste.nurDurchGeratenesDeutsch++;
    if (!res.ok) continue;
    if (res.unc) dienste.nurUngecachtMitSeedern++;
    const tb = res.svc.includes("TB"), rd = res.svc.includes("RD");
    if (tb && rd) dienste.beide++; else if (tb) dienste.nurTB++; else if (rd) dienste.nurRD++; else dienste.andere++;
  }
  status.dienste = dienste;
  log(`Dienste: ${JSON.stringify(dienste)}`);
  status.ausgeblendet = hiddenList.sort((a, b) => b.stimmen - a.stimmen)
    .map((h) => `${h.name} (${h.typ}, ${h.sprache}, ${h.stimmen} Stimmen, Note ${Number(h.note).toFixed(1)})`);
  status.fokus = { titel: focusDays.size, ohneDeutsch: [...focusDays.keys()].filter((k) => results[k] && !results[k].ok).length };
  log(`Fokus: ${JSON.stringify(status.fokus)}`);
  log(`Verbrauch: ${JSON.stringify(usage)} · neu offen ${status.neuOffen}, wartende Nachprüfungen ${status.wartendeNachpruefungen}`);

  if (poolItems.length) {
    const r = { id: "pool", name: "Bestand", type: "mixed", total: poolItems.length, ja: 0, nein: 0, offen: 0 };
    for (const it of poolItems) { const res = results[it.key]; if (!res) r.offen++; else if (res.ok) r.ja++; else r.nein++; }
    status.rows.push(r);
  }
  await writeJson(join(OUT, `status-${code}.json`), status);

  // 4) Kataloge schreiben: Originalreihenfolge, nur bestätigte Titel
  // Hinweis für Titel, die nur ungecacht (mit Seedern) verfügbar sind; verschwindet, sobald gecacht
  const UNC_HINT = `⏳ ${lang.label} nur ungecacht verfügbar – startet nach kurzer Ladezeit.`;
  const withHint = (meta, res) => {
    const base = (meta.description || "").replace(/^⏳[^\n]*\n*/, "");
    return { ...meta, description: res?.unc ? (base ? `${UNC_HINT}\n\n${base}` : UNC_HINT) : base || undefined };
  };
  const genresByRow = {};
  const allByType = { movie: [], series: [] };
  const inAll = new Set();
  const keyById = {};
  for (const { row, items } of rowItems) {
    const metas = [];
    const used = new Set();
    for (const it of items) {
      const id = state.imdb[it.key];
      if (!id || used.has(id) || hidden.has(it.key) || !results[it.key]?.ok) continue;
      used.add(id);
      const poster = it.poster || `https://images.metahub.space/poster/medium/${id}/img`;
      const meta = withHint({ id, type: it.type, name: it.name, poster, description: it.description, ...(it.extra || {}) }, results[it.key]);
      metas.push(meta);
      if (!inAll.has(id) && allByType[it.type]) { inAll.add(id); keyById[id] = it.key; allByType[it.type].push(meta); }
    }
    // Seitenweise (je 100), dazu pro Genre eine gefilterte Fassung derselben Reihe
    const dir = join(OUT, code, "catalog", row.type);
    await writePaged(dir, `${row.id}-${code}`, "", metas);
    const groups = groupByGenre(metas);
    for (const [genre, list] of groups) await writePaged(dir, `${row.id}-${code}`, `genre=${genre}`, list);
    genresByRow[row.id] = [...groups.keys()];
  }
  for (const it of poolItems) {
    const id = state.imdb[it.key];
    if (!id || inAll.has(id) || hidden.has(it.key) || !results[it.key]?.ok || !allByType[it.type]) continue;
    inAll.add(id); keyById[id] = it.key;
    allByType[it.type].push(withHint({ id, type: it.type, name: it.name, poster: it.poster || `https://images.metahub.space/poster/medium/${id}/img`, description: it.description, ...(it.extra || {}) }, results[it.key]));
  }

  // Archiv: einmal bestätigte Titel bleiben in „Alle“, auch wenn sie aus den Reihen fallen.
  // Fällt eine spätere Prüfung negativ aus, fliegen sie wieder raus.
  state.archive ||= {};
  const archive = (state.archive[code] ||= {});
  for (const [id, entry] of Object.entries(archive)) {
    if (results[entry.key] && !results[entry.key].ok) delete archive[id];
    else if (hidden.has(entry.key) || isExcluded(state.origin?.[entry.key], settings.exclude, Infinity, String(entry.key).split(":")[0])) delete archive[id];
  }
  for (const type of Object.keys(allByType)) {
    for (const meta of allByType[type]) archive[meta.id] = { key: keyById[meta.id], at: now, meta };
  }
  const archived = Object.values(archive).sort((a, b) => b.at - a.at);
  for (const entry of archived) {
    const meta = withHint(entry.meta, results[entry.key]);
    entry.meta = meta;
    if (!inAll.has(meta.id) && allByType[meta.type]) { inAll.add(meta.id); allByType[meta.type].push(meta); }
  }

  // Sammelreihen: alles in einer Datei (die Apps fragen danach mit skip nach, bekommen 404 und hören auf)
  for (const row of ALL_ROWS) {
    const metas = allByType[row.type];
    const dir = join(OUT, code, "catalog", row.type);
    await writePaged(dir, `${row.id}-${code}`, "", metas);
    const groups = groupByGenre(metas);
    for (const [genre, list] of groups) await writePaged(dir, `${row.id}-${code}`, `genre=${genre}`, list);
    genresByRow[row.id] = [...groups.keys()];
  }
  await writeJson(join(OUT, code, "manifest.json"), manifestFor(code, lang, [...settings.rows, ...ALL_ROWS], genresByRow));

  const pending = queue.length - checked;
  summary.push(`${lang.label}: ${checked} geprüft, ${found} mit ${lang.label}, ${Math.max(pending, 0)} noch offen`);
}

// Überwachung: Lief der Lauf normal? Sonst nach einigen Stunden melden (der Workflow schlägt dann
// nach dem Veröffentlichen fehl, GitHub schickt eine Mail).
const good = !run.outage && (run.checked > 0 || run.due === 0);
const problem = run.outage ? "AIOStreams meldet auch für Filme mit bekannter deutscher Fassung nichts Deutsches (Debrid-Zugang, AIOStreams-Konfiguration oder Anzeigeformat prüfen)"
  : run.errors ? "Abfragen bei AIOStreams schlagen fehl (Instanz nicht erreichbar oder AIOSTREAMS_URL ungültig)"
  : "";
const { health, alarm: checkAlarm } = updateHealth(state.health, { good, problem }, now);
const alarms = checkAlarm ? [checkAlarm] : [];
const oldRows = staleRows(settings.rows, state.rows, now);
if (oldRows.length && (!health.rowAlarmAt || now - health.rowAlarmAt > DAY)) {
  health.rowAlarmAt = now;
  alarms.push(`Diese Reihen konnten seit über 2 Tagen nicht neu geladen werden (alter Stand wird gezeigt): ${oldRows.join(", ")}. AIOMetadata prüfen (Reihe umbenannt oder Adresse geändert?).`);
} else if (!oldRows.length) delete health.rowAlarmAt;
// Einmal pro Woche eine zusätzliche Kopie des Prüfstands, die GitHub 90 Tage aufbewahrt
if (!health.snapshotAt || now - health.snapshotAt > 7 * DAY) {
  health.snapshotAt = now;
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, "snapshot=true\n");
}
state.health = health;
if (alarms.length) {
  const text = alarms.join(" ").replace(/[\r\n]+/g, " ");
  log(`MELDUNG: ${text}`);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `alarm=${text}\n`);
}

state.updatedAt = new Date(now).toISOString();
await writeJson(join(OUT, "state.json"), state);
if (STATE_BACKUP) await writeJson(STATE_BACKUP, state);
await writeFile(join(OUT, ".nojekyll"), "");
await writeFile(join(OUT, "index.html"), indexHtml());
log(summary.join("\n"));

function indexHtml() {
  const langs = Object.entries(settings.languages).filter(([, l]) => l.active);
  const links = langs.map(([code, l]) =>
    `<li>${l.flag} ${l.label}: <code>${PAGES_URL || "."}/${code}/manifest.json</code></li>`).join("");
  return `<!doctype html><meta charset="utf-8"><title>Sprachkatalog</title>
<body style="font-family:system-ui;max-width:640px;margin:40px auto;padding:0 16px">
<h1>Sprachkatalog</h1><p>Stremio/Nuvio-Addon-Links (in der App unter Addons einfügen):</p>
<ul>${links}</ul><p>Stand: ${new Date(now).toLocaleString("de-CH")}</p></body>`;
}
