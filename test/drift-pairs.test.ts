import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clockLinks, compareClocks, conflictingCopies } from '../src/core/driftPairs.ts';
import { driftView } from '../src/core/driftExport.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { alignByAudio } from '../src/core/align.ts';
import { BURSTS, fakeAudio } from './sound.ts';
import { runSync } from '../src/core/sync.ts';

const points = (a = 'A', b = 'B', slope = 0, delay = 0) =>
  [10, 105, 200, 320, 430, 590].map(x => ({ a, b, x, y: x + delay + slope * (x - 300) }));
const track = (ppm: number) => ({ start: T16, duration: 600, ratio: 1 + ppm * 1e-6 });
const positions = ['A', 'B', 'C'].map(clipId => ({ clipId, start: T16, end: T16 + 600 }));
const copy = (clipId: string, ppm = 50) => ({ clipId, ratio: track(ppm).ratio });

test('Один звук не даёт лишних голосов, в том числе при перестановке микрофонов', () => {
  const p = points();
  const reverse = p.map(({ a, b, x, y }) => ({ a: b, b: a, x: y, y: x })).reverse();
  assert.deepEqual(clockLinks([...p, ...reverse], 8), clockLinks(p, 8));
  assert.deepEqual(clockLinks([p[0], p[1], p[2], ...reverse.slice(3)], 8), []);
  assert.deepEqual(clockLinks(p.map((r, i) => ({ ...r, x: 10 + i, y: 10 + i })), 8), []);
  assert.deepEqual(clockLinks(points('A', 'A'), 8), []);
});

test('Скачок или чередование прямого звука и эха не подтверждают равномерный дрейф', () => {
  for (const delta of [[0, 0, 0, .024, .024, .024], [0, .03, 0, .03, 0, .03]]) {
    assert.deepEqual(clockLinks(points().map((p, i) => ({ ...p, y: p.y + delta[i] })), 8), []);
  }
});

const changingDelay = (a = 'A', b = 'B') =>
  points(a, b).map((p, i) => ({ ...p, y: p.y + [0, .002, -.002, .002, -.002, 0][i] }));

test('При смене источника защита сохраняет общую поправку, но не допускает распада пары', () => {
  const ps = changingDelay();
  const links = clockLinks(ps, 8);
  assert.equal(links[0].events?.length, 6);
  assert.deepEqual(clockLinks(ps.map(({ a, b, x, y }) => ({ a: b, b: a, x: y, y: x })).reverse(), 8), links);
  for (const sign of [-1, 1]) {
    const both = [copy('A', sign * 100), copy('B', sign * 102)];
    assert.equal(conflictingCopies(links, positions, both).size, 0);
    for (const only of both) {
      const conflict = conflictingCopies(links, positions, [only]).get(only.clipId);
      assert.ok(conflict && conflict.beforeMs < 2.01 && conflict.afterMs > 28);
      assert.ok((conflict.worsenedEvents ?? 0) >= 2);
      assert.equal(conflict.afterPpm, undefined);
    }
  }
});

test('При ненадёжном темпе одного ухудшившегося события или одного края записи недостаточно', () => {
  const ps = changingDelay();
  const [link] = clockLinks(ps, 8);
  const one = compareClocks(link, { ...track(50), duration: 640 }, track(0));
  assert.equal(one.worsenedEvents, 0);
  // Центр первой записи в 350 с. Порог пересечёт лишь самое раннее событие.
  const edge = compareClocks(link, { ...track(60), duration: 700 }, track(0));
  assert.equal(edge.worsenedEvents, 1);
  assert.equal(edge.conflict, false);
  assert.equal(compareClocks(link, { ...track(100), start: T16 + .012 }, track(0)).conflict, false);
  assert.deepEqual(clockLinks(ps.slice(0, 3), 8), []);
  assert.deepEqual(clockLinks([ps[0], ps[1], ps[2], ps[5]], 8), []);
});

test('Отказ WAV передаётся между точными связями и совпадениями с меняющейся задержкой', () => {
  const links = clockLinks([...points(), ...changingDelay('B', 'C')], 8);
  const copies = [copy('A', 100), copy('B', 100), copy('C', 100)];
  assert.equal(conflictingCopies(links, positions, copies).size, 0);
  for (const order of [links, [...links].reverse()]) {
    const bad = conflictingCopies(order, positions, copies.slice(0, 2));
    assert.equal(bad.get('A')?.peer, 'B');
    assert.equal(bad.get('B')?.peer, 'C');
  }
});

test('При постоянной акустической задержке защищаем одинаковый темп и допускаем общую поправку', () => {
  const [link] = clockLinks(points('A', 'B', 0, .007), 8);
  assert.ok(Math.abs(link.slope) < 1e-10);
  assert.equal(compareClocks(link, track(20), track(20)).conflict, false);
  assert.equal(compareClocks(link, track(20), track(24)).conflict, true);
  assert.equal(compareClocks(link, track(20), track(20.1)).conflict, false);
});

