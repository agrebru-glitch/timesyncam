import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignByAudio, pairRiskLimit } from '../src/core/align.ts';
import { bandFeatures, FEAT_SR } from '../src/core/audioFeatures.ts';
import { runSync } from '../src/core/sync.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { record } from './sound.ts';

test('Слабые совпадения делят общий бюджет случайности между всеми парами съёмки', () => {
  assert.equal(pairRiskLimit(0), 0.01);
  assert.equal(pairRiskLimit(1), 0.01);
  const small = pairRiskLimit(21);
  const large = pairRiskLimit(3563);
  assert.ok(Math.abs(small * 21 - 0.01) < 1e-15);
  assert.ok(Math.abs(large * 3563 - 0.01) < 1e-15);
  // Реальная связь TDV6281: на маленькой съёмке такая вероятность допустима,
  // а среди тысяч пар она должна уйти во второй проход или в пометку.
  assert.ok(4.9e-6 < small);
  assert.ok(4.9e-6 > large);
  assert.ok(large < 2.81e-6 && large > 2.8e-6);
});

// Две короткие записи с разным шумом. Нет точных часов и нет подсказок от соседей.
// Истинное положение задаёт генератор, сравниваем разность позиций после раскладки.
for (const [seed, gain, duration, offset, expected, from, otherDuration] of [
  [35, 0.22, 45, 4, 4, T16],
  [2, 0.04, 45, 4, null, T16],
  [152, 0.22, 68, 120, null, T16],
  // Общий пик подтверждают обе половины записи, в том числе при трёх коротких окнах.
  [14, 0.10, 45, 4, 4, T16],
  [259, 0.17, 30, 6.25, 6.25, T16],
  // При ещё более слабом сигнале лучший пик указывает на другой момент.
  [13, 0.085, 45, 4, null, T16],
  // По 6 из 13 окон в каждом направлении. У обеих половин один и тот же максимум.
  [293, 0.10, 78, 6.25, 6.25, T16],
  // Разные моменты записи. В обоих направлениях за ложный сдвиг голосуют 5 из 11 окон.
  [334, 0.195, 63, 180, null, T16 + 600],
  // Сдвиг находится между двумя отсчётами отпечатка. Не округлять до проверки половин.
  [566, 0.115, 67, 2.875, 2.875, T16 + 1200, 64],
] as const) {
  test(`Короткие окна в обоих порядках камер, ${duration} с, сигнал ${gain} — ${expected === null ? 'отклоняем ложный пик' : 'восстанавливаем сдвиг'}`, async () => {
    const cameras = ['A', 'B'].map((name, i) => {
      const length = i === 0 ? duration : otherDuration ?? duration;
      return camera(name, [clip({ start: T16, durationSec: length, recordedSec: length, audioChannels: 1 })]);
    });
    const pieces = new Map(cameras.map((c, i) => {
      const sound = record(from + i * offset, c.clips[0].durationSec, FEAT_SR, gain, seed * 2 + i);
      return [c.clips[0].id, { feat: bandFeatures(sound, FEAT_SR).feat, channel: 0, peakDb: -12 }];
    }));
    for (const order of [cameras, [...cameras].reverse()]) {
      const result = await alignByAudio(order, runSync(order), {
        features: async (c) => pieces.get(c.id) ?? null,
        samples: async () => null,
      }, { searchSec: 30, maxAnchors: 8, isEnabled: () => true });
      const final = runSync(order, result.corrections);
      const [a, b] = cameras.map((c) => final.placements.find((p) => p.clipId === c.clips[0].id)!.start);
      if (expected === null) {
        assert.ok(!result.cameras.some((c) => c.status === 'applied'));
        assert.equal(b - a, 0);
      } else {
        assert.ok(Math.abs(b - a - expected) < 0.005, `сдвиг ${b - a}`);
      }
    }
  });
}
