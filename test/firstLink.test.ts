import { test } from 'node:test';
import assert from 'node:assert/strict';
import { competingEdge, firstLinks, type LinkSource } from '../src/core/firstLink.ts';
import { alignByAudio } from '../src/core/align.ts';
import { runSync } from '../src/core/sync.ts';
import { bandFeatures } from '../src/core/audioFeatures.ts';
import type { AudioFetch } from '../src/core/audioSync.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { rng } from './sound.ts';

const sr = 8000, at = 17319;
function noise(n: number, seed: number) {
  const rand = rng(seed);
  return Float32Array.from({ length: n * sr }, () => rand() - .5);
}
function src(n: number, channel = 0): LinkSource {
  return { clip: clip({ durationSec: n, recordedSec: n, start: T16, frames: n * 25, audioChannels: channel + 1 }), start: T16, channel };
}
const a = src(22), b = src(6);
const x = noise(22, 303), y = x.slice(at, at + 6 * sr);
const run = (ref: Float32Array, short: Float32Array, t = b) =>
  firstLinks([t], [a], async c => c === a.clip ? ref : short, () => false);

test('Оба края дают время начала клипа и ромбы только в общем звуке', async () => {
  const raw = noise(40, 310);
  const ref = raw.slice(9 * sr, 31 * sr);
  for (const shift of [-20113, 18 * sr + 733]) {
    const target = raw.slice(9 * sr + shift, 15 * sr + shift);
    const read = async (c: LinkSource['clip']) => c === a.clip ? ref : target;
    assert.deepEqual(await firstLinks([b], [a], read, () => false), []);
    const [hit] = await firstLinks([b], [a], read, () => false, true);
    assert.ok(hit && Math.abs(hit.start - a.start - shift / sr) < .001);
    assert.ok(hit.hits.length >= 4);
    for (const h of hit.hits) {
      assert.ok(h.at > 0 && h.at < 6);
      assert.ok(hit.start + h.at > a.start && hit.start + h.at < a.start + 22);
    }
    assert.deepEqual(await firstLinks([b], [a, src(22)], read, () => false, true), []);
  }
});

test('Отказ при слишком коротком общем звуке и двух одинаковых фрагментах на краях', async () => {
  const z = noise(9, 311), t = src(9);
  for (const n of [2.8, 5]) {
    const ref = x.slice();
    ref.set(z.subarray(0, n * sr), ref.length - n * sr);
    if (n === 5) ref.set(z.subarray(0, n * sr));
    const result = await firstLinks([t], [a], async c => c === a.clip ? ref : z, () => false, true);
    assert.deepEqual(result, []);
  }
});

test('Частичный повтор у обоих краёв оспаривает даже точное полное вхождение', async () => {
  const z = noise(9, 318), t = src(9), n = 4 * sr + 317;
  for (const left of [true, false]) {
    const ref = x.slice();
    ref.set(z, 6 * sr + 99);
    const part = left ? z.slice(-n) : z.slice(0, n);
    ref.set(part.map(v => -.18 * v), left ? 0 : ref.length - n);
    const read = async (c: LinkSource['clip']) => c === a.clip ? ref : z;
    assert.equal((await firstLinks([t], [a], read, () => false)).length, 1);
    assert.deepEqual(await firstLinks([t], [a], read, () => false, true), []);
  }
});

test('Для третьей камеры нужны две разные опоры с согласованным временем на краю', async () => {
  const c = src(22), target = src(14);
  const common = noise(28, 917);
  const low = common.map((_, i) => {
    let sum = 0;
    for (let j = 0; j < 7; j++) sum += common[i + j] ?? 0;
    return sum / 7;
  });
  const ref = low.slice(0, 22 * sr);
  const other = noise(22, 918).map((v, i) => ref[i] + v * .26);
  const tail = low.slice(14 * sr);
  const check = (second: Float32Array, start = c.start, reverse = false, stop = () => false) => {
    const bases = [a, { ...c, start }];
    return firstLinks([target], reverse ? bases.reverse() : bases,
      async k => k === a.clip ? ref : k === c.clip ? second : tail, stop, false, true);
  };
  for (const reverse of [false, true]) {
    const [hit] = await check(other, c.start, reverse);
    assert.ok(hit && Math.abs(hit.start - c.start - 14) < .001);
    assert.ok(hit.hits.every(h => h.at >= 0 && h.at <= 8));
  }
  assert.deepEqual(await check(ref), []);
  assert.deepEqual(await check(ref.map(v => -.4 * v)), []);
  assert.deepEqual(await check(noise(22, 919)), []);
  assert.deepEqual(await check(other, c.start + .05), []);
  assert.deepEqual(await check(other, c.start, false, () => true), []);
});

test('Предупреждение о другом совпадении учитывает знак и порядок камер', () => {
  const ref = noise(20, 313);
  const cut = noise(14, 314);
  cut.set(ref.subarray(14 * sr));
  const features = (z: Float32Array) => bandFeatures(z, sr).feat;
  const u = features(ref), v = features(cut);
  assert.equal(competingEdge(u, v, 14), false);
  assert.equal(competingEdge(v, u, -14), false);
  assert.equal(competingEdge(u, v, 2), true);
  assert.equal(competingEdge(v, u, -2), true);
  assert.equal(competingEdge(u, features(noise(14, 315)), 2), false);
  const silent = ref.slice();
  silent.fill(0, 14 * sr, 17 * sr);
  cut.set(silent.subarray(14 * sr));
  assert.equal(competingEdge(features(silent), features(cut), 2), true);
});

