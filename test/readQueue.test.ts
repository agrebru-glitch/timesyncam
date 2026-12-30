import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { ReadQueue } from '../src/core/readQueue.ts';
import { clip } from './fixtures.ts';

test('Волны ждут свободного диска, при скрытии остаётся только график рекордера', async () => {
  const requests: string[] = [];
  let finish!: (wave: Uint8Array) => void;
  const waveform = (path: string) => new Promise<Uint8Array>(resolve => {
    requests.push(path);
    finish = resolve;
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { api: { waveform } } });
  try {
    const { scheduleWaveforms, getWaveform, clearWaveforms } = await import('../src/renderer/waveforms.ts');
    const clips = ['v1', 'v2', 'audio'].map(id => clip({ id, path: id, hasVideo: id !== 'audio', audioChannels: 1 }));
    scheduleWaveforms(clips, true);
    assert.deepEqual(requests, ['v1']);
    scheduleWaveforms([], false);
    finish(Uint8Array.of(1));
    await setImmediate();
    assert.deepEqual(requests, ['v1']);
    scheduleWaveforms(clips, false);
    finish(Uint8Array.of(2));
    await setImmediate();
    assert.deepEqual(requests, ['v1', 'audio']);
    scheduleWaveforms(clips, true);
    assert.deepEqual(requests, ['v1', 'audio', 'v2']);
    assert.equal(getWaveform(clips[0])?.[0], 1);
    const copy = { ...clips[2], path: 'TimesynCam Drift/rec.wav' };
    scheduleWaveforms([copy], true);
    finish(Uint8Array.of(3));
    await setImmediate();
    assert.equal(getWaveform(copy), undefined);
    finish(Uint8Array.of(4));
    await setImmediate();
    assert.equal(getWaveform(copy)?.[0], 4);
    assert.equal(getWaveform(clips[2])?.[0], 2);
    const late = clip({ path: 'late' });
    scheduleWaveforms([late], true);
    clearWaveforms();
    finish(Uint8Array.of(3));
    await setImmediate();
    assert.equal(getWaveform(clips[1]), undefined);
    assert.equal(getWaveform(late), undefined);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('Очередь чтения ограничивает общий параллелизм и продолжает работу после ошибки', async () => {
  for (const limit of [1, 2]) {
    const queue = new ReadQueue(limit);
    const order: number[] = [];
    let active = 0, peak = 0;
    const ids = Array.from({ length: 18 }, (_, i) => i);
    const results = await Promise.allSettled(ids.map(i => queue.run(async () => {
      order.push(i);
      peak = Math.max(peak, ++active);
      await setImmediate();
      active--;
      if (i === 1) throw Error('Нет доступа');
      return i;
    })));
    assert.equal(peak, limit);
    assert.equal(active, 0);
    assert.deepEqual(order, ids);
    assert.deepEqual(results.map(r => r.status === 'fulfilled' ? r.value : null), ids.map(i => i === 1 ? null : i));
  }
});
