import { test } from 'node:test';
import assert from 'node:assert/strict';
import { camera, clip, T16 } from './fixtures.ts';
import { fakeAudio, rng } from './sound.ts';
import { alignByAudio } from '../src/core/align.ts';
import { runSync } from '../src/core/sync.ts';
import { initialState, reducer } from '../src/renderer/state.ts';

// Две камеры встретились в двух эпизодах. Во втором эпизоде один клип
// остался без собственной звуковой привязки после первого прохода.
function scene() {
  // fakeAudio задаёт шум и усиление по ID. Не зависим от порядка тестов.
  let sequence = 0;
  const make = (offset: number, n: number) => clip({
    id: `t${++sequence}`, start: T16 + offset, recordedSec: n, durationSec: n, audioChannels: 1,
  });
  const a = make(0, 120), b = make(8, 94), ref = make(1100, 90);
  const anchor = make(1109, 41), missing = make(1160, 16);
  const cameras = [camera('A', [a, ref]), camera('B', [b, anchor, missing])];
  const fetch = fakeAudio(new Map([
    [a.id, T16], [b.id, T16 + 8], [ref.id, T16 + 1100], [anchor.id, T16 + 1109],
    [missing.id, T16 + 2500],
  ]));
  const opts = { searchSec: 30, maxAnchors: 8, isEnabled: () => true };
  const rand = rng(613);
  const noise = Float32Array.from({ length: 90 * 8000 }, () => rand() - .5);
  const spectral = async (c: typeof ref, t: number, n: number) => {
    if (c.id !== ref.id && c.id !== missing.id) return null;
    const first = Math.round((t + (c.id === missing.id ? 60.5 : 0)) * 8000);
    return noise.slice(first, first + Math.round(n * 8000));
  };
  return { cameras, ref, missing, opts, fetch, spectral, noise };
}

test('Отдельная группа даёт только предложение для клипа по соседям, с применением и отменой', async () => {
  const { cameras, ref, missing, opts, fetch, spectral } = scene();
  const coarse = runSync(cameras);
  const base = await alignByAudio(cameras, coarse, fetch, opts);
  const audio = await alignByAudio(cameras, coarse, { ...fetch, spectral }, opts);
  assert.equal(base.unsure?.[missing.id], 'neighbours');
  assert.equal(base.unsure?.[ref.id], 'apart');
  assert.deepEqual(audio.unsure, base.unsure);
  assert.deepEqual(audio.corrections, base.corrections);
  assert.deepEqual(audio.cameras, base.cameras);
  const review = audio.rechecks?.[missing.id];
  assert.ok(review && !review.applied && review.refId === ref.id);
  assert.equal(review.shift, .5);
  assert.ok((review.wave?.length ?? 0) >= 2);
  assert.equal(audio.issues.filter(i => i.recheckClipId === missing.id).length, 1);
  const sync = runSync(cameras, audio.corrections);
  const state = { ...initialState, cameras, audio, sync, syncedVersion: initialState.version };
  const apply = { type: 'recheck', clipId: missing.id, apply: true, at: new Date().toISOString() } as const;
  const next = reducer(state, apply);
  for (const p of sync.placements) {
    const changed = next.sync!.placements.find(x => x.clipId === p.clipId)!;
    if (p.clipId === missing.id) assert.equal(changed.start - p.start, .5);
    else assert.deepEqual(changed, p);
  }
  assert.deepEqual(reducer(next, { ...apply, apply: false }).sync?.placements, sync.placements);
});

test('Повтор в опоре не даёт предложения для клипа по соседям', async () => {
  const { cameras, ref, missing, opts, fetch, spectral, noise } = scene();
  noise.copyWithin(10 * 8000, 60.5 * 8000, 76.5 * 8000);
  let checkedContext = false;
  const audio = await alignByAudio(cameras, runSync(cameras), { ...fetch, spectral: async (c, t, n) => {
    if (c.id === ref.id && n > 60) checkedContext = true;
    return spectral(c, t, n);
  } }, opts);
  assert.ok(checkedContext);
  assert.equal(audio.unsure?.[missing.id], 'neighbours');
  assert.equal(audio.rechecks?.[missing.id], undefined);
});

test('Отмена во время проверки по соседям не оставляет частичный результат', async () => {
  const { cameras, missing, opts, fetch, spectral } = scene();
  let stop = false;
  const audio = await alignByAudio(cameras, runSync(cameras), { ...fetch, spectral: async (c,t,n) => {
    if (c.id === missing.id) stop = true;
    return spectral(c,t,n);
  } }, { ...opts, shouldAbort: () => stop });
  assert.ok(stop);
  assert.deepEqual(audio.corrections, {});
  assert.equal(audio.rechecks?.[missing.id], undefined);
});
