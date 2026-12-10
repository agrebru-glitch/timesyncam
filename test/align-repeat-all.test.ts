import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignByAudio } from '../src/core/align.ts';
import { runSync } from '../src/core/sync.ts';
import type { ClipMeta } from '../src/core/types.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { fakeAudio } from './sound.ts';

const opts = { searchSec: 30, maxAnchors: 8, isEnabled: () => true };

async function clockJumpCase(repeatedSound: boolean) {
  const truth = new Map<string, number>();
  const sound = new Map<string, number>();
  const mk = (real: number, dur: number, clockError: number, heardAt = real) => {
    const c = clip({ start: Math.floor(real + clockError), durationSec: dur, recordedSec: dur });
    truth.set(c.id, real);
    sound.set(c.id, heardAt);
    return c;
  };
  const a1 = mk(T16 + 10.3, 300, 5.4);
  // В обоих сценариях итоговая ошибка часов отличается от остальных клипов камеры на 61 с.
  // У ложного клипа звук взят на 61 с позже; у настоящего часы переведены на 61 с, а звук стоит верно.
  // Ложный клип короткий: одного окна недостаточно, чтобы отменить часы камеры. Настоящий перевод
  // проверяем на длинной записи, где независимые окна по всей общей части действительно это доказывают.
  const moved = repeatedSound
    ? mk(T16 + 400.6, 33, 5.4, T16 + 461.6)
    : mk(T16 + 400.6, 240, -55.4);
  Object.assign(moved, { name: repeatedSound ? 'LIE.MP4' : 'CLOCK_JUMP.MP4' });
  const a3 = mk(T16 + 500.2, 300, 5.4);
  const b1 = mk(T16 + 20.1, 280, -2.6);
  const b2 = mk(T16 + 520.4, 260, -2.6);
  const rec1 = Object.assign(clip({ start: T16, durationSec: 900, recordedSec: 900, hasVideo: false, rate: null, width: null, height: null }), { audioChannels: 2 });
  const rec2 = Object.assign(clip({ start: T16, durationSec: 900, recordedSec: 900, hasVideo: false, rate: null, width: null, height: null }), { audioChannels: 2 });
  for (const rec of [rec1, rec2]) {
    truth.set(rec.id, T16);
    sound.set(rec.id, T16);
  }
  const cams = [camera('A', [a1, moved, a3]), camera('B', [b1, b2]), camera('Рекордер 1', [rec1]), camera('Рекордер 2', [rec2])];
  const result = await alignByAudio(cams, runSync(cams), fakeAudio(sound), opts);
  const final = runSync(cams, result.corrections);
  const at = (c: ClipMeta) => final.placements.find((p) => p.clipId === c.id)!.start;
  const err = (c: ClipMeta) => at(c) - at(rec1) - (truth.get(c.id)! - T16);
  for (const c of [a1, a3, b1, b2, rec2]) assert.ok(Math.abs(err(c)) < 0.005, `${c.name}: ${(err(c) * 1000).toFixed(1)} мс`);
  return { result, moved, err };
}

test('Повтор звука, который подтверждают два рекордера, не уводит клип мимо без пометки', async () => {
  const { result, moved, err } = await clockJumpCase(true);
  assert.ok(Math.abs(err(moved)) < 1.5 || result.unsure?.[moved.id], `повтор увёл клип на ${err(moved).toFixed(2)} с без пометки`);
});

test('Настоящий скачок часов камеры на 61 с сохраняет место по звуку даже при двух рекордерах', async () => {
  const { result, moved, err } = await clockJumpCase(false);
  assert.ok(Math.abs(err(moved)) < 0.005, `настоящий клип сдвинут на ${(err(moved) * 1000).toFixed(1)} мс`);
  assert.ok(!result.unsure?.[moved.id], 'настоящий клип не должен оставаться без сверки');
});
