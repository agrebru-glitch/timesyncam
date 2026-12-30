import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignByAudio } from '../src/core/align.ts';
import { runSync } from '../src/core/sync.ts';
import { FEAT_RATE, FINE_SR, sliceFeatures } from '../src/core/audioFeatures.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { rng } from './sound.ts';

async function scene(mode: string, shift = 1.37, duration = 24, truth = 90 + shift) {
  const rand = rng(712);
  const noise = (seconds: number) => ({
    frames: seconds * FEAT_RATE, bands: 12,
    data: Float32Array.from({ length: seconds * FEAT_RATE * 12 }, () => rand() < 0.1 ? 3 : -1 / 3),
  });
  const make = (at: number, durationSec: number) => clip({ start: T16 + at, durationSec, recordedSec: durationSec, frames: durationSec * 25 });
  const ref = make(0, 150);
  const anchor = make(10, 48);
  const target = make(90, duration);
  const track = noise(150);
  const part = (at: number, duration: number) => sliceFeatures(track, Math.round(at * FEAT_RATE), duration * FEAT_RATE);
  if (mode === 'repeat') {
    // Одинаковая трёхсекундная фраза в двух местах внутри диапазона поиска.
    const frame = (t: number) => Math.round(t * FEAT_RATE) * track.bands;
    track.data.copyWithin(frame(87), frame(90 + shift), frame(90 + shift + duration));
  }
  // Истинный дубль вне поля, в поле копия. Повторяем и отпечаток, и исходную волну.
  const duplicate = mode === 'band-copy' || mode === 'distant' || mode === 'partial' || mode === 'intro';
  const copied = mode === 'partial' || mode === 'intro' ? duration / 2 : duration;
  if (mode === 'intro') {
    const frame = (t: number) => Math.round(t * FEAT_RATE) * track.bands;
    track.data.copyWithin(frame(120), frame(truth), frame(truth + copied));
  } else if (duplicate) {
    const frame = (t: number) => Math.round(t * FEAT_RATE) * track.bands;
    track.data.copyWithin(frame(90 + shift), frame(truth), frame(truth + copied));
  }
  const other = part(truth, duration);
  const unrelated = noise(duration);
  for (let i = 0; i < other.data.length; i++) {
    const t = i / (12 * FEAT_RATE);
    if (mode === 'noise' || (mode === 'ends' && t >= 5 && t < duration - 5)) other.data[i] = unrelated.data[i];
  }
  // Один из четырёх участков содержит громкий посторонний звук.
  // Ослабляем совпадение в отпечатке и в исходной волне независимо.
  if (mode.startsWith('band-')) other.data.set(unrelated.data.subarray(0, Math.floor(other.data.length * 0.24)));
  const main = mode === 'conflict' ? part(90 - shift, duration) : noise(duration);
  const cams = [camera('ref', [ref]), camera('cam', mode === 'isolated' ? [target] : [anchor, target])];
  if (mode === 'reverse') cams.reverse();
  const r = await alignByAudio(cams, runSync(cams), {
    features: async c => ({
      feat: c === ref ? track : c === anchor ? part(10, 48) : main, peakDb: -3, channel: 0,
      alt: c === target ? { feat: other, channel: 1 } : undefined,
    }),
    samples: async (c, start, len, channel) => {
      if (mode === 'missing' || (mode === 'one-wave' && c === target && start > 0)) return null;
      const offset = c === target ? (channel === 1 && mode !== 'wrong-wave' ? truth : 70) : c === anchor ? 10 : 0;
      const at = Math.round((offset + start) * FINE_SR);
      // Детерминированная широкополосная запись, независимо от отпечатка и границ чтения.
      const out = new Float32Array(Math.round(len * FINE_SR));
      const begin = Math.round((mode === 'intro' ? 120 : 90 + shift) * FINE_SR);
      const delta = Math.round(truth * FINE_SR) - begin;
      for (let i = 0; i < out.length; i++) {
        const sample = at + i;
        const copy = duplicate && c === ref && sample >= begin && sample < begin + copied * FINE_SR;
        const outside = mode.startsWith('band-') && c === target &&
          (mode === 'band-wrong' || start + i / FINE_SR < duration * 0.24);
        let v = Math.imul(outside ? sample + 1234567 : copy ? sample + delta : sample, 0x45d9f3b);
        v = Math.imul(v ^ (v >>> 16), 0x45d9f3b);
        out[i] = (v ^ (v >>> 16)) / 2147483648;
      }
      return out;
    },
  }, { isEnabled: () => true, searchSec: 30, maxAnchors: 8 });
  const final = runSync(cams, r.corrections);
  const at = (id: string) => final.placements.find(p => p.clipId === id)!.start;
  if (mode !== 'isolated') assert.ok(Math.abs(at(anchor.id) - at(ref.id) - 10) < 0.01);
  return { pos: at(target.id) - at(ref.id), reason: r.unsure?.[target.id], log: (r.log ?? []).filter(l => /итог|проход|короткая запись/.test(l)).join(' | ') };
}

