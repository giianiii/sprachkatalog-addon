import { test } from "node:test";
import assert from "node:assert/strict";
import { isExcluded, needsLookup } from "../scripts/origin.mjs";

const cfg = { active: true, originalLanguages: ["ko", "hi", "tr", "zh"], keepIfVotesAtLeast: 5000 };

test("koreanischer Nischentitel wird ausgeblendet", () => {
  assert.equal(isExcluded({ lang: "ko", votes: 120 }, cfg), true);
});

test("koreanischer Hit (z. B. Squid Game) bleibt", () => {
  assert.equal(isExcluded({ lang: "ko", votes: 16000 }, cfg), false);
});

test("englische und deutsche Titel bleiben immer", () => {
  assert.equal(isExcluded({ lang: "en", votes: 10 }, cfg), false);
  assert.equal(isExcluded({ lang: "de", votes: 0 }, cfg), false);
});

test("unbekannte Sprache wird nie ausgeblendet", () => {
  assert.equal(isExcluded({ votes: 5 }, cfg), false);
  assert.equal(isExcluded(undefined, cfg), false);
});

test("ausgeschaltet: nichts wird ausgeblendet oder nachgeschlagen", () => {
  assert.equal(isExcluded({ lang: "ko", votes: 1 }, { ...cfg, active: false }), false);
  assert.equal(needsLookup(undefined, null, { ...cfg, active: false }), false);
});

test("Nachschlagen nur bei unbekannter oder ausgeblendeter Sprache", () => {
  assert.equal(needsLookup(undefined, null, cfg), true);
  assert.equal(needsLookup("ko", null, cfg), true);
  assert.equal(needsLookup("en", null, cfg), false);
  assert.equal(needsLookup("ko", { lang: "ko", votes: 3 }, cfg), false);
});

test("Stimmenzahl unbekannt: vorerst nicht ausblenden", () => {
  assert.equal(isExcluded({ lang: "ko" }, cfg), false);
});
