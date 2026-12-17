import { test } from "node:test";
import assert from "node:assert/strict";
import { isExcluded, needsLookup } from "../scripts/origin.mjs";

const cfg = {
  active: true,
  originalLanguages: ["ko", "te", "tr", "zh", "ja"],
  keepIfVotesAtLeast: 5000,
  keepIfAcclaimed: { minVotes: 1000, minRating: 7.5 },
  keepIfNewAndAcclaimed: { maxAgeDays: 90, minVotes: 200, minRating: 7.5 },
};

test("Nischentitel aus ausgeblendeter Sprache verschwindet", () => {
  assert.equal(isExcluded({ lang: "ko", votes: 120, rating: 6.4 }, cfg), true);
});

test("grosser Hit bleibt, auch mit mittlerer Note (z. B. Squid Game)", () => {
  assert.equal(isExcluded({ lang: "ko", votes: 16000, rating: 6.9 }, cfg), false);
});

test("hoch bewertet mit genug Stimmen bleibt (z. B. RRR)", () => {
  assert.equal(isExcluded({ lang: "te", votes: 1800, rating: 7.8 }, cfg), false);
});

test("viele Stimmen, aber mittelmässig und unter 5000: verschwindet", () => {
  assert.equal(isExcluded({ lang: "ja", votes: 2500, rating: 6.8 }, cfg), true);
});

test("neuer, hoch bewerteter Titel bleibt schon mit wenigen Stimmen", () => {
  assert.equal(isExcluded({ lang: "ja", votes: 300, rating: 8.1 }, cfg, 20), false);
  assert.equal(isExcluded({ lang: "ja", votes: 300, rating: 8.1 }, cfg, 400), true);
});

test("englische und deutsche Titel bleiben immer", () => {
  assert.equal(isExcluded({ lang: "en", votes: 10, rating: 3 }, cfg), false);
  assert.equal(isExcluded({ lang: "de", votes: 0, rating: 0 }, cfg), false);
});

test("Zahlen oder Sprache unbekannt: vorerst nicht ausblenden", () => {
  assert.equal(isExcluded({ lang: "ko" }, cfg), false);
  assert.equal(isExcluded({ lang: "ko", votes: 50 }, cfg), false);
  assert.equal(isExcluded({ votes: 5, rating: 2 }, cfg), false);
  assert.equal(isExcluded(undefined, cfg), false);
});

test("ausgeschaltet: nichts wird ausgeblendet oder nachgeschlagen", () => {
  assert.equal(isExcluded({ lang: "ko", votes: 1, rating: 1 }, { ...cfg, active: false }), false);
  assert.equal(needsLookup(undefined, null, { ...cfg, active: false }), false);
});

test("Nachschlagen nur bei unbekannter oder ausgeblendeter Sprache", () => {
  assert.equal(needsLookup(undefined, null, cfg), true);
  assert.equal(needsLookup("ko", null, cfg), true);
  assert.equal(needsLookup("en", null, cfg), false);
  assert.equal(needsLookup("ko", { lang: "ko", votes: 3, rating: 5 }, cfg), false);
});

test("Stufen: viele Stimmen mit knapper Note bleiben, wenige Stimmen brauchen hohe Note", () => {
  const c = { ...cfg, keepIfVotesAtLeast: 2000,
    keepIfAcclaimed: [{ minVotes: 1000, minRating: 7.0 }, { minVotes: 500, minRating: 7.5 }] };
  assert.equal(isExcluded({ lang: "ja", votes: 2959, rating: 7.4 }, c), false); // Der Junge und der Reiher
  assert.equal(isExcluded({ lang: "ja", votes: 1635, rating: 7.4 }, c), false); // Drive my Car
  assert.equal(isExcluded({ lang: "zh", votes: 894, rating: 8.2 }, c), false);  // Ne Zha 2
  assert.equal(isExcluded({ lang: "ko", votes: 1200, rating: 6.6 }, c), true);
  assert.equal(isExcluded({ lang: "ko", votes: 800, rating: 7.2 }, c), true);
});

test("Serien: eigene Stufe mit weniger Stimmen", () => {
  const c = { ...cfg, keepSeries: { minVotes: 250, minRating: 7.8 } };
  assert.equal(isExcluded({ lang: "ja", votes: 460, rating: 8.2 }, c, Infinity, "series"), false); // Ghost in the Shell SAC
  assert.equal(isExcluded({ lang: "ja", votes: 460, rating: 8.2 }, c, Infinity, "movie"), true);
  assert.equal(isExcluded({ lang: "ko", votes: 460, rating: 7.2 }, c, Infinity, "series"), true);
  assert.equal(isExcluded({ lang: "ko", votes: 200, rating: 8.5 }, c, Infinity, "series"), true);
});
