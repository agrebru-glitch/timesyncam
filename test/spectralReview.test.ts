import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conflicts, repeatedPassage, reviewClip, spectralMatch, waveformSupport } from '../src/core/spectralReview.ts';
import type { ReviewClip, ReadSpectrum } from '../src/core/spectralReview.ts';
import type { ClipMeta } from '../src/core/types.ts';

function signal(seconds: number, seed: number) {
  let x = seed;
  return Float32Array.from({ length: seconds * 8000 }, () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296 - .5;
  });
}
const track = signal(50, 5);
const source = track.slice(8 * 8000, 20 * 8000);
const clip = (id: string, start: number, durationSec: number): ReviewClip => ({
  clip: { id, durationSec } as ClipMeta, cameraId: id, start,
});
const target = clip('A', 7.5, 12);
const ref = clip('B', 0, 50);
const read: ReadSpectrum = async (c, t, n) => {
  const x = c.id === 'A' ? source : track;
  const start = Math.round(t * 8000);
  return x.slice(start, start + Math.round(n * 8000));
};

test('Спектр восстанавливает известные сдвиги обоих знаков при постороннем шуме', () => {
  const noise = signal(12, 193);
  const x = source.map((v, i) => v * .6 + noise[i] * .4);
  for (const delta of [.49, -.81, .335]) {
    const m = spectralMatch(x, track, 8 - delta);
    assert.ok(m && m.votes.length >= 4);
    assert.ok(m.votes.every(v => v.score > 0 && v.score <= 1));
    assert.ok(Math.abs(m.shift - delta) <= .011);
  }
});
test('Спектр отвергает тишину, чужую запись, совпадение одной половины и скачок', () => {
  const x = source.slice();
  x.set(signal(6, 789), 48000);
  for (const y of [source.slice(0, 40000), signal(12, 123), new Float32Array(96000), x]) {
    assert.equal(spectralMatch(y, track, 7), null);
  }
  x.set(track.subarray(15 * 8000, 21 * 8000), 48000);
  assert.equal(spectralMatch(x, track, 7), null);
});
test('Повтор за пределами узкого поиска отменяет даже сильный локальный результат', async () => {
  assert.equal(repeatedPassage(track, 8, 12), false);
  const repeat = track.slice();
  repeat.set(source, 32 * 8000);
  assert.equal(repeatedPassage(repeat, 8, 12), true);
  const result = await reviewClip(target, [ref], async (c,t,n) =>
    c.id === 'A' ? source : repeat.slice(Math.round(t * 8000), Math.round((t+n)*8000)), () => false);
  assert.equal(result, null);
});
test('Конфликт опор или уже правильная позиция блокируют сдвиг', async () => {
  assert.equal(await reviewClip(target, [ref, clip('C', .4, 50)], read, () => false), null);
  assert.equal(await reviewClip({ ...target, start: 8 }, [ref], read, () => false), null);
  const p = await reviewClip(target, [ref], read, () => false);
  assert.ok(p && Math.abs(p.shift - .5) < .02);
  const next = clip('A', 19.8, 4);
  assert.equal(conflicts(p, [target, next], []), true);
  next.start = 20.25;
  assert.equal(conflicts(p, [target, next], []), false);
  assert.equal(conflicts(p, [target, next], [{ ...p, target: next, shift: -.45 }]), true);
});
test('Нет данных, неподходящая длина или отмена не создают поправку', async () => {
  let calls = 0;
  const fetch: ReadSpectrum = async (...args) => { calls++; return read(...args); };
  assert.equal(await reviewClip(target, [ref], fetch, () => calls > 0), null);
  assert.equal(calls, 1);
  assert.equal(await reviewClip(clip('A', 8, 5.99), [ref], fetch, () => false), null);
  assert.equal(calls, 1);
  assert.equal(await reviewClip(target, [ref], async () => null, () => false), null);
});

