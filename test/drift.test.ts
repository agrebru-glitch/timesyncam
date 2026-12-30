import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DRIFT_FOLDER, copyStart, driftJobs, driftView, unsafeJoins, judgeCopy, judgeImprovement, withDriftCopies } from '../src/core/driftExport.ts';
import { stretch } from '../src/core/resample.ts';
import { runSync } from '../src/core/sync.ts';
import { clockLinks } from '../src/core/driftPairs.ts';
import { collectPaths } from '../src/main/scan.ts';
import { initialState, reducer } from '../src/renderer/state.ts';
import { fileStamp, prepareDrift, renderDriftCopies, renderDriftCopy } from '../src/main/drift.ts';
import { probe, runTool } from '../src/main/ffmpeg.ts';
import type { AudioSyncResult } from '../src/core/audioSync.ts';
import type { SyncResult } from '../src/core/types.ts';
import { camera, clip, T16 } from './fixtures.ts';

const SR = 48000;

test('Задания выравнивания: только звук устройств с надёжным ходом часов, начало копии — от места по середине', () => {
  const a = clip({ start: T16, durationSec: 1000, recordedSec: 1000 });
  const r = clip({ start: T16 + 100, durationSec: 600, recordedSec: 600, hasVideo: false, rate: null, width: null, height: null });
  const cams = [camera('A', [a]), camera('Рекордер', [r])];
  const sync = {
    placements: [
      { clipId: a.id, cameraId: 'A', start: T16, end: T16 + 1000, method: 'clock', lane: 0 },
      { clipId: r.id, cameraId: 'Рекордер', start: T16 + 100, end: T16 + 700, method: 'clock', lane: 0 },
    ],
    cameras: [], issues: [], start: T16, end: T16 + 1000, displayTzOffsetMin: 180,
  } as unknown as SyncResult;
  const audio = { cameras: [], corrections: {}, issues: [], drift: [{ cameraId: 'Рекордер', ppm: 100, sigmaPpm: 1, points: 40, longestSec: 600, edgeErrorSec: 0.03, apply: true }] } as AudioSyncResult;
  const jobs = driftJobs(cams, sync, audio);
  assert.equal(jobs.length, 1);
  const j = jobs[0];
  assert.equal(j.ratio, 1 + 100e-6);
  assert.match(j.outName, /^Рекордер\/.+_drift\+0\.060s\.wav$/);
  // Копия на 60 мс длиннее; запись стояла по середине — копия начинается на 30 мс раньше.
  // Время на таймлинии — секунды от 1970 года: точность сравнения — микросекунда.
  assert.ok(Math.abs(copyStart(sync.placements[1], r, j.ratio) - (T16 + 100 - 0.03)) < 1e-6);
  assert.equal(j.checks.length, 10);
  const fitWindows: Record<string, [number, number][]> = { [r.id]: [[20, 45], [100, 220]] };
  const [held] = driftJobs(cams, sync, { ...audio, drift: [{ ...audio.drift![0], fitWindows }] });
  assert.ok(held.checks.length >= 6);
  for (const c of held.checks) {
    for (const [a, b] of fitWindows[r.id]) assert.ok(c.at + 8 < a || c.at > b);
  }
  // После оценки остались только семисекундные промежутки. Проверка не должна повторно читать окна оценки.
  const dense: [number, number][] = Array.from({ length: 10 }, (_, i) => [60 * i, 60 * i + 53]);
  const [short] = driftJobs(cams, sync, { ...audio, drift: [{ ...audio.drift![0], fitWindows: { [r.id]: dense } }] });
  assert.equal(short.checkSec, 6);
  assert.ok(short.checks.length >= 4);
  for (const c of short.checks) {
    for (const [a, b] of dense) assert.ok(c.at + 6 < a || c.at > b);
  }
  for (const c of j.checks) assert.ok(Math.abs(c.refAt - (100 - 0.03 + c.at)) < 1e-6 && c.refPath === a.path && c.refId === a.id);
  const mod = withDriftCopies(cams, sync, jobs, [{ clipId: r.id, ok: true, outPath: 'D:/out/R_drift.wav', durationSec: 600.06, checked: 3, residualMs: 0.2 }]);
  const p = mod.sync.placements.find((x) => x.clipId === r.id)!;
  const k = mod.cameras[1].clips[0];
  assert.ok(Math.abs(p.start - (T16 + 99.97)) < 1e-6 && Math.abs(p.end - p.start - 600.06) < 1e-6);
  const rejected = withDriftCopies(cams, sync, jobs, [{ clipId: r.id, ok: false, checked: 0, residualMs: null }]);
  assert.deepEqual(rejected.sync.placements, sync.placements);
  assert.equal(rejected.cameras[1].clips[0].path, r.path);
  assert.equal(k.path, 'D:/out/R_drift.wav');
  assert.equal(k.name, 'R_drift.wav');
  // Без надёжного хода часов — ничего не выравнивается.
  assert.equal(driftJobs(cams, sync, { ...audio, drift: [{ ...audio.drift![0], apply: false }] }).length, 0);
});

