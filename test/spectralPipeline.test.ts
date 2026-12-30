import { test } from 'node:test';
import assert from 'node:assert/strict';
import { camera, clip, T16 } from './fixtures.ts';
import { fakeAudio } from './sound.ts';
import { alignByAudio } from '../src/core/align.ts';
import { runSync } from '../src/core/sync.ts';
import { initialState, reducer } from '../src/renderer/state.ts';
import { buildReport } from '../src/renderer/report.ts';

test('После общей раскладки дополнительная проверка сдвигает только пропущенный клип', async () => {
  const make = (offset: number, durationSec: number) => clip({start: T16 + offset, durationSec, recordedSec: durationSec});
  const ref = make(0, 100), anchor = make(9, 42), missing = make(58, 15), other = make(80, 10);
  const cams = [camera('Опора', [ref]), camera('Камера', [anchor, missing, other])];
  // Имитируем промах первого поиска: его признаки для двух последних клипов взяты из другого места.
  const truth = new Map([[ref.id,T16],[anchor.id,T16+9],[missing.id,T16+200],[other.id,T16+300]]);
  const fetch = fakeAudio(truth);
  const coarse = runSync(cams);
  const opts = { searchSec:30, maxAnchors:8, isEnabled: () => true };
  const old = await alignByAudio(cams, coarse, fetch, opts);
  const noise = new Float32Array(800000);
  let seed = 42;
  for (let i=0;i<noise.length;i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    noise[i] = seed / 4294967296 - .5;
  }
  const now = await alignByAudio(cams, coarse, {
    ...fetch,
    spectral: async (c,t,n,stereo) => {
      if (c.id === other.id) return null;
      const from = Math.round(((c.id === missing.id ? 58.5 : c.id === anchor.id ? 9.5 : 0) + t) * 8000);
      const mono = noise.slice(from, from + Math.round(n * 8000));
      return stereo ? Float32Array.from({ length: mono.length * 2 }, (_, i) => mono[i >> 1]) : mono;
    },
  }, opts);
  const starts = (v: typeof now) => new Map(runSync(cams,v.corrections).placements.map(p=>[p.clipId,p.start]));
  const a=starts(old), b=starts(now);
  assert.ok(Math.abs(b.get(missing.id)! - b.get(ref.id)! - 58.5) < .02, now.log?.filter(l=>l.includes('Спектральная')).join(' ') ?? 'missing correction');
  assert.ok(Math.abs(b.get(missing.id)! - a.get(missing.id)!) > .4);
  for (const c of [ref,anchor,other]) assert.equal(b.get(c.id),a.get(c.id));
  assert.ok(now.cameras.some(c=>c.anchors.some(p=>p.clipId===missing.id && p.accepted)));
  assert.equal(now.unsure?.[missing.id], 'rough');
  assert.equal(now.unsure?.[anchor.id], 'rough');
  assert.ok(now.issues.some(i => i.clipId === anchor.id && i.severity === 'warning' &&
    i.title.includes('500 мс') && i.actions.some(a => a.kind === 'show-clip' && a.clipId === anchor.id)));
  const state = { ...initialState, cameras: cams, audio: now, sync: runSync(cams, now.corrections), syncedVersion: initialState.version };
  const apply = { type: 'recheck', clipId: anchor.id, apply: true, at: new Date().toISOString() } as const;
  const shifted = reducer(state, apply);
  assert.equal(shifted.audio?.rechecks?.[anchor.id].applied, true);
  assert.equal(reducer(shifted, apply), shifted);
  for (const p of shifted.sync!.placements) {
    assert.ok(Math.abs(p.start - b.get(p.clipId)! - (p.clipId === anchor.id ? .5 : 0)) < .001);
  }
  const restored = reducer(shifted, { ...apply, apply: false });
  assert.deepEqual(restored.audio?.corrections, now.corrections);
  assert.deepEqual(restored.sync!.placements, state.sync.placements);
  Object.assign(globalThis, { __APP_VERSION__: 'test' });
  const audit = JSON.parse(buildReport(restored, now.issues)).audio.rechecks[anchor.id];
  assert.deepEqual(audit.history.map((x: {action:string}) => x.action), ['apply', 'undo']);
  assert.equal(audit.history[0].before, audit.history[1].after);
  assert.ok(audit.windows.length >= 4);
  // Если сначала сдвинули зависимый клип, его опора должна оставаться на месте.
  const dependent = { ...now.rechecks![anchor.id], refId: anchor.id, applied: true };
  const chain = { ...state, audio: { ...now, rechecks: { ...now.rechecks, [missing.id]: dependent } } };
  const guarded = reducer(chain, apply);
  assert.equal(guarded.sync, state.sync);
  assert.match(guarded.audio!.rechecks![anchor.id].history[0].blocked!, /опорой/);
  const removed = reducer({ ...state, sync: { ...state.sync, placements: state.sync.placements.filter(p => p.clipId !== anchor.id) } }, apply);
  assert.ok(removed.audio?.rechecks?.[anchor.id].history[0].blocked);
  const stale = reducer({ ...state, sync: { ...state.sync, placements: state.sync.placements.filter(p => p.clipId !== ref.id) } }, apply);
  assert.ok(stale.audio?.rechecks?.[anchor.id].history[0].blocked);
  assert.deepEqual(stale.audio?.corrections, now.corrections);
});