for (const [mode, shift, duration] of [
  ['ok', 1.37, 24], ['reverse', -1.26, 24], ['ok', -0.83, 11], ['ok', 1.37, 5.2], ['ok', 0.73, 3],
] as const) {
  test(`Запасной канал и независимая волна, ${duration} с, сдвиг ${shift} с`, async () => {
    const r = await scene(mode, shift, duration);
    assert.ok(Math.abs(r.pos - 90 - shift) < 0.01, JSON.stringify(r));
    assert.match(r.log, /подтверждена волной/);
    assert.notEqual(r.reason, 'neighbours');
    assert.notEqual(r.reason, 'not-found');
  });
}

for (const [mode, duration] of [
  ['noise', 24], ['ends', 24], ['conflict', 8], ['isolated', 8], ['missing', 8],
  ['wrong-wave', 8], ['one-wave', 8], ['repeat', 3], ['noise', 3], ['ok', 2.9],
] as const) {
  test(`Без подтверждения позиция сохраняется, ${mode}, ${duration} с`, async () => {
    const r = await scene(mode, 1.37, duration);
    assert.ok(Math.abs(r.pos - 90) < 0.01, JSON.stringify(r));
    assert.doesNotMatch(r.log, /подтверждена волной/);
    assert.ok(r.reason, JSON.stringify(r));
  });
}

for (const shift of [0, 0.02, 4.85, 7.83]) {
  test(`Без сдвига при совпадении с часами или пике у границы поля, ${shift} с`, async () => {
    const r = await scene('ok', shift, 8);
    assert.ok(Math.abs(r.pos - 90) < 0.01, JSON.stringify(r));
    assert.doesNotMatch(r.log, /подтверждена волной/);
  });
}

for (const [truth, shift] of [[117, 1.37], [61, -1.26], [141, 2.45]] as const) {
  test(`Копия в узком поле не заменяет настоящий дубль на ${truth} с`, async () => {
    const unique = await scene('ok', shift, 8);
    assert.ok(Math.abs(unique.pos - 90 - shift) < 0.01, JSON.stringify(unique));
    const repeated = await scene('distant', shift, 8, truth);
    assert.ok(Math.abs(repeated.pos - 90) < 0.01, JSON.stringify(repeated));
    assert.ok(repeated.reason);
    assert.match(repeated.log, /нет однозначного пика по всей опоре/);
    assert.doesNotMatch(repeated.log, /подтверждена волной/);
  });
}

test('Одинаковое вступление и разное продолжение не запрещают верный перенос', async () => {
  const r = await scene('intro', 1.37, 8);
  assert.ok(Math.abs(r.pos - 91.37) < 0.01, JSON.stringify(r));
  assert.match(r.log, /подтверждена волной/);
});
test('Одного совпадающего вступления у ложной копии недостаточно', async () => {
  const r = await scene('partial', 1.37, 8, 120);
  assert.ok(Math.abs(r.pos - 90) < 0.01, JSON.stringify(r));
  assert.ok(r.reason);
});

test('Частотный поиск восстанавливает клип при помехе в начале', async () => {
  const r = await scene('band-match', 1.37, 8);
  assert.ok(Math.abs(r.pos - 91.37) < 0.01, JSON.stringify(r));
  assert.match(r.log, /частотными полосами/);
});

for (const mode of ['band-copy', 'band-wrong']) {
  test(`Частотный поиск не переносит клип, ${mode}`, async () => {
    const r = await scene(mode, 1.37, 8, mode === 'band-copy' ? 120 : 91.37);
    assert.ok(Math.abs(r.pos - 90) < 0.01 && r.reason, JSON.stringify(r));
    assert.doesNotMatch(r.log, /подтверждена волной/);
  });
}
