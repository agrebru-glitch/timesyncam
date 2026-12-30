import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createXcorrCache, nextPow2, xcorrFeatures } from '../src/core/audioFeatures.ts';
import { buildFcp7Xml } from '../src/core/fcp7.ts';
import { alignByAudio } from '../src/core/align.ts';
import { writeZip } from '../src/main/zip.ts';
import { camera, clip } from './fixtures.ts';

test('Корреляция совпадает с прямым расчётом на всех допустимых сдвигах, включая оба края', () => {
  // При длине преобразования ровно n + m − minOverlap ещё одно сокращение
  // перенесло бы энергию с противоположного края. Направления проверяем отдельно.
  for (const [n, m, overlap] of [[8, 8, 8], [11, 9, 4], [9, 11, 4], [6, 11, 1], [6, 11, 6], [33, 37, 5], [37, 33, 7]]) {
    const make = (frames: number, shift: number) => ({
      frames, bands: 3,
      data: Float32Array.from({ length: frames * 3 }, (_, i) => ((i * 13 + shift) % 17 - 8) * (i === 0 || i === frames * 3 - 1 ? 10 : 1)),
    });
    const x = make(n, 2);
    const y = make(m, 11);
    const table = xcorrFeatures(x, y, overlap)!;
    assert.equal(n + table.lo, overlap);
    assert.equal(table.scores.length, n + m - 2 * overlap + 1);
    for (let k = overlap - n; k <= m - overlap; k++) {
      let dot = 0, xx = 0, yy = 0;
      for (let i = 0; i < n; i++) {
        if (i + k < 0 || i + k >= m) continue;
        for (let b = 0; b < x.bands; b++) {
          const a = x.data[i * x.bands + b];
          const v = y.data[(i + k) * y.bands + b];
          dot += a * v;
          xx += a * a;
          yy += v * v;
        }
      }
      const expected = dot / Math.sqrt(xx * yy);
      assert.ok(Math.abs(table.scores[k - table.lo] - expected) < 1e-10, `n=${n}, m=${m}, k=${k}`);
    }
  }
});

test('nextPow2 не зацикливается при n > 2^30', () => {
  assert.equal(nextPow2(2 ** 30), 2 ** 30);
  assert.equal(nextPow2(2 ** 30 + 1), 2 ** 31);
});

test('xcorrFeatures мгновенно отсекает клипы короче minOverlap и совпадает с эталоном с кэшем и без', () => {
  const make = (frames: number, seed: number) => {
    const data = new Float32Array(frames * 12);
    let x = seed;
    for (let i = 0; i < data.length; i++) {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      data[i] = x / 4294967296;
    }
    return { frames, bands: 12, data };
  };

  // Короче minOverlap — должен вернуть null сразу
  assert.equal(xcorrFeatures(make(108, 1), make(5000, 2), 300), null);
  assert.equal(xcorrFeatures(make(5000, 1), make(108, 2), 300), null);

  // Большой FFT >= 32768 с кэшем для обеих ориентаций (ref длиннее target и target длиннее ref)
  const small = make(4000, 3);
  const large = make(35000, 7);
  const cache = createXcorrCache();

  const u1 = xcorrFeatures(small, large, 300)!;
  const c1 = xcorrFeatures(small, large, 300, cache)!;
  const c1Repeat = xcorrFeatures(small, large, 300, cache)!;
  assert.equal(u1.lo, c1.lo);
  assert.equal(u1.scores.length, c1.scores.length);
  for (let i = 0; i < u1.scores.length; i++) {
    assert.ok(Math.abs(u1.scores[i] - c1.scores[i]) < 1e-10);
    assert.ok(Math.abs(u1.scores[i] - c1Repeat.scores[i]) < 1e-10);
  }

  const u2 = xcorrFeatures(large, small, 300)!;
  const c2 = xcorrFeatures(large, small, 300, cache)!;
  assert.equal(u2.lo, c2.lo);
  assert.equal(u2.scores.length, c2.scores.length);
  for (let i = 0; i < u2.scores.length; i++) {
    assert.ok(Math.abs(u2.scores[i] - c2.scores[i]) < 1e-10);
  }
});

