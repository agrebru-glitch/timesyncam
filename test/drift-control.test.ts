import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canVerify, copyStart, driftJobs, driftView, judgeCopy, judgeImprovement } from '../src/core/driftExport.ts';
import { clockLinks, conflictingCopies } from '../src/core/driftPairs.ts';
import { stretch } from '../src/core/resample.ts';
import { runSync } from '../src/core/sync.ts';
import { camera, clip, T16 } from './fixtures.ts';

test('Положение импульсов после коррекции совпадает с независимой шкалой отсчётов для обоих знаков дрейфа', () => {
  const rate = 48000;
  const duration = 4;
  const mic = clip({ id: 'mic', hasVideo: false, rate: null, frames: null, start: T16,
    durationSec: duration, recordedSec: duration });
  const [p] = runSync([camera('mic', [mic])]).placements;
  const samples = new Float32Array(rate * duration);
  const indices = [1507, 45167, 92601, 131117, 190017];
  for (const i of indices) samples[i] = 1;
  for (const ppm of [-200, 200]) {
    const ratio = 1 + ppm / 1e6;
    // Эталон задан частотой часов и привязкой середины. Ищем пики в готовом звуке.
    const expected = indices.map(i => i + (i - samples.length / 2) * ppm / 1e6);
    const error = (applied: number) => {
      const result = stretch(samples, 1, applied);
      const start = (copyStart(p, mic, applied) - p.start) * rate;
      return Math.max(...indices.map((index, k) => {
        let peak = index;
        for (let i = index - 100; i <= index + 100; i++) {
          if (Math.abs(result[i]) > Math.abs(result[peak])) peak = i;
        }
        assert.ok(Math.abs(result[peak]) > 0.5);
        return Math.abs(start + peak - expected[k]);
      }));
    };
    assert.ok(error(ratio) < 1);
    assert.ok(error(1 / ratio) > 30);
    assert.ok(error(ratio * ratio) > 15);
  }
});

test('Разные середины записей. Две поправки возвращают время события и сохраняют задержку микрофона', () => {
  // Независимый эталон — отсчёты АЦП с известной частотой и моменты включения.
  // Короткую запись делаем то в начале, то в конце длинной.
  for (const actualRate of [47996, 48004]) for (const late of [0, 370]) {
    const ratio = 48000 / actualRate;
    const tracks = [
      { id: 'long', start: 0, seconds: 850, delay: 0 },
      { id: 'short', start: late, seconds: 480, delay: .003 },
    ];
    const cams = tracks.map(t => {
      const durationSec = t.seconds * actualRate / 48000;
      return camera(t.id, [clip({ id: t.id, hasVideo: false, rate: null, frames: null,
        start: T16 + t.start, durationSec, recordedSec: durationSec })]);
    });
    const sync = runSync(cams);
    const at = (time: number, t: typeof tracks[number]) =>
      Math.round((time + t.delay - t.start) * actualRate) / 48000;
    const points = [30, 135, 320, 450].map(sec => ({
      a: 'long', b: 'short', x: at(late + sec, tracks[0]), y: at(late + sec, tracks[1]),
    }));
    const links = clockLinks(points, 8);
    assert.equal(links.length, 1);
    const driftReview = tracks.map(t => {
      const p = sync.placements.find(k => k.clipId === t.id)!;
      // Исходная расстановка по событию в середине собственного файла.
      p.start = T16 + t.start + t.seconds / 2 - at(t.start + t.seconds / 2 - t.delay, t);
      p.end = p.start + t.seconds * actualRate / 48000;
      return { clipId: t.id, ratio, start: p.start, refs: [], checked: 4, residualMs: 3,
        ok: true, outPath: t.id + '.wav', durationSec: t.seconds };
    });
    sync.start = Math.min(...sync.placements.map(p => p.start));
    sync.end = Math.max(...sync.placements.map(p => p.end));
    const audio = { cameras: [], issues: [], corrections: {}, driftReview, clockLinks: links };
    const corrected = driftView(cams, sync, audio, true);
    assert.equal(corrected.active.length, 2);
    for (const t of tracks) {
      const p = corrected.sync!.placements.find(k => k.clipId === t.id)!;
      for (const sec of [5, 240, 475]) {
        const event = late + sec;
        const output = p.start - T16 + at(event, t) * ratio;
        assert.ok(Math.abs(output - event - t.delay) < 1 / 48000);
      }
    }
    assert.equal(driftView(cams, sync, audio, false).sync, sync);
  }
});

