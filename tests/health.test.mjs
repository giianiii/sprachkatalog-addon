import test from "node:test";
import assert from "node:assert/strict";
import { newerState, canaryCandidates, pickRandom, suspiciousShrink, updateHealth, staleRows } from "../scripts/health.mjs";

const H = 3600e3;
const now = Date.parse("2026-12-17T08:00:00Z");

test("newerState nimmt den neueren Prüfstand und kommt mit fehlenden zurecht", () => {
  const a = { updatedAt: "2026-12-17T06:00:00Z" }, b = { updatedAt: "2026-12-17T07:00:00Z" };
  assert.equal(newerState(a, b), b);
  assert.equal(newerState(b, a), b);
  assert.equal(newerState(null, a), a);
  assert.equal(newerState(a, null), a);
  assert.equal(newerState(null, null), null);
});

test("Kontroll-Titel: nur gecachte, sichere Filme; bevorzugt bei mehreren Diensten", () => {
  const results = {
    "movie:1": { ok: true, svc: ["RD", "TB"] },
    "movie:2": { ok: true, svc: ["TB"] },
    "movie:3": { ok: true, unc: true, svc: ["TB"] },
    "movie:4": { ok: false },
    "movie:5": { ok: true, loose: true },
    "movie:6": { ok: true, svc: ["TB"] }, // ohne IMDb-Nummer
    "series:7": { ok: true, svc: ["RD", "TB"] },
  };
  const imdb = { "movie:1": "tt1", "movie:2": "tt2", "movie:3": "tt3", "movie:4": "tt4", "movie:5": "tt5", "series:7": "tt7" };
  assert.deepEqual(canaryCandidates(results, imdb), ["movie:1", "movie:2"]);
  const many = {}, ids = {};
  for (let i = 0; i < 25; i++) { many[`movie:${i}`] = { ok: true, svc: ["RD", "TB"] }; ids[`movie:${i}`] = `tt${i}`; }
  many["movie:x"] = { ok: true, svc: ["TB"] }; ids["movie:x"] = "ttx";
  assert.equal(canaryCandidates(many, ids).includes("movie:x"), false);
});

test("pickRandom liefert verschiedene Einträge", () => {
  const picked = pickRandom(["a", "b", "c"], 2, () => 0);
  assert.deepEqual(picked, ["a", "b"]);
  assert.deepEqual(pickRandom(["a"], 2), ["a"]);
});

test("geschrumpfte Reihe: vorerst alter Stand, nach 2 Tagen gilt der neue", () => {
  const cached = { at: now - 7 * H, items: Array(100).fill(0) };
  assert.equal(suspiciousShrink(cached, [], now), true);
  assert.equal(suspiciousShrink(cached, Array(20).fill(0), now), true);
  assert.equal(suspiciousShrink(cached, Array(80).fill(0), now), false);
  assert.equal(suspiciousShrink({ at: now - 50 * H, items: Array(100).fill(0) }, [], now), false);
  assert.equal(suspiciousShrink({ at: now, items: Array(5).fill(0) }, [], now), false);
  assert.equal(suspiciousShrink(undefined, [], now), false);
});

test("Überwachung: meldet nach 8 Stunden ohne normalen Lauf, dann höchstens täglich", () => {
  let h, alarm;
  ({ health: h, alarm } = updateHealth(undefined, { good: true }, now));
  assert.equal(alarm, "");
  ({ health: h, alarm } = updateHealth(h, { good: false, problem: "X" }, now + 3 * H));
  assert.equal(alarm, "");
  ({ health: h, alarm } = updateHealth(h, { good: false, problem: "X" }, now + 9 * H));
  assert.match(alarm, /Seit 9 Stunden.*X/);
  ({ health: h, alarm } = updateHealth(h, { good: false, problem: "X" }, now + 10 * H));
  assert.equal(alarm, "");
  ({ health: h, alarm } = updateHealth(h, { good: false, problem: "X" }, now + 34 * H));
  assert.match(alarm, /Seit 34 Stunden/);
  ({ health: h, alarm } = updateHealth(h, { good: true }, now + 35 * H));
  assert.equal(alarm, "");
  assert.equal(h.alarmAt, undefined);
  assert.equal(h.problem, undefined);
  ({ health: h, alarm } = updateHealth(h, { good: false }, now + 44 * H));
  assert.match(alarm, /Limit/);
});

test("staleRows nennt Reihen, die seit über 2 Tagen nicht geladen wurden", () => {
  const rows = [{ id: "a", name: "Netflix", type: "movie" }, { id: "b", name: "Beliebt", type: "series" }, { id: "c", name: "Neu", type: "movie" }];
  const st = { a: { at: now - 60 * H }, b: { at: now - 2 * H } };
  assert.deepEqual(staleRows(rows, st, now), ["Netflix (Filme)"]);
});
