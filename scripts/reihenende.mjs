// Nur lesend, Teil 3: Zeitraum-Filter der Dienst-Reihen gegen TMDB nachrechnen (5 Jahre, 10 Jahre, ohne Grenze).
import { readFile } from "node:fs/promises";
const KEY = process.env.TMDB_KEY || "";
const settings = JSON.parse(await readFile(new URL("../config/settings.json", import.meta.url), "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(u, h = {}) { for (let a = 0; a < 4; a++) { try { const r = await fetch(u, { headers: h, signal: AbortSignal.timeout(60e3) }); if (r.ok) return await r.json(); } catch {} await sleep(1500 * (a + 1)); } throw new Error("Abfrage fehlgeschlagen"); }
const tmdb = (p, q) => { const u = new URL("https://api.themoviedb.org/3" + p); for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v); const h = {}; if (KEY.startsWith("eyJ")) h.authorization = `Bearer ${KEY}`; else u.searchParams.set("api_key", KEY); return get(u, h); };
const state = await get(`${process.env.PAGES_URL}/state.json`);
const res = state.results.de, byImdb = {};
for (const [k, v] of Object.entries(state.imdb)) if (v) byImdb[v] = k;
const checkedImdb = new Set(Object.keys(res).map((k) => state.imdb[k] || (/tt\d+$/.exec(k) || [])[0]).filter(Boolean));
const day = (y) => { const d = new Date(); d.setFullYear(d.getFullYear() - y); return d.toISOString().slice(0, 10); };
const today = new Date().toISOString().slice(0, 10);
const neu = { 10: new Set(), 0: new Set() };
for (const row of settings.rows.filter((r) => r.source.providers)) {
  const kind = row.type === "movie" ? "movie" : "tv", f = kind === "movie" ? "primary_release_date" : "first_air_date";
  const q = (y, votes = 10) => ({ language: "de-DE", watch_region: "CH", with_watch_providers: row.source.providers, with_watch_monetization_types: "flatrate|free|ads|rent|buy", sort_by: "popularity.desc", include_adult: false, ...(votes ? { "vote_count.gte": votes } : {}), ...(y ? { [`${f}.gte`]: day(y), [`${f}.lte`]: today } : {}) });
  const [t5, t10, t0] = (await Promise.all([5, 10, 0].map((y) => tmdb(`/discover/${kind}`, q(y))))).map((d) => d.total_results);
  const list = async (y, n) => (await Promise.all(Array.from({ length: Math.ceil(n / 20) }, (_, i) => sleep(i * 60).then(() => tmdb(`/discover/${kind}`, { ...q(y), page: i + 1 }))))).flatMap((d) => d.results).slice(0, n);
  const l10 = await list(10, Math.min(1000, t10)), l5 = await list(5, 60);
  const old = l10.filter((x) => (x.release_date || x.first_air_date || "") < day(5));
  const unk = l10.filter((x) => !res[`${row.type}:${x.id}`] && !state.imdb[`${row.type}:${x.id}`]);
  unk.forEach((x) => neu[10].add(`${row.type}:${x.id}`));
  const de = l10.filter((x) => res[`${row.type}:${x.id}`]?.ok).length;
  const names = new Set(state.rows[row.id].items.slice(0, 60).map((x) => x.name));
  const hit = l5.filter((x) => names.has(x.title || x.name)).length;
  console.log(`## ${row.id}: Reihe ${state.rows[row.id].items.length} | TMDB 5J ${t5}, 10J ${t10}, ohne Grenze ${t0} | erste 60 gleich: ${hit} | 10J-Liste (${l10.length}): älter als 5J ${old.length}, im vorderen 100 ${l10.slice(0, 100).filter((x) => old.includes(x)).length}, ohne TMDB-Zuordnung im Prüfstand ${unk.length}, bekannt Deutsch ${de}`);
  console.log(`   10J vorne: ${l10.slice(0, 12).map((x) => `${x.title || x.name} (${(x.release_date || x.first_air_date || "").slice(0, 4)})`).join(" · ")}`);
}
// Genauer: unbekannte Titel über die IMDb-Nummer abgleichen
let wirklich = 0; const keys = [...neu[10]];
for (let i = 0; i < keys.length; i += 30) { await Promise.all(keys.slice(i, i + 30).map(async (k) => { const [t, id] = k.split(":"); try { const e = await tmdb(`/${t === "movie" ? "movie" : "tv"}/${id}/external_ids`, {}); if (e.imdb_id && !checkedImdb.has(e.imdb_id)) wirklich++; } catch {} })); await sleep(300); }
console.log(`## Zusätzlich erstmals zu prüfen bei 10 Jahren: ${wirklich} (von ${keys.length} ohne direkte Zuordnung)`);
