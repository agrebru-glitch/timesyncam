import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignByAudio } from '../src/core/align.ts';
import { runSync } from '../src/core/sync.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { fakeAudio } from './sound.ts';

const opts = { searchSec: 30, maxAnchors: 8, isEnabled: () => true };

test('Прогресс не считает заведомо пропущенные пары одной камеры', async () => {
  const starts = Array.from({ length: 16 }, (_, i) => T16 + i * 30);
  const clips = starts.map((start) => clip({ start, durationSec: 5, recordedSec: 5 }));
  const cams = [camera('Камера', clips)];
  const truth = new Map(clips.map((c, i) => [c.id, starts[i]]));
  const progress: number[] = [];
  await alignByAudio(cams, runSync(cams), fakeAudio(truth), {
    ...opts, onProgress: (done, total) => progress.push(done / total),
  });
  assert.ok(progress.length < 4 * clips.length, `обновлений — ${progress.length}`);
  assert.equal(progress.at(-1), 1);
  assert.ok(progress.every((x, i) => !i || x >= progress[i - 1]));
});

test('Во время точной сверки индикатор обновляется между парами', async () => {
  const clips = [0, 1, 2].map(() => clip({ start: T16, durationSec: 30, recordedSec: 30 }));
  const cams = clips.map((c, i) => camera(String(i), [c]));
  const audio = fakeAudio(new Map(clips.map((c) => [c.id, T16])));
  const progress: number[] = [];
  const during = new Set<number>();
  const result = await alignByAudio(cams, runSync(cams), {
    ...audio, samples: (...args) => {
      during.add(progress.length);
      return audio.samples(...args);
    },
  }, { ...opts, onProgress: (done, total) => progress.push(done / total) });
  assert.equal(result.cameras.length, 3);
  assert.ok(during.size >= 3, `этапов при чтении звука — ${during.size}`);
  assert.ok(progress.every((x, i) => x <= 1 && (!i || x >= progress[i - 1])));
  assert.equal(progress.at(-1), 1);
});
