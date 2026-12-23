// Nur lesend, Teil 2: Herkunft der kurzen Reihen, Sprung hinter das Ende, Vergleich mit TMDB-Gesamtzahl.
import { readFile } from "node:fs/promises";
const URL_ = process.env.AIOMETADATA_URL || "", KEY = process.env.TMDB_KEY || "";
const BASE = URL_.slice(0, -"manifest.json".length);
const settings = JSON.parse(await readFile(new URL("../config/settings.json", import.meta.url), "utf8"));
const get = async (u, o = {}) => { try { const r = await fetch(u, { ...o, signal: AbortSignal.timeout(90e3) }); return r.ok ? await r.json() : { fehler: r.status }; } catch (e) { return { fehler: e.name }; } };
const tmdb = (p, q) => { const u = new URL("https://api.themoviedb.org/3" + p); for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v); const h = {}; if (KEY.startsWith("eyJ")) h.authorization = `Bearer ${KEY}`; else u.searchParams.set("api_key", KEY); return get(u, { headers: h }); };
const ends = { "trending-movie": 218, "hbomax-movie": 108, "hbomax-series": 173, "disney-movie": 293, "disney-series": 327, "appletv-movie": 70, "appletv-series": 130, "prime-movie": 841, "prime-series": 316 };
const manifest = await get(URL_);
await Promise.all(settings.rows.filter((r) => ends[r.id]).map(async (row) => {
  const cat = manifest.catalogs.find((c) => c.type === row.type && c.name === row.source.aiometadata);
  const kind = cat.id.startsWith("tmdb.") ? cat.id.split(".").slice(0, 2).join(".").slice(0, 24) : cat.id.split(".")[0].slice(0, 16);
  const jumps = [];
  for (const add of [0, 100, 300, 600]) { const d = await get(`${BASE}catalog/${row.type}/${encodeURIComponent(cat.id)}/skip=${ends[row.id] + add}.json`); jumps.push(`+${add}:${d.fehler ? "Fehler " + d.fehler : (d.metas || []).length}`); }
  let t = "";
  if (row.source.providers) { const c = []; for (const mon of ["flatrate", "flatrate|free|ads|rent|buy"]) { const d = await tmdb(`/discover/${row.type === "movie" ? "movie" : "tv"}`, { watch_region: "CH", with_watch_providers: row.source.providers, with_watch_monetization_types: mon }); c.push(d.total_results); } t = `TMDB Schweiz: ${c.join(" / ")}`; }
  else { const d = await tmdb("/trending/movie/week", {}); t = `TMDB trending gesamt ${d.total_results}`; }
  console.log(`## ${row.id}: Art ${kind}, Seitengrösse ${cat.pageSize ?? "-"} | hinter dem Ende ${jumps.join(" ")} | ${t}`);
}));
