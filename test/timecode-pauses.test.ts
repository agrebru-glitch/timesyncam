import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignByAudio, timecodeSteps } from '../src/core/align.ts';
import { runSync } from '../src/core/sync.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { fakeAudio } from './sound.ts';

const options = { searchSec: 30, maxAnchors: 8, isEnabled: () => true };

for (const scenario of [
  { title: 'длинная пауза без сбоя', offsets: [0, 0, 0] },
  { title: 'одиночный ложный пик между двумя паузами', offsets: [0, 0, 0], silent: [3, 5], falsePeak: 4 },
  { title: 'сдвиг назад и возврат после второй паузы', offsets: [0, -0.4, 0] },
  { title: 'нет звука на первом клипе после скачка', offsets: [0, -0.4, 0], silent: [3] },
  { title: 'нет звука перед возвратом к исходному времени', offsets: [0, 0.38, 0], silent: [5] },
  { title: 'камера опережает в начале и конце', offsets: [0.4, 0, 0.4] },
  { title: 'два скачка разного знака', offsets: [0, 0.32, -0.16] },
  { title: 'сдвиг на кадр внутри цепочки без звука', offsets: [0, 0.04, 0], silent: [3, 5] },
  { title: 'сдвиг назад на кадр внутри цепочки без звука', offsets: [0, -0.04, 0], silent: [3, 5] },
  { title: 'паузы и два немых клипа без сдвига', offsets: [0, 0, 0], silent: [3, 5] },
]) {
  test('Тайм-код: ' + scenario.title, async () => {
    const reference = clip({ start: T16, durationSec: 540, recordedSec: 540 });
    const truth = new Map([[reference.id, T16]]);
    const shots = [20, 55, 90, 200, 235, 270, 385, 420, 455].map((at, i) => {
      const offset = scenario.offsets[Math.floor(i / 3)];
      const shot = clip({ start: T16 + at, tcSeconds: 10000 + at + offset, durationSec: 28, recordedSec: 28 });
      truth.set(shot.id, T16 + at);
      return shot;
    });
    const cameras = [camera('Камера', shots), camera('Опора', [reference])];
    const sound = new Map(truth);
    if (scenario.falsePeak !== undefined) {
      const id = shots[scenario.falsePeak].id;
      sound.set(id, truth.get(id)! + 0.4);
    }
    const silent = new Set(scenario.silent?.map((i) => shots[i].id));
    const result = await alignByAudio(cameras, runSync(cameras), fakeAudio(sound, silent), options);
    const final = runSync(cameras, result.corrections);
    const starts = new Map(final.placements.map((p) => [p.clipId, p.start]));
    assert.equal(starts.size, truth.size);
    const origin = starts.get(reference.id)!;
    for (const shot of shots) {
      const error = (starts.get(shot.id)! - origin) - (truth.get(shot.id)! - T16);
      assert.ok(Math.abs(error) < 0.005, `${shot.name}: ${error * 1000} мс`);
    }
    for (const i of scenario.silent ?? []) {
      const id = shots[i].id;
      assert.ok(result.unsure?.[id] || result.alone?.includes(id), 'Нет собственного звука для проверки');
    }
    const warnings = result.issues.filter((i) => i.title.includes('тайм-код сбивался') || i.title.includes('поправка тайм-кода'));
    assert.equal(warnings.length > 0, scenario.offsets.some((v) => v !== 0));
  });
}

test('Границы поправок: постоянное смещение, плавный ход и возврат к нулю', () => {
  assert.deepEqual(timecodeSteps([0.4, 0.4, 0.4]), []);
  assert.deepEqual(timecodeSteps([0, 0.02, 0.04, 0.06, 0.08, 0.1, 0.12]), []);
  const steps = timecodeSteps([0.408, 0.408, 0, 0, 0.393, 0.393]);
  assert.deepEqual(steps, [{ index: 2, delta: -0.408 }, { index: 4, delta: 0.393 }]);
  assert.ok(Math.abs(timecodeSteps([0.303, -0.152])[0].delta + 0.455) < 1e-9);
});

test('После общей паузы две камеры сохраняют взаимное положение и отмечают неопределённость группы', async () => {
  const truth = new Map<string, number>();
  function shot(at: number, durationSec: number, offset = 0) {
    const c = clip({ start: T16 + at, tcSeconds: 11000 + at + offset, durationSec, recordedSec: durationSec });
    truth.set(c.id, T16 + at);
    return c;
  }
  const a = [shot(0, 125), shot(290, 95)];
  const b = [shot(10, 95, 0.04), shot(300, 78)];
  const extra = shot(5, 93);
  const cameras = [camera('A', a), camera('B', b), camera('C', [extra])];
  const result = await alignByAudio(cameras, runSync(cameras), fakeAudio(truth), options);
  const final = runSync(cameras, result.corrections);
  const start = new Map(final.placements.map((p) => [p.clipId, p.start]));
  for (const [left, right] of [[a[0], b[0]], [a[0], extra], [a[1], b[1]]]) {
    const error = (start.get(right.id)! - start.get(left.id)!) - (truth.get(right.id)! - truth.get(left.id)!);
    assert.ok(Math.abs(error) < 0.005, String(error));
  }
  for (const c of [a[1], b[1]]) {
    assert.ok(result.unsure?.[c.id], 'Нет независимой опоры после паузы');
  }
});

test('Несколько клипов без звука с обеих сторон не подтверждают границу скачка', async () => {
  const ref = clip({ start: T16, durationSec: 540, recordedSec: 540 });
  const truth = new Map([[ref.id, T16]]);
  const shots = [20, 55, 90, 200, 235, 270, 385, 420, 455].map((at, i) => {
    const tcSeconds = 10000 + at + (i >= 3 && i <= 5 ? 0.04 : 0);
    const c = clip({ start: T16 + at, tcSeconds, durationSec: 28, recordedSec: 28 });
    truth.set(c.id, T16 + at);
    return c;
  });
  const silent = new Set([2, 3, 5, 6].map((i) => shots[i].id));
  const cameras = [camera('Камера', shots), camera('Опора', [ref])];
  const result = await alignByAudio(cameras, runSync(cameras), fakeAudio(truth, silent), options);
  const final = runSync(cameras, result.corrections);
  const start = new Map(final.placements.map((p) => [p.clipId, p.start]));
  for (const [i, shot] of shots.entries()) {
    const error = (start.get(shot.id)! - start.get(ref.id)!) - (truth.get(shot.id)! - T16);
    if (i < 2 || i > 6) assert.ok(Math.abs(error) < 0.005);
    else assert.ok(result.unsure?.[shot.id], 'Граница внутри немой серии неизвестна');
  }
});
