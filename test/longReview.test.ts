import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BandEnergy, FEAT_RATE, FINE_SR, gccPhat, gccPhatBands } from '../src/core/audioFeatures.ts';
import { reviewLong, type LongSource } from '../src/core/longReview.ts';
import type { AudioFetch } from '../src/core/audioSync.ts';
import { clip, T16 } from './fixtures.ts';
import { rng } from './sound.ts';

// Единственный общий фрагмент внутри двух длинных файлов.
// Сетка отпечатков 10 мс, реальное смещение не кратно шагу.
// Звук проверочных окон генерируем отдельно от данных для поиска.
function scene(direction = 1) {
  const count = 132 * FEAT_RATE, bands = 12;
  const source = (id: string, seed: number): LongSource => {
    const random = rng(seed);
    const data = Float32Array.from({ length: count * bands }, () => random() - .5);
    return {
      clip: clip({ id, durationSec: 132, recordedSec: 132, audioChannels: 1 }),
      start: T16, cameraId: id,
      audio: { channel: 0, peakDb: -4, feat: { frames: count, bands, data } },
    };
  };
  const t = source('target', 51), r = source('ref', 52);
  const x = t.audio.feat.data, y = r.audio.feat.data;
  const insert = (sec: number, lag: number) => {
    const start = sec * FEAT_RATE;
    y.set(x.subarray(start * bands, (start + 32 * FEAT_RATE) * bands), (start + lag) * bands);
  };
  insert(40, direction * 37);
  const truth = direction * .373;
  const reads: number[] = [];
  const samples: AudioFetch['samples'] = async (c, a, n) => {
    if (c === t.clip) reads.push(a);
    const start = Math.round((a - (c === r.clip ? truth : 0)) * FINE_SR);
    return Float32Array.from({ length: Math.round(n * FINE_SR) }, (_, k) => {
      let i = k + start;
      i = Math.imul(i ^ (i >>> 16), 0x85ebca6b);
      return Math.imul(i ^ (i >>> 13), 0xc2b2ae35) / 2 ** 32;
    });
  };
  const check = (refs = [r], read = samples, abort = () => false, current = false) =>
    reviewLong(t, refs, { samples: read, features: async () => null }, abort, () => {}, current);
  return { t, r, insert, truth, reads, check, samples };
}

test('Для подтверждения позиции нужна волна в начале, середине и конце одной пары', async () => {
  const s = scene(0);
  const verify = () => s.check([s.r], s.samples, () => false, true);
  assert.equal(await verify(), null);
  s.insert(8, 0);
  assert.equal(await verify(), null);
  s.insert(96, 0);
  assert.equal(await s.check(), null);
  const p = await verify();
  assert.ok(p && p.shift === 0 && p.wave && p.wave.length >= 3);
  // Единственный отчётливый сдвиг на полсекунды между двумя группами.
  const i = 81 * FEAT_RATE * 12;
  s.r.audio.feat.data.set(s.t.audio.feat.data.slice(i, i + 6 * FEAT_RATE * 12), i + FEAT_RATE * 6);
  assert.equal(await verify(), null);
});

test('Совместная обработка двух полос совпадает с двумя независимыми расчётами', () => {
  const random = rng(329);
  const a = Float32Array.from({ length: 3309 }, () => random() - .5);
  const b = new Float32Array(4001);
  b.set(a, 395);
  const bands = [[200, 3600], [4300, 9600]] as const;
  const pair = gccPhatBands(a, b, FINE_SR, 340, ...bands);
  assert.ok(pair);
  assert.deepEqual(pair, bands.map(band => gccPhat(a, b, FINE_SR, 340, 340, 340, 1, band)));
});

test('При расхождении каналов каждый сохраняет общий пик и неполное окно', () => {
  const random = rng(62);
  const data = (n: number) => Float32Array.from({ length: n }, () => random() - .5);
  const prefix = data(4137);
  prefix[1] = .9;
  const l = new BandEnergy(16000, 1);
  l.push(prefix);
  const r = l.fork();
  for (const stream of [l, r]) {
    const tail = data(6531);
    stream.push(tail);
    const independent = new BandEnergy(16000);
    independent.push(Float32Array.from([...prefix, ...tail]));
    assert.equal(stream.peak, independent.peak);
    assert.equal(stream.frames, independent.frames);
    assert.deepEqual(stream.energy(), independent.energy());
  }
});

test('Общий отрывок в длинной записи проверяется на другом звуке в обоих направлениях', async () => {
  for (const sign of [-1, 1]) {
    const { check, truth, reads } = scene(sign);
    const m = await check();
    assert.ok(m && m.wave && m.wave.length >= 3);
    assert.ok(Math.abs(m.shift - truth) < .0001);
    assert.ok(reads.length <= 8);
    for (const at of reads) {
      assert.ok(m.votes.every(v => at >= v.at + 2 || at + 2 <= v.at - 2));
    }
  }
});

test('Противоречие между участками и повтор другой громкости исключают предложение', async () => {
  const mixed = scene();
  mixed.insert(80, -46);
  assert.equal(await mixed.check(), null);
  assert.equal(mixed.reads.length, 0);
  for (const target of [true, false]) {
    const s = scene();
    const data = (target ? s.t : s.r).audio.feat.data;
    const start = (40 * FEAT_RATE + (target ? 0 : 37)) * 12;
    data.set(data.slice(start, start + 32 * FEAT_RATE * 12).map(v => v * .55), 84 * FEAT_RATE * 12);
    assert.equal(await s.check(), null);
  }
});

test('Две копии по два подтверждения не дают четырёх независимых окон', async () => {
  const s = scene();
  const copy = { ...s.r, cameraId: 'copy', clip: { ...s.r.clip, id: 'copy' } };
  const partial: AudioFetch['samples'] = (c, a, d, ch) => c !== s.t.clip && a > 58
    ? Promise.resolve(new Float32Array(Math.round(d * FINE_SR)))
    : s.samples(c === copy.clip ? s.r.clip : c, a, d, ch);
  assert.equal(await s.check([s.r, copy], partial), null);
  assert.ok(s.reads.length > 4);
});

test('Отмена, потеря доступа и совпадение только по отпечатку не двигают клип', async () => {
  const s = scene();
  assert.equal(await s.check([], s.samples), null);
  assert.equal(await s.check([s.r], s.samples, () => true), null);
  assert.equal(s.reads.length, 0);
  assert.equal(await s.check([s.r], s.samples, () => s.reads.length > 0), null);
  assert.equal(s.reads.length, 1);
  assert.equal(await s.check([s.r], async () => null), null);
  const noise = rng(617);
  assert.equal(await s.check([s.r], async (_, __, d) =>
    Float32Array.from({ length: Math.round(d * FINE_SR) }, () => noise() - .5)), null);
});

test('Почти пустая верхняя полоса не подтверждает совпадение сигнала внизу', () => {
  const low = Float32Array.from({ length: FINE_SR }, (_, i) =>
    Math.sin(2 * Math.PI * i * 375 / FINE_SR) * Math.sin(Math.PI * i / FINE_SR) ** 2);
  assert.equal(gccPhat(low, low, FINE_SR, 0, 100, 100, 1, [4300, 9600]), null);
});