test('Разные скорости корректируются совместно, ошибочная поправка одной дорожки не отменяет полезную', () => {
  const a = track(50), b = track(-15);
  const [link] = clockLinks(points('A', 'B', a.ratio / b.ratio - 1), 8);
  const fixed = compareClocks(link, a, b);
  assert.equal(fixed.conflict, false);
  assert.ok(fixed.afterMs < .001);
  assert.ok(compareClocks(link, b, a).conflict);
  const bad = conflictingCopies([link], positions, [copy('A', 50), copy('B', 150)]);
  assert.deepEqual([...bad.keys()], ['B']);
});

test('Одинаковые скорости не гарантируют совпадения, если центры записей разные', () => {
  const [link] = clockLinks(points().slice(0, 5), 8);
  const different = { ...track(100), duration: 450 };
  const r = compareClocks(link, track(100), different);
  assert.ok(r.conflict);
  assert.ok(Math.abs(r.afterMs - 7.5) < .001);
});

test('Отказ третьего рекордера распространяется по цепочке, результат независим от порядка дорожек', () => {
  const links = clockLinks([...points(), ...points('B', 'C')], 8);
  const all = [copy('A'), copy('B'), copy('C')];
  assert.equal(conflictingCopies(links, positions, all).size, 0);
  for (const order of [links, [...links].reverse()]) {
    const blocked = conflictingCopies(order, positions, all.slice(0, 2));
    assert.equal(blocked.get('A')?.peer, 'B');
    assert.equal(blocked.get('B')?.peer, 'C');
  }
});

test('Ручной сдвиг опоры не оставляет связанную дорожку с односторонней поправкой', () => {
  const cams = ['A', 'B', 'C'].map(id => camera(id, [clip({ id, start: T16, durationSec: 600, recordedSec: 600, hasVideo: false })]));
  const sync = runSync(cams);
  const audio = { cameras: [], corrections: {}, issues: [], clockLinks: clockLinks(points(), 8),
    driftReview: ['A', 'B'].map(clipId => ({ ...copy(clipId), ok: true, start: T16, checked: 6,
      residualMs: .1, outPath: clipId + '.wav', durationSec: 600.03,
      refs: clipId === 'A' ? [{ clipId: 'C', start: T16 }] : [] })) };
  assert.equal(driftView(cams, sync, audio, true).active.length, 2);
  const moved = { ...sync, placements: sync.placements.map(p => p.clipId === 'C' ? { ...p, start: T16 + .01 } : p) };
  assert.equal(driftView(cams, moved, audio, true).active.length, 0);
  assert.equal(driftView(cams, sync, audio, false).sync, sync);
});

async function measuredClocks(dense: boolean) {
  const cams = ['A', 'B', 'C'].map(id => camera(id, [clip({
    id, start: T16, durationSec: 480, recordedSec: 480, hasVideo: id === 'A',
  })]));
  const truth = new Map(cams.map(c => [c.clips[0].id, T16]));
  const rates = new Map([['B', 1.00008], ['C', 1.00008]]);
  const bursts = dense ? BURSTS.map(b => ({ ...b, t: T16 + (b.t - T16) / 4 })) : BURSTS;
  const samples = fakeAudio(truth, new Set(), bursts, rates);
  const audio = await alignByAudio(cams, runSync(cams), samples, {
    searchSec: 30, maxAnchors: 8, isEnabled: () => true,
  });
  const links = audio.clockLinks ?? [];
  const pair = links.find(l => l.a === 'B' && l.b === 'C');
  assert.ok(pair && Math.abs(pair.slope * 1e6) < 2);
  const copies = audio.drift!.filter(d => d.apply).map(d => copy(d.cameraId, d.ppm));
  const sync = runSync(cams, audio.corrections);
  assert.equal(copies.length, 2);
  assert.equal(conflictingCopies(links, sync.placements, copies).size, 0);
  for (const one of copies) assert.equal(conflictingCopies(links, sync.placements, [one]).size, 1);
  return { links, copies, sync };
}

test('Редкие хлопки. Записи рекордеров совпадают, но связь с камерой недостаточно устойчива для запрета', async () => {
  const { links, copies } = await measuredClocks(false);
  for (const c of copies) assert.ok(Math.abs(c.ratio - 1.00008) < 2e-6);
  assert.equal(links.length, 1);
});

test('Частые хлопки. Кроме двух рекордеров защищаем прямые совпадения с камерой', async () => {
  const { links, sync } = await measuredClocks(true);
  const cameras = links.filter(l => l.a === 'A');
  assert.equal(cameras.length, 2);
  for (const link of cameras) assert.ok(Math.abs(link.slope * 1e6 + 80) < 2);
  const wrong = conflictingCopies(links, sync.placements, [copy('B', -80), copy('C', -80)]);
  assert.equal(wrong.get('B')?.peer, 'A');
  assert.equal(wrong.get('C')?.peer, 'A');
});