// WAV через ffmpeg: из сырых отсчётов, с BWF-временем начала, как пишет рекордер.
async function wav(dir: string, name: string, samples: Float32Array, bwf = false): Promise<string> {
  const raw = join(dir, `${name}.f32`);
  await writeFile(raw, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
  const out = join(dir, name);
  const meta = bwf ? ['-write_bext', '1', '-metadata', 'time_reference=3105216000', '-metadata', 'origination_date=2026-09-18', '-metadata', 'origination_time=17:58:12'] : [];
  const r = await runTool('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(SR), '-ac', '1', '-i', raw, '-c:a', 'pcm_s24le', ...meta, out], 60000);
  assert.equal(r.code, 0, r.stderr);
  return out;
}

function program(sec: number): Float32Array {
  const x = new Float32Array(sec * SR);
  let s = 7;
  const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
  for (let i = 0; i < x.length; i++) x[i] = 0.01 * (rnd() * 2 - 1);
  for (let t = 0.2; t < sec; t += 0.25 + rnd() * 0.3) {
    const i0 = Math.round(t * SR);
    for (let k = 0; k < 2400 && i0 + k < x.length; k++) x[i0 + k] += 0.5 * Math.exp(-k / 300) * (rnd() * 2 - 1);
  }
  return x;
}

test('Выровненная копия совпадает с камерой по всей длине, время начала BWF сохраняется; неверная — удаляется', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsc-drift-'));
  try {
    const sec = 90;
    const ref = program(sec);
    // Рекордер с часами, отстающими на 150 миллионных: его запись короче настоящего времени.
    const ppm = 150;
    const rec = stretch(ref, 1, 1 / (1 + ppm * 1e-6));
    const refPath = await wav(dir, 'cam.wav', ref);
    const recPath = await wav(dir, 'ZOOM0003.WAV', rec, true);
    const checks = [9, 27, 45, 63, 78].map((at) => ({ refId: 'cam', refPath, refChannel: 0, at, refAt: at }));
    const out = join(dir, 'out');
    await mkdir(join(out, 'Zoom'), { recursive: true });
    const existing = join(out, 'Zoom', 'ZOOM0003_drift+0.013s.wav');
    await writeFile(existing, 'пользовательский файл');
    const good = await renderDriftCopy({ clipId: 'z', deviceId: 'Zoom', path: recPath, ratio: 1 + ppm * 1e-6, ppm, outName: 'Zoom/ZOOM0003_drift+0.013s.wav', checks }, out, () => {});
    assert.ok(good.ok, good.reason ?? '');
    assert.ok(good.checked >= 4, `${good.checked}`);
    assert.ok(good.residualMs! < 1, `${good.residualMs} мс`);
    assert.ok(Math.abs(good.durationSec! - sec) < 0.001, `${good.durationSec}`);
    const info = await probe(good.outPath!);
    assert.equal(info?.format?.tags?.time_reference, '3105216000');
    assert.equal(info?.format?.tags?.date, '2026-09-18');
    // Ход часов оценён вдвое неверно — копия не проходит проверку, на диске от неё ничего не остаётся.
    assert.ok(good.outPath!.replace(/\\/g, '/').endsWith('/out/Zoom/ZOOM0003_drift+0.013s (2).wav'), good.outPath ?? '');
    assert.equal(await readFile(existing, 'utf8'), 'пользовательский файл');
    await writeFile(join(out, 'bad.wav.part'), 'прежний промежуточный файл');
    const reverse = await wav(dir, 'reverse.wav', stretch(ref, 1, 1 / (1 - ppm * 1e-6)));
    const negative = await renderDriftCopy({ clipId: 'n', deviceId: 'Zoom', path: reverse, ratio: 1 - ppm * 1e-6, ppm: -ppm, outName: 'negative.wav', checks }, out, () => {});
    assert.ok(negative.ok && negative.residualMs! < 1, JSON.stringify(negative));
    const flat = await renderDriftCopy({ clipId: 'flat', deviceId: 'Zoom', path: refPath, ratio: 1 + ppm * 1e-6, ppm, outName: 'flat.wav', checks }, out, () => {});
    assert.ok(!flat.ok && !existsSync(join(out, 'flat.wav')));
    const bad = await renderDriftCopy({ clipId: 'z', deviceId: 'Zoom', path: recPath, ratio: 1 + 3 * ppm * 1e-6, ppm: 3 * ppm, outName: 'bad.wav', checks }, out, () => {});
    assert.ok(!bad.ok && /расходится|не удалось проверить/.test(bad.reason ?? ''), JSON.stringify(bad));
    assert.ok(!existsSync(join(out, 'bad.wav')));
    assert.deepEqual((await readdir(out)).filter((f) => f.startsWith('bad')), ['bad.wav.part']);
    assert.equal(await readFile(join(out, 'bad.wav.part'), 'utf8'), 'прежний промежуточный файл');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows ещё держит свежие файлы
  }
});

test('Проверка копии: постоянное расхождение с камерой — норма, остаток хода часов по длине — нет', () => {
  // Запись по звуку стоит по согласию всех камер: с одной из них она может постоянно расходиться на 12 мс.
  assert.ok(judgeCopy([100, 400, 700].map((at) => ({ refId: 'cam', at, lag: 0.012 + at * 1e-6 }))).ok);
  // Остаток хода: за 10 минут расхождение с той же камерой выросло на 30 мс (50 ppm) — ход измерен неточно.
  const drift = judgeCopy([0, 300, 600].map((at) => ({ refId: 'cam', at, lag: at * 50e-6 })));
  assert.ok(!drift.ok && /ход часов измерен неточно/.test(drift.reason!), JSON.stringify(drift));
  // У видео свои часы: за два часа камера уходит от звука на десятки миллисекунд — это не ошибка копии.
  assert.ok(judgeCopy([0, 3600, 7200].map((at) => ({ refId: 'cam', at, lag: at * 6e-6 }))).ok);
  // В каждом месте своя опора: их собственный разброс добавляется — допуск вдвое.
  assert.ok(judgeCopy([{ refId: 'a', at: 10, lag: 0.004 }, { refId: 'b', at: 20, lag: -0.008 }]).ok);
  assert.ok(!judgeCopy([{ refId: 'a', at: 10, lag: 0.002 }]).ok);
  assert.ok(!judgeCopy([10, 20].map((at) => ({ refId: 'cam', at, lag: 0.15 }))).ok);
});

test('Имена копий: у каждой дорожки своя папка, одинаковые имена файлов не затирают друг друга', () => {
  const a = clip({ start: T16, durationSec: 1000, recordedSec: 1000 });
  const rec = (start: number) => clip({ start, durationSec: 400, recordedSec: 400, hasVideo: false, rate: null, width: null, height: null });
  const [x1, x2, y1] = [rec(T16 + 10), rec(T16 + 420), rec(T16 + 10)];
  for (const c of [x1, x2, y1]) c.name = 'REC0001.WAV'; // две карты одной петлички и вторая петличка — с теми же именами
  const cams = [camera('A', [a]), camera('Петличка 1', [x1, x2]), camera('Петличка 2', [y1])];
  const at = (c: typeof a, cam: string) => ({ clipId: c.id, cameraId: cam, start: c.clock!.epochSec, end: c.clock!.epochSec + c.durationSec, method: 'clock', lane: 0 });
  const sync = { placements: [at(a, 'A'), at(x1, 'Петличка 1'), at(x2, 'Петличка 1'), at(y1, 'Петличка 2')], cameras: [], issues: [], start: T16, end: T16 + 1000, displayTzOffsetMin: 180 } as unknown as SyncResult;
  const d = (id: string) => ({ cameraId: id, ppm: 50, sigmaPpm: 1, points: 40, longestSec: 400, edgeErrorSec: 0.01, apply: true });
  const names = driftJobs(cams, sync, { cameras: [], corrections: {}, issues: [], drift: [d('Петличка 1'), d('Петличка 2')] } as AudioSyncResult).map((j) => j.outName);
  assert.deepEqual(names, ['Петличка 1/REC0001_drift+0.020s.wav', 'Петличка 1/REC0001_drift+0.020s (2).wav', 'Петличка 2/REC0001_drift+0.020s.wav']);
});

test('Без общего звука проверка соседнего файла не заменяет проверку самой записи', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsc-drift-'));
  try {
    const sec = 40;
    const ref = program(sec);
    const ppm = 150;
    const rec = stretch(ref, 1, 1 / (1 + ppm * 1e-6));
    const refPath = await wav(dir, 'cam.wav', ref);
    const recPath = await wav(dir, 'ZOOM0001.WAV', rec, true);
    const rest = await wav(dir, 'ZOOM0002.WAV', program(20), true); // продолжение: с камерой общего звука нет
    const checks = [1, 11, 21, 31].map((at) => ({ refId: 'cam', refPath, refChannel: 0, at, refAt: at }));
    const job = { deviceId: 'Zoom', ratio: 1 + ppm * 1e-6, ppm };
    const res = await renderDriftCopies([
      { ...job, clipId: 'z1', path: recPath, outName: 'Zoom/ZOOM0001_drift.wav', checks },
      { ...job, clipId: 'z2', path: rest, outName: 'Zoom/ZOOM0002_drift.wav', checks: [] },
      { ...job, deviceId: 'Другой', clipId: 'x', path: rest, outName: 'X/x.wav', checks: [] },
    ], dir, () => {});
    assert.ok(res[0].ok, res[0].reason ?? '');
    assert.ok(!res[1].ok && !existsSync(join(dir, 'Zoom', 'ZOOM0002_drift.wav')), JSON.stringify(res[1]));
    assert.ok(!res[2].ok && !existsSync(join(dir, 'X', 'x.wav')), JSON.stringify(res[2]));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows ещё держит свежие файлы
  }
});

