import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignByAudio } from '../src/core/align.ts';
import { isTrackTwin, runSync } from '../src/core/sync.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { fakeAudio } from './sound.ts';
import type { ClipClock } from '../src/core/types.ts';

function wav(name: string, offset: number, duration = 1800.15, source: ClipClock['source'] = 'file') {
  return clip({
    name, path: 'X:/rec/' + name, hasVideo: false, audioChannels: 1, durationSec: duration, recordedSec: duration,
    rate: null, frames: null, width: null, height: null,
    clock: { epochSec: T16 + offset, precisionSec: source === 'file' ? 3 : 1, source, tzOffsetMin: null },
  });
}

test('Равные части записи с цифровым суффиксом идут подряд и не превращаются в каналы', () => {
  for (const [prefix, step] of [['part-', 1800], ['rec_', 1800.15], ['take-', 1900]] as const) {
    const parts = [1, 2, 3].map((n) => wav(prefix + n + '.wav', (n - 1) * step));
    const rec = camera('Рекордер', [...parts].reverse());
    const result = runSync([rec]);
    assert.deepEqual(result.placements.map(p => p.clipId), parts.map(c => c.id));
    assert.deepEqual(result.placements.map(p => p.lane), [0, 0, 0]);
    assert.ok(result.placements[1].start >= result.placements[0].end - 0.001);
    if (step > 1801) assert.equal(result.placements[2].start - result.placements[0].start, step * 2);
  }
});

test('Совпавшая дата копирования и длина не доказывают, что файлы с номерами — каналы', () => {
  for (const [x, y] of [['mic_01.wav', 'mic_02.wav'], ['rec-1.wav', 'rec-2.wav']]) {
    const a = wav(x, 0), b = wav(y, 0);
    assert.ok(!isTrackTwin(a, b) && !isTrackTwin(b, a));
    const rec = camera('Рекордер', [a, b]);
    assert.ok(runSync([rec]).issues.some(i => i.severity === 'error' && /накладываются/.test(i.title)));
    const moved = runSync([rec], { [a.id]: 0, [b.id]: 1800.15 }, new Set([rec.id]));
    assert.ok(Math.abs(moved.placements[1].start - moved.placements[0].end) < 0.001);
  }
});

test('Числовые имена каналов допустимы при общем времени в самой записи', () => {
  for (const source of ['container', 'file'] as const) {
    const a = wav('take_1.wav', 0, 100, source), b = wav('take_2.wav', 0, 100, source);
    if (source === 'file') a.tc = b.tc = { source: 'bwf', text: '12:00:00:00', seconds: 43200, countRate: 25, drop: false };
    assert.ok(isTrackTwin(a, b) && isTrackTwin(b, a));
    const out = runSync([camera('Рекордер', [b, a])]);
    assert.equal(out.placements[0].start, out.placements[1].start);
    assert.ok(!out.issues.some(i => /накладываются/.test(i.title)));
  }
});

test('Звук двух равных записей с номерами восстанавливает паузу независимо от дат файлов', async () => {
  const video = clip({ start: T16, durationSec: 230, recordedSec: 230, frames: 5750 });
  const first = wav('rec-1.wav', 12, 90);
  const second = wav('rec-2.wav', 105, 90);
  const cams = [camera('Камера', [video]), camera('Рекордер', [second, first])];
  const truth = new Map([[video.id, T16], [first.id, T16 + 10], [second.id, T16 + 105.25]]);
  const audio = await alignByAudio(cams, runSync(cams), fakeAudio(truth), { searchSec: 30, maxAnchors: 8, isEnabled: () => true });
  const final = runSync(cams, audio.corrections);
  const position = (id: string) => final.placements.find(p => p.clipId === id)!;
  for (const part of [first, second]) {
    assert.equal(position(part.id).lane, 0);
    assert.ok(Math.abs(position(part.id).start - position(video.id).start - (truth.get(part.id)! - T16)) < 0.002);
  }
  assert.ok(Math.abs(position(second.id).start - position(first.id).end - 5.25) < 0.002);
});

test('Явные имена каналов допускают разные даты копирования, но не соседние записи', () => {
  for (const [x, y] of [['take_Tr1.wav', 'take_Tr2.wav'], ['takeS3.wav', 'takeS4.wav'], ['take.wav', 'take_BU.wav'], ['take_L.wav', 'take_R.wav']]) {
    const a = wav(x, 0);
    assert.ok(isTrackTwin(a, wav(y, 21)));
    assert.ok(!isTrackTwin(a, wav(y, 1800)));
    assert.ok(!isTrackTwin(wav(y, 1800.15), a));
  }
});

test('Нулевой BWF и совпадение номера при смене даты не склеивают разные записи', () => {
  for (const [time, gap] of [[0, 1800], [43200, 86400]]) {
    const a = wav('take_1.wav', 0, 1800, 'container'), b = wav('take_2.wav', gap, 1800, 'container');
    a.tc = b.tc = { source: 'bwf', text: time ? '12:00:00:00' : '00:00:00:00', seconds: time, countRate: 25, drop: false };
    assert.equal(isTrackTwin(a, b), false);
  }
});