test('Две длинные записи без опор совпадают только концом и началом, при перестановке позиция сохраняется', async () => {
  const other = src(16), offset = 16 * sr + 99;
  const z = noise(16, 317);
  z.set(x.subarray(offset));
  const ref = camera('A', [a.clip]), target = camera('B', [other.clip]);
  const audio: AudioFetch = {
    features: async c => ({ feat: bandFeatures(c === a.clip ? x : z, sr).feat, channel: 0, peakDb: -6 }),
    samples: async () => null,
    spectral: async c => c === a.clip ? x : z,
  };
  const opts = { searchSec: 30, maxAnchors: 8, isEnabled: () => true };
  for (const cams of [[ref, target], [target, ref]]) {
    const r = await alignByAudio(cams, runSync(cams), audio, opts);
    assert.ok(Math.abs(r.corrections[other.clip.id] - offset / sr) < .001);
    assert.equal(r.corrections[a.clip.id] ?? 0, 0);
    assert.equal(r.unsure?.[other.clip.id], 'rough');
    assert.ok(r.cameras.every(c => c.anchors.length >= 4));
  }
});

test('Первая связь находит границы и уточняет сдвиг между шагами спектра по волне', async () => {
  for (const i of [0, at, x.length - 4 * sr]) {
    const z = noise(4, 201).map((w, j) => x[i + j] * .6 + w * .04);
    const [hit] = await run(x, z, src(4));
    assert.ok(hit && Math.abs(hit.start - T16 - i / sr) < .001);
    assert.ok(hit.hits.length >= 3);
  }
  const stereo = new Float32Array(y.length * 2);
  y.forEach((v, i) => { stereo[2 * i + 1] = v; });
  assert.equal((await run(x, stereo, src(6, 1))).length, 1);
});

test('Отказ при тихой копии вне сетки, разных записях, тишине и противоречии опор', async () => {
  const dup = x.slice();
  dup.set(noise(6, 202).map((w, i) => y[i] * .22 + w * .008), 13 * sr + 34);
  assert.deepEqual(await run(dup, y), []);
  // Слабый инвертированный повтор под другим звуком, корреляция около −0.45.
  dup.set(noise(6, 203).map((w, i) => w * .1 - y[i] * .05), 12 * sr + 79);
  assert.deepEqual(await run(dup, y), []);
  assert.deepEqual(await run(x, noise(6, 203)), []);
  assert.deepEqual(await run(x, new Float32Array(y.length)), []);
  assert.deepEqual(await run(x.map(v => v * .0001), y), []);
  const c = { ...src(22), start: T16 + 1 };
  for (const refs of [[a, c], [c, a]]) {
    assert.deepEqual(await firstLinks([b], refs, async t => t === b.clip ? y : x, () => false), []);
  }
});

test('Отмена, неполное чтение и лимиты не оставляют случайную первую опору', async () => {
  let reads = 0;
  const read = async () => { reads++; return x; };
  for (const refs of [[src(121)], [src(100), src(90), src(80)], Array(9).fill(a)]) {
    assert.deepEqual(await firstLinks([b], refs, read, () => false), []);
  }
  assert.deepEqual(await firstLinks(Array(13).fill(b), [a], read, () => false), []);
  assert.deepEqual(await firstLinks([b], [a], read, () => true), []);
  assert.equal(reads, 0);
  assert.deepEqual(await run(x.subarray(sr), y), []);
  assert.deepEqual(await run(x, y.subarray(sr), src(3)), []);
  assert.deepEqual(await firstLinks([b], [a, src(22)], async c => c === a.clip ? x : c === b.clip ? y : null, () => false), []);
});

test('Камера без соседей получает только приблизительную привязку, ручные позиции сохраняются', async () => {
  const ref = camera('A', [a.clip]), target = camera('B', [b.clip]);
  const audio: AudioFetch = {
    features: async c => ({ feat: bandFeatures(c === a.clip ? x : y, sr).feat, channel: 0, peakDb: -6 }),
    samples: async () => null,
    spectral: async c => c === a.clip ? x : y,
  };
  const opts = { searchSec: 30, maxAnchors: 8, isEnabled: () => true };
  for (const cams of [[ref, target], [target, ref]]) {
    const r = await alignByAudio(cams, runSync(cams), audio, opts);
    assert.ok(Math.abs(r.corrections[b.clip.id] - at / sr) < .001);
    assert.equal(r.corrections[a.clip.id] ?? 0, 0);
    assert.equal(r.unsure?.[b.clip.id], 'rough');
    assert.ok(r.cameras.every(c => c.anchors.length >= 3));
  }
  for (const extra of [{ isEnabled: (id: string) => id !== 'B' }, { pre: { [b.clip.id]: 0 } }, { fixed: new Set(['B']) }, {}]) {
    const cams = [ref, Object.keys(extra).length ? target : { ...target, manualShiftSec: 3 }];
    const r = await alignByAudio(cams, runSync(cams), audio, { ...opts, ...extra });
    assert.ok(!r.log?.some(l => l.includes('Первая связь')));
    assert.equal(r.corrections[b.clip.id] ?? 0, 0);
  }
});