for (const mode of ['short', 'group', 'absolute'] as const) {
  const title = {
    short: 'Короткий клип получает предложение без сдвига соседей',
    group: 'Клип с позицией по тайм-коду соседей проверяется без изменения группы',
    absolute: 'Точный тайм-код оператора исключает предложение сдвига',
  };
  test(title[mode], async () => {
    const make = (offset: number, n: number) => clip({
      start: T16 + offset, durationSec: n, recordedSec: n, audioChannels: 1,
      tcSeconds: mode === 'short' ? undefined : 16 * 3600 + offset + 123,
    });
    const ref = make(0, 100), anchor = make(9, 42), short = make(58, mode === 'short' ? 7.2 : 15);
    const cams = [camera('Опора', [ref]), camera('Камера', [anchor, short], { timecodeTrust: mode === 'absolute' ? 'absolute' : 'auto' })];
    const fetch = fakeAudio(new Map([[ref.id,T16],[anchor.id,T16+9],[short.id,T16+200]]));
    const coarse = runSync(cams);
    const opts = { searchSec:30, maxAnchors:8, isEnabled: () => true };
    const old = await alignByAudio(cams, coarse, fetch, opts);
    let seed = 43;
    const noise = Float32Array.from({ length: 800000 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296 - .5;
    });
    const result = await alignByAudio(cams, coarse, { ...fetch, spectral: async (c,t,n) => {
      const from = Math.round(((c.id === short.id ? 58.5 : c.id === anchor.id ? 9 : 0) + t) * 8000);
      return noise.slice(from, from + Math.round(n * 8000));
    }}, opts);
    assert.deepEqual(result.corrections, old.corrections);
    if (mode === 'absolute') {
      assert.equal(result.rechecks?.[short.id], undefined);
      return;
    }
    assert.equal(result.rechecks?.[short.id]?.shift, .5);
    assert.equal(result.rechecks?.[short.id]?.applied, false);
    assert.equal(result.rechecks?.[short.id]?.windows.length, mode === 'short' ? 4 : 6);
    assert.ok((result.rechecks?.[short.id]?.wave?.length ?? 0) >= 2);
    const state = { ...initialState, cameras: cams, audio: result, sync: runSync(cams, result.corrections), syncedVersion: initialState.version };
    const action = { type: 'recheck', clipId: short.id, apply: true, at: new Date().toISOString() } as const;
    const shifted = reducer(state, action);
    assert.equal(shifted.audio?.rechecks?.[short.id].applied, true);
    assert.deepEqual(reducer(shifted, { ...action, apply: false }).sync?.placements, state.sync.placements);
  });
}
