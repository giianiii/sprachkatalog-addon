// Nur lesend: Enden Reihen unter 1000 Titeln wirklich in der Quelle, oder bricht unser Addon
// zu früh ab (Seite mit weniger als 10 Titeln)? Gibt nur Anzahlen und Titelnamen aus, nie Adressen.
import { readFile } from "node:fs/promises";
const URL_ = process.env.AIOMETADATA_URL || "";
if (!/^https:\/\/.+\/manifest\.json$/.test(URL_)) throw new Error("AIOMETADATA_URL fehlt");
const BASE = URL_.slice(0, -"manifest.json".length);
const settings = JSON.parse(await readFile(new URL("../config/settings.json", import.meta.url), "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (u) => {
  for (let a = 0; a < 3; a++) {
    try { const r = await fetch(u, { signal: AbortSignal.timeout(90e3) }); if (r.ok) return await r.json(); if (a === 2) return { fehler: `HTTP ${r.status}` }; }
    catch (e) { if (a === 2) return { fehler: e.name }; }
    await sleep(5000);
  }
};
const state = await get(`${process.env.PAGES_URL}/state.json`);
const byImdb = {};
for (const [k, v] of Object.entries(state.imdb)) if (v) byImdb[v] = k;
const res = (id, type) => { const t = /^tmdb:(\d+)$/.exec(id); const k = t ? `${type}:${t[1]}` : byImdb[id] || `${type}:${id}`; return state.results.de[k]; };
const manifest = await get(URL_);
if (!manifest.catalogs) throw new Error("Manifest nicht lesbar");
for (const row of settings.rows) {
  const stored = state.rows[row.id].items.length;
  if (stored >= 1000) continue;
  const cat = manifest.catalogs.find((c) => c.type === row.type && c.name === row.source.aiometadata);
  if (!cat) { console.log(`${row.id}: nicht gefunden`); continue; }
  const sizes = [], seen = new Set(), extra = [];
  let n = 0, stop = null, end = "Obergrenze Testlauf";
  while (n < 1000 && sizes.length < 80) {
    const d = await get(`${BASE}catalog/${row.type}/${encodeURIComponent(cat.id)}${n ? `/skip=${n}` : ""}.json`);
    if (d.fehler) { end = d.fehler; break; }
    const m = d.metas || [];
    sizes.push(m.length);
    if (!m.length) { end = "leere Seite"; break; }
    for (const x of m) { if (!seen.has(x.id) && stop !== null) extra.push(x); seen.add(x.id); }
    n += m.length;
    if (stop === null && m.length < 10) stop = n;
    await sleep(400);
  }
  const de = extra.filter((x) => res(x.id, row.type)?.ok), no = extra.filter((x) => res(x.id, row.type) && !res(x.id, row.type).ok);
  console.log(`## ${row.id}: gespeichert ${stored} | Addon-Stopp bei ${stop ?? "-"} | weitergelesen bis ${n} (${seen.size} verschiedene), Ende: ${end}`);
  console.log(`   Seiten: ${sizes.join(",")}`);
  console.log(`   danach neu: ${extra.length}, davon bekannt Deutsch ${de.length}, bekannt ohne ${no.length}, ungeprüft ${extra.length - de.length - no.length}`);
  if (extra.length) console.log(`   Beispiele: ${extra.slice(0, 12).map((x) => `${x.name} (${x.year || x.releaseInfo || "?"})`).join(" · ")}`);
}
