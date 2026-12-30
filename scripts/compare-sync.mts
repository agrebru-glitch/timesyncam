// node scripts/compare-sync.mts manifest.json
// Пути относительно manifest.json. Каждую метку задаёт пара клипов, без привязки к началу проекта.
// { "baseline":"b4.json", "candidate":"new.json", "history":["old.json"],
//   "checks":[{"clipId":"a","refId":"b","offsetSec":1.25,"toleranceSec":0.04}] }
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { strict as assert } from 'node:assert';

type Point = { clipId: string; start: number };
type Check = { clipId: string; refId: string; offsetSec: number; toleranceSec: number };
type Manifest = { baseline: string; candidate: string; history: string[]; checks: Check[] };

export function compare(before: Point[], after: Point[], checks: Check[]) {
  const index = (list: Point[]) => {
    const m = new Map<string, number>();
    for (const p of list) {
      assert(p.clipId && Number.isFinite(p.start) && !m.has(p.clipId), 'Некорректная или повторная позиция');
      m.set(p.clipId, p.start);
    }
    return m;
  };
  const b = index(before), a = index(after);
  assert.deepEqual(new Set(b.keys()), new Set(a.keys()), 'Состав клипов изменился');
  assert(checks.length > 0, 'Нет независимых ориентиров');
  const better: string[] = [], worse: string[] = [];
  const seen = new Set<string>();
  const errors = checks.map(c => {
    const key = JSON.stringify([c.clipId, c.refId].sort());
    assert(!seen.has(key) && c.clipId !== c.refId && a.has(c.clipId) && a.has(c.refId), 'Пара повторяется или отсутствует');
    seen.add(key);
    assert(Number.isFinite(c.offsetSec) && Number.isFinite(c.toleranceSec) && c.toleranceSec >= 0);
    const error = (m: Map<string, number>) => Math.abs(m.get(c.clipId)! - m.get(c.refId)! - c.offsetSec);
    const delta = error(a) - error(b);
    if (delta > c.toleranceSec + 1e-6) worse.push(c.clipId);
    if (delta < -c.toleranceSec - 1e-6) better.push(c.clipId);
    return error(a);
  }).sort((x,y) => x-y);
  const mid = Math.floor(errors.length / 2);
  return { clips: a.size, checks: checks.length, better, worse,
    medianMs: Math.round(500 * (errors[mid] + errors[errors.length - mid - 1])),
    maxMs: Math.round(1000 * errors[errors.length - 1]) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = resolve(process.argv[2]);
  const m: Manifest = JSON.parse(readFileSync(file, 'utf8'));
  const load = (name: string): Point[] => {
    const data = JSON.parse(readFileSync(resolve(dirname(file), name), 'utf8'));
    return data.now?.placements ?? data.placements;
  };
  const candidate = load(m.candidate);
  for (const name of [m.baseline, ...m.history]) {
    const result = compare(load(name), candidate, m.checks);
    console.log(JSON.stringify({ against: name, ...result }));
    if (name === m.baseline && result.worse.length) process.exitCode = 1;
  }
}
