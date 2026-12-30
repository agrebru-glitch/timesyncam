import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refineClips, type RefineInput } from '../src/core/refine.ts';
import { runSync } from '../src/core/sync.ts';
import { bandFeatures, FEAT_SR, FINE_SR } from '../src/core/audioFeatures.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { BURSTS, record } from './sound.ts';

async function scene(mode: 'switch' | 'repeat' | 'gap' | 'clean', ppm = 0) {
  const rate = 1 + ppm / 1e6;
  const durationSec = 300;
  const shot = clip({ start: T16, durationSec, recordedSec: durationSec });
  const mic = clip({ start: T16, durationSec, recordedSec: durationSec, hasVideo: false, audioChannels: 2 });
  const cameras = [camera('Камера', [shot]), camera('Звук', [mic])];
  const before = BURSTS.filter((b) => b.t < T16 + 150);
  const after = BURSTS.filter((b) => b.t >= T16 + 150);
  const main = mode === 'clean' ? BURSTS : mode === 'gap'
    ? BURSTS.filter((b) => Math.abs(b.t - T16 - 112.5) > 5)
    : before;
  const alt = mode === 'repeat' ? after.map((b) => ({ ...b, t: b.t + 0.1 })) : after;
  const feature = (bursts: typeof BURSTS, seed: number, clockRate: number) =>
    bandFeatures(record(T16, durationSec, FEAT_SR, 0.6, seed, { bursts, rate: clockRate }), FEAT_SR).feat;
  const reads: { at: number; ch: number }[] = [];
  const result = await refineClips({
    cameras, coarse: runSync(cameras), corrections: {},
    feats: new Map([
      [shot.id, { feat: feature(BURSTS, 11, 1), channel: 0, peakDb: -3 }],
      [mic.id, { feat: feature(main, 31, rate), channel: 0, peakDb: -3,
        alt: mode === 'switch' || mode === 'repeat' ? { feat: feature(alt, 51, rate), channel: 1 } : undefined }],
    ]),
    samples: async (c, start, duration, ch) => {
      if (c === mic) reads.push({ at: start + duration / 2, ch });
      return record(T16 + start * (c === mic ? rate : 1), duration, FINE_SR, 0.6, c === mic ? 31 : 11, { rate: c === mic ? rate : 1, bursts: c !== mic ? BURSTS : ch ? alt : main });
    },
    isEnabled: () => true, exactClips: new Set(), fixedClips: new Set(), log: () => {},
  });
  // Опора не растягивается. Поправка рекордера рассчитана на середину файла.
  const error = result.corrections[mic.id] - result.corrections[shot.id] - durationSec * ppm / 2e6;
  assert.ok(Math.abs(error) < 0.005, String(error));
  return { reads, drift: result.drift[0], points: result.points.filter((p) => p.fine && p.clipId === shot.id) };
}

test('Повторная сверка использует только полные измерения той же пары без повторного голосования', async () => {
  const durationSec = 93;
  const a = clip({ start: T16, durationSec, recordedSec: durationSec });
  const b = clip({ start: T16, durationSec, recordedSec: durationSec });
  const cameras = [camera('A', [a]), camera('B', [b])];
  const feat = bandFeatures(record(T16, durationSec, FEAT_SR, .7, 23), FEAT_SR).feat;
  const coarse = runSync(cameras);
  let version = 1, reads = 0, missing = false;
  const cache: NonNullable<RefineInput['fineCache']> = {
    key: async (c, s, d, ch) => JSON.stringify([c.id, s, d, ch, c === a ? version : 0]),
    peaks: new Map(),
  };
  const run = (cached: boolean) => refineClips({
    cameras, coarse, corrections: {}, fineCache: cached ? cache : undefined,
    feats: new Map([a, b].map(c => [c.id, { feat, peakDb: -6, channel: 0 }])),
    samples: async (c, s, d) => {
      reads++;
      if (missing && c === a) return null;
      return record(T16 + s, d, FINE_SR, .7, c === a ? 11 : 31);
    },
    isEnabled: () => true, exactClips: new Set(), fixedClips: new Set(), log: () => {},
  });
  const expected = await run(false);
  assert.ok(expected.points.some(p => p.fine));
  const cost = reads;
  assert.deepEqual(await run(true), expected);
  assert.equal(reads, 2 * cost);
  assert.deepEqual(await run(true), expected);
  assert.equal(reads, 2 * cost);
  version++;
  missing = true;
  assert.ok(!(await run(true)).points.some(p => p.fine));
  assert.equal(reads, 3 * cost);
  missing = false;
  assert.deepEqual(await run(true), expected);
  assert.equal(reads, 4 * cost);
});

test('Внутри одной пары общий звук переходит на другой канал', async () => {
  const { reads, points } = await scene('switch');
  assert.ok(reads.some((r) => r.at < 145 && r.ch === 0));
  assert.ok(reads.some((r) => r.at > 155 && r.ch === 1));
  assert.ok(points.some((p) => p.at > T16 + 155));
});

test('Запоздалый повтор на запасном канале не меняет место', async () => {
  const { reads } = await scene('repeat');
  assert.ok(reads.length && reads.every((r) => r.ch === 0));
});

test('При провале звука используем соседний фрагмент без дополнительных чтений', async () => {
  const clean = await scene('clean');
  const gap = await scene('gap');
  assert.equal(gap.reads.length, clean.reads.length);
  assert.ok(clean.reads.some((r) => Math.abs(r.at - 112.5) < 1));
  assert.ok(!gap.reads.some((r) => Math.abs(r.at - 112.5) < 1));
  assert.ok(gap.points.length >= clean.points.length);
});

for (const ppm of [-80, 135]) {
  test(`Смена канала и уход часов рекордера на ${ppm} ppm`, async () => {
    const { drift, points, reads } = await scene('switch', ppm);
    assert.ok(Math.abs(drift.ppm - ppm) < 10, String(drift.ppm));
    assert.equal(drift.apply, Math.abs(ppm) > 100);
    assert.equal(points.length, reads.length);
  });
}
