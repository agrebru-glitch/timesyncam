import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refineClips } from '../src/core/refine.ts';
import { runSync } from '../src/core/sync.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { record } from './sound.ts';
import { FEAT_SR, FINE_SR, pickChannel } from '../src/core/audioFeatures.ts';
import { peakDb, SILENCE_DB } from '../src/core/audioSync.ts';
import type { ClipMeta } from '../src/core/types.ts';

const tcOf = (epoch: number) => ((epoch + 3 * 3600) % 86400 + 86400) % 86400;

// Два неподвижных эталона и клип, который уточнение проверяет около уже назначенного места.
// В спорной сцене половины клипа дают противоположные грубые замеры ±34 мс: каждая пара
// сама по себе согласна, но общее место не подтверждает ни одна из них.
async function scene(conflicting: boolean) {
  const a = clip({ start: T16 + 100, tcSeconds: tcOf(T16 + 100), durationSec: 67, recordedSec: 67 });
  const b = clip({ start: T16 + 167, tcSeconds: tcOf(T16 + 167), durationSec: 67, recordedSec: 67 });
  const target = clip({ start: T16 + 100, durationSec: 134, recordedSec: 134 });
  const truth = new Map([[a.id, T16 + 100], [b.id, T16 + 167], [target.id, T16 + 100]]);
  const gen = (c: ClipMeta, start: number, dur: number, sr: number) => {
    const len = Math.min(dur, c.durationSec - start);
    const from = truth.get(c.id)! + start;
    if (c !== target || !conflicting) return record(from, len, sr, 0.8, 3 + Math.round(start));
    const n = Math.round(Math.min(len, Math.max(0, 67 - start)) * sr);
    const first = record(from + 0.034, n / sr, sr, 0.8, 11);
    const second = record(from + 67 - 0.034, len - n / sr, sr, 0.8, 13);
    const out = new Float32Array(Math.round(len * sr));
    out.set(first);
    out.set(second, n);
    return out;
  };
  const feats = new Map();
  for (const c of [a, b, target]) {
    const s = gen(c, 0, c.durationSec, FEAT_SR);
    const picked = pickChannel([s, s], FEAT_SR, peakDb, SILENCE_DB);
    feats.set(c.id, { feat: picked.feat, peakDb: picked.peakDb, channel: picked.channel });
  }
  const cams = [camera('A', [a]), camera('B', [b]), camera('Цель', [target])];
  const coarse = runSync(cams);
  const log: string[] = [];
  const result = await refineClips({
    cameras: cams,
    coarse,
    corrections: {},
    feats,
    samples: async (c, start, dur) => gen(c, start, dur, FINE_SR),
    isEnabled: () => true,
    fixedClips: new Set([a.id, b.id]),
    exactClips: new Set([a.id, b.id]),
    log: (line) => log.push(line),
  });
  return { coarse, result, target, log };
}

test('Уточнение: противоречивые грубые замеры не подтверждают место догадки', async () => {
  const { result, target, log } = await scene(true);
  assert.ok(result.measured.has(target.id), `сцена должна воспроизводить старое measured=true; ${log.join(' | ')}`);
  assert.ok(Math.abs(result.corrections[target.id] ?? 0) < 0.02, `клип должен остаться около догадки: ${result.corrections[target.id]}`);
  assert.ok(result.confirmed && !result.confirmed.has(target.id), `противоречивые замеры не должны снимать пометку; ${log.join(' | ')}`);
  assert.equal(result.points.filter((p) => p.clipId === target.id).length, 0, 'отброшенные противоречивые замеры не попадают в прицел');
});

test('Уточнение: согласный звук подтверждает и уже правильное место без сдвига', async () => {
  const { coarse, result, target } = await scene(false);
  assert.ok(result.measured.has(target.id));
  assert.ok(Math.abs(result.corrections[target.id] ?? 0) < 0.002);
  assert.ok(result.confirmed?.has(target.id), 'для подтверждения ненулевой сдвиг не требуется');
  const start = coarse.placements.find((p) => p.clipId === target.id)!.start + (result.corrections[target.id] ?? 0);
  const pts = result.points.filter((p) => p.clipId === target.id);
  assert.ok(pts.length > 0 && pts.every((p) => p.at >= start - 0.1 && p.at <= start + target.durationSec + 0.1), `точки прицела вне клипа: start=${start}, pts=${pts.map((p) => p.at).join(',')}`);
});