test('Дрейф отличим от сдвига, скачка, переменной задержки и конфликта опор', () => {
  const ratio = 1.00001;
  const samples = (delay: (t: number) => number, refId = 'a') => Array.from({ length: 10 }, (_, i) => {
    const t = 50 + 100 * i;
    const before = 0.012 + delay(t);
    return { refId, at: t - 4, before, lag: before - (t - 500) * (1 - 1 / ratio) };
  });
  const linear = samples(t => (t - 500) * 1e-5);
  const judge = (xs: typeof linear) => judgeImprovement(xs, 1000, ratio).ok;
  assert.ok(judge(linear));
  assert.ok(!judge(samples(() => 0)));
  assert.ok(!judge(samples(t => Math.max(0, t - 450) * 1.7e-5)));
  assert.ok(!judge(samples(t => t < 500 ? 0 : 0.006)));
  assert.ok(!judge(samples(t => Math.sin(t / 100) * 0.004)));
  assert.ok(!judge(samples(t => Math.abs(t - 500) * 1e-5)));
  assert.ok(!judge([...linear, ...samples(() => 0, 'b')]));
  assert.ok(!judge(linear.filter((_, i) => i < 3 || i > 6)));
  assert.ok(!judge(linear.map((p, i) => ({ ...p, refId: String(i) }))));
  assert.ok(!judge([...linear, linear[0]]));
  assert.ok(!judge(linear.map(p => ({ ...p, lag: p.before }))));
});