test('Противофаза скрывает основной звук в моносумме, конфликт каналов блокирует сдвиг', async () => {
  const stereo = { ...target, clip: { ...target.clip, audioChannels: 2 } };
  const fetch: ReadSpectrum = async (c, t, n, pair) => {
    const mono = (await read(c, t, n))!;
    if (!pair) return c.id === 'A' ? mono.map(x => x * .15) : mono;
    const out = new Float32Array(2 * mono.length);
    for (let i = 0; i < mono.length; i++) {
      const main = track[60000 + i];
      out[2*i] = main + .15 * mono[i];
      out[2*i+1] = -main + .15 * mono[i];
    }
    return out;
  };
  assert.ok(await reviewClip(target, [ref], fetch, () => false));
  assert.equal(await reviewClip(stereo, [ref], fetch, () => false), null);
  assert.equal(await reviewClip(stereo, [ref], read, () => false), null);
});

test('Повтор через час в отпечатке опоры исключает локальное совпадение в обоих направлениях', async () => {
  const { bandFeatures, FEAT_RATE } = await import('../src/core/audioFeatures.ts');
  const { distantRepeat } = await import('../src/core/spectralReview.ts');
  const { feat } = bandFeatures(track, 8000);
  const frames = 3650 * FEAT_RATE;
  const f = { ...feat, frames, data: new Float32Array(frames * feat.bands) };
  f.data.set(feat.data);
  const long = { ...clip('B', 0, 3650), fingerprints: [f] };
  const fetch: ReadSpectrum = async (c,t,n) => {
    const data = (await read(c,t,n))!;
    const padded = new Float32Array(Math.round(n*8000));
    padded.set(data);
    return padded;
  };
  assert.ok(await reviewClip(target, [long], fetch, () => false));
  f.data.set(feat.data, 3600 * FEAT_RATE * feat.bands);
  assert.equal(await reviewClip(target, [long], fetch, () => false), null);
  assert.equal(distantRepeat(f, 3608, 12, () => false), true);
  assert.equal(distantRepeat(f, 8, 12, () => true), true);
});

test('Короткий клип требует четыре независимых совпадения с одним сдвигом', async () => {
  for (const n of [6, 6.01, 7.2, 8.53, 9.59, 9.6]) {
    const x = source.slice(0, Math.round(n * 8000));
    const match = await reviewClip(clip('A', 7.5, n), [ref], read, () => false);
    assert.ok(match && Math.abs(match.shift - .5) < .011, String(n));
    assert.equal(match.votes.length, 4);
    if (n < 9.6) assert.ok(match.wave && match.wave.length >= 2);
    const broken = x.slice();
    broken.set(signal(3, 92).subarray(0, Math.ceil(x.length / 4)), 0);
    assert.equal(spectralMatch(broken, track, 7.5), null);
  }
  assert.equal(spectralMatch(source.slice(0, 47999), track, 7.5), null);
  assert.equal(await reviewClip(clip('A', 7.5, 9.6), [ref], async (c,t,n) =>
    c.id === 'A' ? source.slice(0, 76799) : read(c,t,n), () => false), null);
});

test('Короткий повтор, разные сдвиги и одиночный общий звук не дают подсказки', () => {
  const x = source.slice(0, 48000);
  const duplicate = track.slice();
  duplicate.set(x, 30 * 8000);
  assert.equal(repeatedPassage(duplicate, 8, 6), true);
  const split = x.slice();
  split.set(track.subarray(12 * 8000, 15 * 8000), 24000);
  assert.equal(spectralMatch(split, track, 7.5), null);
  const isolated = signal(6, 99);
  isolated.set(x.subarray(12000, 24000), 12000);
  assert.equal(spectralMatch(isolated, track, 7.5), null);
});

test('Проверка волны независимо отвергает неверный лаг, одну половину и отмену', () => {
  const x = source.slice(0, 48000);
  assert.ok(waveformSupport(x, track, 7.5, .5, () => false));
  assert.equal(waveformSupport(x, track, 7.5, .25, () => false), null);
  assert.equal(waveformSupport(x, track, 7.5, .5, () => true), null);
  x.fill(0, 24000);
  assert.equal(waveformSupport(x, track, 7.5, .5, () => false), null);
});