test('FCP7 XML не смешивает связи клипов с похожими id и номерами дорожек', () => {
  const c1 = { ...clip({ start: 0, durationSec: 5, recordedSec: 5 }), id: 'c1' };
  const c11 = { ...clip({ start: 0, durationSec: 5, recordedSec: 5 }), id: 'c11' };
  const cam = camera('A', [c1, c11]);
  const xml = buildFcp7Xml(
    [cam],
    {
      placements: [
        { clipId: 'c1', cameraId: cam.id, start: 0, end: 5, method: 'clock', lane: 12 },
        { clipId: 'c11', cameraId: cam.id, start: 0, end: 5, method: 'clock', lane: 2 },
      ],
      cameras: [],
      issues: [],
      start: 0,
      end: 5,
      displayTzOffsetMin: 0,
    },
    { name: 'test', rate: { num: 25, den: 1 }, width: 1920, height: 1080 },
  );
  const items = [...xml.matchAll(/<clipitem id="(clipitem-[^"]+)"[\s\S]*?<\/clipitem>/g)];
  assert.equal(items.length, 6);
  for (const m of items) {
    const links = (m[0].match(/<link>/g) ?? []).length;
    assert.equal(links, 3, `${m[1]} получил ${links} связей вместо 3`);
  }
});

test('alignByAudio не падает при отрицательном смещении pre внутри сегмента и уважает shouldAbort', async () => {
  const cA = clip({ start: 0, durationSec: 15, recordedSec: 15 });
  const cB = clip({ start: 15, durationSec: 15, recordedSec: 15 });
  const cC = clip({ start: 0, durationSec: 15, recordedSec: 15 });
  const cam1 = { ...camera('A', [cA, cB]), timecodeTrust: 'absolute' as const };
  const cam2 = camera('B', [cC]);

  const res = await alignByAudio(
    [cam1, cam2],
    {
      placements: [
        { clipId: cA.id, cameraId: cam1.id, start: 0, end: 15, method: 'timecode', lane: 0, segment: 0 },
        { clipId: cB.id, cameraId: cam1.id, start: 15, end: 30, method: 'timecode', lane: 0, segment: 0 },
        { clipId: cC.id, cameraId: cam2.id, start: 0, end: 15, method: 'clock', lane: 0 },
      ],
      cameras: [
        { cameraId: cam1.id, timeSource: 'timecode', timecodeVsClockSec: 0, timecodeJumps: 0, recRun: false, start: 0, end: 30, lanes: 1, dateOutlierSec: null },
        { cameraId: cam2.id, timeSource: 'clock', timecodeVsClockSec: null, timecodeJumps: 0, recRun: false, start: 0, end: 15, lanes: 1, dateOutlierSec: null },
      ],
      issues: [],
      start: 0,
      end: 30,
      displayTzOffsetMin: 0,
    },
    {
      features: async () => null,
      whole: async (c) => ({ feat: { frames: Math.round(c.durationSec * 100), bands: 12, data: new Float32Array(Math.round(c.durationSec * 100) * 12) }, peakDb: -20, channel: 0 }),
      samples: async () => null,
    },
    { isEnabled: () => true, searchSec: 30, maxAnchors: 8, pre: { [cB.id]: -20 } },
  );
  assert.equal(res.cameras.length, 2);

  const aborted = await alignByAudio(
    [cam1, cam2],
    {
      placements: [
        { clipId: cA.id, cameraId: cam1.id, start: 0, end: 15, method: 'timecode', lane: 0 },
        { clipId: cC.id, cameraId: cam2.id, start: 0, end: 15, method: 'clock', lane: 0 },
      ],
      cameras: [],
      issues: [],
      start: 0,
      end: 15,
      displayTzOffsetMin: 0,
    },
    {
      features: async () => null,
      whole: async () => { assert.fail('whole не должен вызываться после shouldAbort'); },
      samples: async () => null,
    },
    { isEnabled: () => true, searchSec: 30, maxAnchors: 8, shouldAbort: () => true },
  );
  assert.equal(aborted.cameras.length, 2);
});

test('writeZip аккуратно отклоняет промис при недоступном пути записи без падения процесса', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsc-zip-'));
  try {
    await assert.rejects(() => writeZip(join(dir, 'no-such-subdir', 'out.zip'), []));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Ошибка при сборке ZIP сохраняет прежний архив и очищает временные данные', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsc-zip-'));
  try {
    const out = join(dir, 'report.zip');
    await writeFile(out, 'прежний архив');
    await assert.rejects(() => writeZip(out, [{ name: 'sound.opus', path: join(dir, 'missing.opus') }]));
    assert.equal(await readFile(out, 'utf8'), 'прежний архив');
    assert.deepEqual(await readdir(dir), ['report.zip']);
    await writeZip(out, []);
    assert.equal((await readFile(out)).readUInt32LE(0), 0x06054b50);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