function setupReview(dir: string, sec = 90) {
  const ref = clip({ path: join(dir, 'cam.wav'), durationSec: sec, recordedSec: sec, start: T16 });
  const mic = clip({ name: 'MIC.wav', path: join(dir, 'MIC.wav'), hasVideo: false, rate: null, frames: null,
    durationSec: sec / 1.00015, recordedSec: sec / 1.00015, start: T16 + (sec - sec / 1.00015) / 2 });
  const cameras = [camera('A', [ref]), camera('B', [mic])];
  const sync = runSync(cameras);
  const audio: AudioSyncResult = { cameras: [], corrections: {}, issues: [], drift: [
    { cameraId: 'B', ppm: 150, sigmaPpm: 1, points: 40, longestSec: sec, edgeErrorSec: .007, apply: true },
  ] };
  return { cameras, sync, ref, mic, audio };
}

test('Два рекордера с общим темпом. При отказе одного WAV второй не публикуется отдельно', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsc-paired-drift-'));
  try {
    const { cameras, mic, audio } = setupReview(dir);
    const backup = { ...mic, id: 'second', name: 'second.wav', path: join(dir, 'second.wav') };
    cameras.push(camera('C', [backup]));
    const sync = runSync(cameras);
    const sound = program(90);
    await wav(dir, 'cam.wav', sound);
    const recorded = stretch(sound, 1, 1 / 1.00015);
    await wav(dir, mic.name, recorded);
    await wav(dir, backup.name, recorded);
    audio.drift!.push({ ...audio.drift![0], cameraId: 'C' });
    audio.clockLinks = clockLinks([6, 22, 40, 60, 82].map(t => ({ a: mic.id, b: backup.id, x: t, y: t })), 8);
    const folder = join(dir, DRIFT_FOLDER);
    const one = await prepareDrift(cameras, sync, audio, ['C'], () => {});
    assert.equal(one.filter(r => r.ok).length, 0);
    assert.equal(one.find(r => r.clipId === mic.id)?.conflict?.peer, backup.id);
    assert.deepEqual(await readdir(folder), []);
    let stop = false;
    await assert.rejects(prepareDrift(cameras, sync, audio, [], done => { if (done >= 1) stop = true; },
      async () => { if (stop) throw Error('отмена'); }), /отмена/);
    assert.deepEqual(await readdir(folder), []);
    const both = await prepareDrift(cameras, sync, audio, [], () => {});
    assert.equal(both.filter(r => r.ok).length, 2);
    assert.equal((await readdir(folder)).length, 2);
    for (const r of both) {
      assert.equal(r.reason, undefined);
      assert.equal(await fileStamp(r.outPath!), r.stamp);
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('Коррекция обратима, устаревшие привязки и пересечения не допускаются', () => {
  const { cameras, sync, audio, mic, ref } = setupReview('test');
  const p = sync.placements.find(p => p.clipId === mic.id)!;
  const job = driftJobs(cameras, sync, audio)[0];
  const result = { clipId: mic.id, start: p.start, refs: [{ clipId: ref.id, start: T16 }], ratio: job.ratio,
    ok: true, checked: 5, residualMs: .2, durationSec: job.durationSec, outPath: 'checked.wav' };
  audio.driftReview = [result];
  assert.equal(initialState.correctDrift, false);
  const state = reducer({ ...initialState, cameras, sync }, { type: 'audio-done', result: audio });
  const on = driftView(cameras, sync, audio, state.useDrift);
  assert.equal(on.cameras[1].clips[0].path, result.outPath);
  const shifted = on.sync!.placements.find(q => q.clipId === mic.id)!;
  assert.ok(Math.abs((p.start + p.end) - (shifted.start + shifted.end)) < .000001);
  assert.equal(on.sync!.placements.find(q => q.clipId === ref.id), sync.placements.find(q => q.clipId === ref.id));
  const off = reducer(state, { type: 'use-drift', enabled: false });
  assert.equal(off.correctDrift, false);
  assert.equal(driftView(cameras, sync, audio, off.useDrift).sync, sync);
  assert.equal(driftView(cameras, sync, audio, off.useDrift).cameras, cameras);
  for (const id of [mic.id, ref.id]) {
    const changed = { ...sync, placements: sync.placements.map(q => q.clipId === id ? { ...q, start: q.start + .01 } : q) };
    assert.equal(driftView(cameras, changed, audio, true).available.length, 0);
  }
  const adjacent = { ...p, clipId: 'next', start: p.end, end: p.end + 30 };
  const moved = { ...sync, placements: [...sync.placements, adjacent] };
  assert.equal(driftView(cameras, moved, audio, true).active.length, 0);
  assert.ok(unsafeJoins({ ...sync, placements: [p, adjacent] }, [job]).has(mic.id));
  assert.equal(unsafeJoins({ ...sync, placements: [p, { ...adjacent, lane: 1 }] }, [job]).size, 0);
});

test('Запись рядом с оригиналом, повтор без дубликата, отмена и повторное сканирование', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsc-drift-review-'));
  try {
    const { cameras, sync, audio, mic } = setupReview(dir);
    const sound = program(90);
    await wav(dir, 'cam.wav', sound);
    await wav(dir, mic.name, stretch(sound, 1, 1 / 1.00015), true);
    const original = await readFile(mic.path);
    const folder = join(dir, DRIFT_FOLDER);
    const check = () => prepareDrift(cameras, sync, audio, [], () => {});
    const fixed = await prepareDrift(cameras, sync, audio, ['B'], () => {});
    assert.equal(fixed[0].ok, false);
    assert.equal(existsSync(folder), false);
    let cancel = false;
    await assert.rejects(prepareDrift(cameras, sync, audio, [], n => { if (n > .1) cancel = true; },
      async () => { if (cancel) throw Error('отмена'); }), /отмена/);
    assert.deepEqual(await readdir(folder), []);
    const [first] = await check();
    assert.ok(first.ok, first.reason ?? 'копия не создана');
    assert.equal(first.outPath, join(folder, 'MIC_drift+0.013s.wav'));
    assert.equal(first.stamp, await fileStamp(first.outPath!));
    const [second] = await check();
    assert.equal(second.outPath, first.outPath);
    assert.equal(second.stamp, first.stamp);
    assert.equal((await readdir(folder)).length, 1);
    const old = join(dir, 'Test — выровненный звук');
    await mkdir(old);
    await writeFile(join(old, 'before.wav'), original);
    assert.equal((await collectPaths([dir])).media.length, 2);
    assert.deepEqual(await readFile(mic.path), original);
    await writeFile(first.outPath!, 'другой файл');
    assert.notEqual(await fileStamp(first.outPath!), first.stamp);
    const [conflict] = await check();
    assert.ok(conflict.ok, conflict.reason ?? 'повтор отклонён');
    assert.notEqual(conflict.outPath, first.outPath);
    assert.equal(await readFile(first.outPath!, 'utf8'), 'другой файл');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
