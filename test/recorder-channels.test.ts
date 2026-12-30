import { test } from 'node:test';
import assert from 'node:assert/strict';
import { camera, clip, T16 } from './fixtures.ts';
import { alignByAudio } from '../src/core/align.ts';
import { runSync } from '../src/core/sync.ts';
import { heardCameras, type AudioPiece } from '../src/core/audioSync.ts';
import { numericChannels, simultaneousAudio } from '../src/core/recorderChannels.ts';

// Независимые атаки в частотных полосах. Один шаг отпечатка равен 10 мс.
function sound(seed: number, frames = 6000) {
  const data = new Float32Array(frames * 12);
  for (let i = 0; i < frames * 12; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    if (seed % 40 === 0) data[i] = 2 + (seed >>> 28);
  }
  return { frames, bands: 12, data };
}

function take(name: string, offset: number) {
  return clip({ name, path: 'X:/rec/' + name, hasVideo: false, rate: null, frames: null, width: null, height: null,
    durationSec: 60, recordedSec: 60, audioChannels: 1, audioSampleRate: 48000,
    clock: { epochSec: T16 + offset, precisionSec: 3, source: 'file', tzOffsetMin: null } });
}

const piece = (seed: number): AudioPiece => ({ feat: sound(seed), peakDb: -6, channel: 0 });

test('Пара настоящих каналов без меток собирается и без камеры, исходные данные не изменяются', async () => {
  const a = take('take_1.wav', 0), b = take('take_2.wav', 21);
  const cams = [camera('Запись', [b, a])];
  const before = structuredClone(cams);
  const coarse = runSync(cams);
  assert.ok(coarse.issues.some(i => i.severity === 'error'));
  let reads = 0;
  const audio = await alignByAudio(cams, coarse, {
    features: async () => { reads++; return piece(7); },
    samples: async () => null,
  }, { searchSec: 30, maxAnchors: 8, isEnabled: () => true });
  assert.equal(reads, 2);
  assert.equal(audio.channelPairs?.length, 1);
  const out = runSync(cams, audio.corrections, heardCameras(audio), audio.channelPairs);
  assert.equal(out.placements.length, 2);
  assert.equal(out.placements[0].start, out.placements[1].start);
  assert.notEqual(out.placements[0].lane, out.placements[1].lane);
  assert.ok(!out.issues.some(i => i.severity === 'error'));
  assert.deepEqual(cams, before);
  assert.deepEqual(runSync(cams).placements, coarse.placements);
});

test('Одинаковые длины, тишина, один общий участок и разные части съёмки не дают подтверждения', () => {
  const a = sound(7), b = sound(4);
  assert.equal(simultaneousAudio(a, b), false);
  b.data.set(a.data.subarray(0, 12000));
  assert.equal(simultaneousAudio(a, b), false);
  b.data.fill(0);
  assert.equal(simultaneousAudio(b, b), false);
  assert.equal(simultaneousAudio(sound(1, 1500), sound(1, 1500)), false);
});

test('Один и тот же десятисекундный цикл не считается несколькими подтверждениями', () => {
  const a = sound(48);
  for (let i = 1; i < 6; i++) a.data.copyWithin(i * 12000, 0, 12000);
  assert.equal(simultaneousAudio(a, a), false);
});

test('Устойчивое смещение и единственный противоречащий участок запрещают жёсткую связь', () => {
  const a = sound(93);
  for (const shift of [1, 2, 40, 100]) {
    const b = sound(93);
    b.data.copyWithin(shift * 12, 0);
    assert.ok(!simultaneousAudio(a, b));
    assert.ok(!simultaneousAudio(b, a));
  }
  const b = sound(93);
  b.data.copyWithin(24000 + 24 * 12, 24000, 36000 - 24 * 12);
  assert.equal(simultaneousAudio(a, b), false);
});

test('Проверка по звуку ограничена парой монофайлов одного дубля без собственной метки', () => {
  const a = take('take-01.wav', 0), b = take('take-02.wav', 1);
  const got = new Map([[a.id, piece(57)], [b.id, piece(57)]]);
  const check = (files: typeof a[]) => numericChannels([camera('Rec', files)], got).length;
  assert.equal(check([a, b]), 1);
  assert.equal(check([a, b, take('take-03.wav', 2)]), 0);
  assert.equal(check([a, { ...b, audioChannels: 2 }]), 0);
  assert.equal(check([a, { ...b, audioSampleRate: 44100 }]), 0);
  assert.equal(check([a, { ...b, durationSec: 59.999 }]), 0);
  assert.equal(check([a, { ...b, name: 'other-02.wav' }]), 0);
  assert.equal(check([a, { ...b, clock: { ...b.clock!, epochSec: T16 + 60 } }]), 0);
  assert.equal(check([a, { ...b, clock: { ...b.clock!, source: 'container' } }]), 0);
  got.delete(b.id);
  assert.equal(check([a, b]), 0);
});
