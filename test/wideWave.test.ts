import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recheckWave } from '../src/core/wideWave.ts';
import { refineClips } from '../src/core/refine.ts';
import { runSync } from '../src/core/sync.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { rng } from './sound.ts';
import { FEAT_RATE } from '../src/core/audioFeatures.ts';

const sr = 8000, duration = 24;
function noise(seed: number) {
  const rand = rng(seed);
  return Float32Array.from({ length: sr * duration }, () => rand() - .5);
}
function delay(x: Float32Array, sec: number) {
  const offset = Math.round(sec * sr);
  return x.map((_, i) => x[i - offset] ?? 0);
}
function source(channels = 1) {
  return {
    clip: clip({ start: T16, durationSec: duration, recordedSec: duration, audioChannels: channels }),
    start0: T16, length: duration, channel: channels - 1,
  };
}
const x = noise(10), y = delay(x, .375);
const a = source(), b = source();
const check = (first: Float32Array, second: Float32Array | null) =>
  recheckWave(a, b, async c => c === a.clip ? first : second, () => false);

test('Повторная сверка по волне сохраняет знак при перестановке, учитывает шум и другой канал', async () => {
  const noisy = noise(11).map((v, i) => y[i] * .6 + v * .25);
  for (const [first, second, lag] of [[x, noisy, .375], [noisy, x, -.375]] as const) {
    const hit = await check(first, second);
    assert.ok(hit && Math.abs(hit.mid - lag) < .001);
  }
  const stereo = source(2);
  const hit = await recheckWave(a, stereo, async (c, _, __, two) => {
    if (c === a.clip) return x;
    assert.ok(two);
    return Float32Array.from({ length: 2 * x.length }, (_, i) => (i % 2 ? y : x)[i >> 1]);
  }, () => false);
  assert.ok(hit && Math.abs(hit.mid - .375) < .001);
});

test('При повторах, двух равных пиках, смене сдвига, тишине и чужой записи поправки нет', async () => {
  const loop = x.map((_, i) => x[i % (4 * sr)]);
  const other = delay(x, -.12);
  for (const [first, second] of [
    [loop, delay(loop, .25)], [x, y.map((v, i) => v + other[i])],
    [x, y.map((v, i) => i < 17 * sr ? v : other[i])],
    [x, new Float32Array(x.length)], [x, noise(13)], [x, delay(x, .99)],
  ]) assert.equal(await check(first, second), null);
});

test('Отмена, недоступная дорожка и обрезанное чтение прерывают повторную сверку', async () => {
  let calls = 0;
  assert.equal(await recheckWave(a, b, async () => { calls++; return x; }, () => true), null);
  assert.equal(calls, 0);
  assert.equal(await check(x, null), null);
  assert.equal(await check(x, y.subarray(0, y.length / 2)), null);
  let stop = false;
  assert.equal(await recheckWave(a, b, async c => { stop = true; return c === a.clip ? x : y; }, () => stop), null);
});

test('Уточнение меняет только принятую свободную пару без опор и сохраняет отметку при большом сдвиге', async () => {
  const cameras = [camera('A', [a.clip]), camera('B', [b.clip])];
  const frames = duration * FEAT_RATE;
  const feat = { frames, bands: 12, data: new Float32Array(frames * 12) };
  const feats = new Map([a, b].map(s => [s.clip.id, { feat, peakDb: -6, channel: 0 }]));
  for (const mode of ['none', 'fixed', 'exact', 'soft', 'small', 'large']) {
    let reads = 0;
    const result = await refineClips({
      cameras, coarse: runSync(cameras), corrections: {}, feats, log: () => {},
      fixedClips: new Set(mode === 'fixed' ? [a.clip.id] : []),
      exactClips: new Set(mode === 'exact' ? [b.clip.id] : []),
      softClips: mode === 'soft' ? new Map([[a.clip.id, .04]]) : undefined,
      isEnabled: () => true, samples: async () => null,
      roughPairs: mode === 'none' ? [] : [[a.clip.id, b.clip.id]],
      spectral: async c => {
        reads++;
        return c === a.clip ? x : mode === 'small' ? delay(x, .01) : y;
      },
    });
    assert.equal(reads, mode === 'small' || mode === 'large' ? 2 : 0);
    const diff = (result.corrections[b.clip.id] ?? 0) - (result.corrections[a.clip.id] ?? 0);
    if (mode === 'large') {
      assert.ok(Math.abs(diff + .375) < .001);
      assert.ok(result.rough.has(a.clip.id) && result.rough.has(b.clip.id));
    } else assert.equal(diff, 0);
  }
});
