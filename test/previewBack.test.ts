import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClipMeta } from '../src/core/types.ts';
import type { VideoRequest } from '../src/core/preview.ts';

test('Перемотка назад готовит предыдущий фрагмент после паузы и отменяет его при выключении видео', async t => {
  const calls: VideoRequest[] = [];
  const cancelled: string[] = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = {
    videoPart: (r: VideoRequest) => { calls.push(r); return new Promise(() => {}); },
    cancelVideo: (id: string) => cancelled.push(id),
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { api, setTimeout } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const { VideoBuffer } = await import('../src/renderer/previewVideo.ts');
  const v = new VideoBuffer({ replaceChildren() {} } as unknown as HTMLElement,
    { path: 'source.mp4', width: 3840, durationSec: 60 } as ClipMeta, false, () => {});
  v.update(24, false);
  v.update(18, false);
  v.update(12, false);
  t.mock.timers.tick(100);
  assert.deepEqual(calls.map(c => c.at), [12]);
  t.mock.timers.tick(300);
  assert.deepEqual(calls.map(c => c.at), [12, 9]);
  assert.ok(calls[1].priority < calls[0].priority);
  v.dispose();
  assert.deepEqual(new Set(cancelled), new Set(calls.map(c => c.id)));
});