test('Одинаковая разница между краями записи не отличает ход часов от скачка после паузы', () => {
  const ratio = 1.00008;
  const speed = 1 - 1 / ratio;
  const times = [60, 135, 240, 360, 465, 540];
  const sample = (t: number, before: number) => ({
    refId: 'camera', at: t - 4, before, lag: before - (t - 300) * speed,
  });
  for (const delay of [-.018, .018]) {
    const linear = times.map(t => sample(t, delay + (t - 300) * speed));
    const jump = times.map(t => sample(t, delay + (t < 300 ? -240 : 240) * speed));
    assert.deepEqual([jump[0], jump.at(-1)], [linear[0], linear.at(-1)]);
    assert.ok(judgeImprovement(linear, 600, ratio).ok);
    assert.equal(judgeImprovement(jump, 600, ratio).ok, false);
  }
});

test('Окна проверки обходят измерения темпа на шкале исходника и исправленной копии', () => {
  const ref = clip({ id: 'ref', start: T16, durationSec: 1000, recordedSec: 1000 });
  const mic = clip({ id: 'mic', start: T16 + 100, durationSec: 800, recordedSec: 800,
    hasVideo: false, rate: null, frames: null });
  const cameras = [camera('A', [ref]), camera('B', [mic])];
  const sync = runSync(cameras);
  const windows: [number, number][] = [[30, 50], [280, 302], [513, 535], [753, 769]];
  for (const ppm of [-500, 500]) {
    const [job] = driftJobs(cameras, sync, { cameras: [], issues: [], corrections: {}, drift: [{
      cameraId: 'B', ppm, apply: true, sigmaPpm: 1, points: 32, longestSec: 800,
      edgeErrorSec: 0.2, fitWindows: { mic: windows },
    }] });
    const len = job.checkSec!;
    assert.ok(canVerify(job.checks, job.durationSec!, len));
    for (const { at } of job.checks) {
      // Запас на поиск в секундах таймлинии. Переносим весь интервал вместе
      // с запасом в отсчёты исходника для каждого из двух чтений.
      const midpointShift = mic.durationSec * ppm / 2e6;
      const from = at - 0.25;
      const to = at + len + 0.25;
      for (const [lo, hi] of windows) {
        const separate = (a: number, b: number) => b <= lo + 1e-10 || a >= hi - 1e-10;
        assert.ok(separate(from - midpointShift, to - midpointShift));
        assert.ok(separate(from / job.ratio, to / job.ratio));
      }
    }
  }
});

test('При одинаковых краях записи плавное изменение скорости видно в середине', () => {
  for (const sign of [-1, 1]) {
    const ratio = 1 + sign * 60e-6;
    const points = (bend: number) => Array.from({ length: 10 }, (_, i) => {
      const t = 30 + i * 60;
      const x = (t - 300) / 300;
      const lag = sign * (0.006 + bend * (x * x - 0.9 ** 2));
      return { refId: 'cam', at: t - 4, before: lag + (t - 300) * (1 - 1 / ratio), lag };
    });
    const steady = points(0);
    const changing = points(0.016);
    assert.deepEqual([steady[0], steady.at(-1)], [changing[0], changing.at(-1)]);
    assert.ok(judgeImprovement(steady, 600, ratio, 8).ok);
    // Сам разброс ещё допустим. Причина отказа должна проявиться при проверке темпа.
    assert.ok(judgeCopy(changing).ok);
    assert.equal(judgeImprovement(changing, 600, ratio, 8).ok, false);
  }
});

test('Временная смена источника звука на двух камерах не подтверждает равномерный уход', () => {
  const ratio = 1.00007;
  const samples = (shift: number) => ['A', 'B'].flatMap((refId, index) =>
    Array.from({ length: 9 }, (_, i) => {
      const t = 60 * (i + 1);
      const lag = index * 0.003 + (t >= 200 && t < 400 ? shift : 0);
      return { refId, at: t - 4, before: lag + (t - 300) * (1 - 1 / ratio), lag };
    }));
  assert.ok(judgeImprovement(samples(0), 600, ratio, 8).ok);
  for (const shift of [-0.011, 0.011]) {
    const shifted = samples(shift);
    assert.ok(judgeCopy(shifted).ok);
    assert.equal(judgeImprovement(shifted, 600, ratio, 8).ok, false);
  }
});

test('Равномерное изменение пути звука похоже на дрейф, синхронный второй микрофон защищает пару', () => {
  const ratio = 1.00008;
  const points = [90, 210, 390, 510].map(t => ({
    refId: 'camera', at: t - 3, before: 0.009 + (t - 300) * (1 - 1 / ratio), lag: 0.009,
  }));
  assert.ok(judgeImprovement(points, 600, ratio, 6).ok);
  const links = clockLinks([10, 105, 200, 320, 430, 590].map(x => ({
    a: 'left', b: 'right', x, y: x + 0.003,
  })), 8);
  const positions = ['left', 'right'].map(clipId => ({ clipId, start: T16, end: T16 + 600 }));
  const blocked = conflictingCopies(links, positions, [{ clipId: 'left', ratio }]);
  assert.ok(blocked.has('left'));
});
