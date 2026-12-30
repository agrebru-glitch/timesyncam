import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaQueue } from '../src/core/readQueue.ts';
import { detectMedia, macMedium, windowsMedia } from '../src/main/volumes.ts';
import { initialState, reducer } from '../src/renderer/state.ts';

test('Windows: один накопитель для двух разделов, нет ускорения при неполном ответе', () => {
  const media = windowsMedia('4 slow\r\n4 slow\r\n6 fast\r\n7 unknown\r\n-\r\n', 5);
  assert.deepEqual(media[0], media[1]);
  assert.deepEqual(media.map(m => m.kind), ['hdd', 'hdd', 'ssd', 'unknown', 'unknown']);
  assert.deepEqual(windowsMedia('2 fast\n', 2), []);
  assert.equal(windowsMedia('6 fast?\n', 1)[0].kind, 'unknown');
});

test('macOS: APFS и обычный раздел на одном физическом SSD, внешний HDD', async () => {
  const physical = { VirtualOrPhysical: 'Physical', SolidState: true };
  const apfs = await macMedium('disk5s2s1', async d => d === 'disk2' ? physical :
    { APFSPhysicalStores: [{ APFSPhysicalStore: 'disk2s2' }] });
  assert.deepEqual(apfs, { id: 'disk2', kind: 'ssd' });
  assert.deepEqual(await macMedium('disk2s3', async d => d === 'disk2' ? physical : { ParentWholeDisk: 'disk2' }), apfs);
  const fromContainer = await macMedium('disk5s2', async d => d === 'disk2' ? physical :
    d === 'disk5' ? { APFSPhysicalStores: [{ DeviceIdentifier: 'disk2s2' }] } : { APFSContainerReference: 'disk5' });
  assert.deepEqual(fromContainer, apfs);
  assert.deepEqual(await macMedium('disk7', async () => ({ ...physical, WholeDisk: true, SolidState: false })),
    { id: 'disk7', kind: 'hdd' });
});

test('macOS: для Fusion Drive, сети, образа и неопределённого носителя сохраняем ограничение', async () => {
  const fusion = { SolidState: true, APFSPhysicalStores: [{ DeviceIdentifier: 'disk2s1' }, { DeviceIdentifier: 'disk3s1' }] };
  for (const data of [fusion, { APFSContainerReference: 'disk1' },
    { WholeDisk: true, SolidState: true, VirtualOrPhysical: 'Virtual' },
    { WholeDisk: true, SolidState: true, VirtualOrPhysical: 'Physical', Fusion: true },
    { WholeDisk: true, VirtualOrPhysical: 'Physical' }, {}]) {
    assert.equal((await macMedium('disk1', async () => data)).kind, 'unknown');
  }
  assert.equal((await macMedium('//server/share', async () => assert.fail())).kind, 'unknown');
  assert.equal((await detectMedia(['missing'], AbortSignal.abort())).size, 0);
});

test('Смешанный проект: очередь одного HDD не задерживает другие диски и не превышает общий лимит', async () => {
  const queue = new MediaQueue(4, 1);
  const started: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>(r => { release = r; });
  let active = 0, peak = 0;
  const all = ['a', 'a', 'a', 'b', 's', 's', 's', 's'].map(id =>
    queue.run({ id, kind: id === 's' ? 'ssd' : 'hdd' }, async () => {
      started.push(id);
      peak = Math.max(peak, ++active);
      await hold;
      active--;
    }));
  assert.deepEqual(started, ['a', 'b', 's', 's']);
  release();
  await Promise.all(all);
  assert.equal(peak, 4);
  assert.equal(started.length, 8);
});

test('Неизвестные источники делят очередь, ошибка чтения освобождает место', async () => {
  const queue = new MediaQueue(8, 1);
  const calls: number[] = [];
  const first = queue.run(undefined, async () => { calls.push(1); throw new Error('недоступно'); });
  const next = queue.run({ id: '?', kind: 'unknown' }, async () => { calls.push(2); });
  assert.deepEqual(calls, [1]);
  await assert.rejects(first, /недоступно/);
  await next;
  assert.deepEqual(calls, [1, 2]);
});

test('Окно прогресса не откатывает процент, не обещает готовность и не возвращается после отмены', () => {
  let state = reducer(initialState, { type: 'audio-start', now: 1 });
  const progress = (done: number, total: number) => reducer(state, { type: 'audio-progress', now: 4, progress: { done, total } });
  state = progress(1, 2);
  state = progress(1, 5);
  assert.equal(state.audioRun?.frac, .5);
  assert.equal(state.audioRun?.started, 1);
  assert.equal(state.audioRun?.updated, 4);
  state = progress(5, 5);
  assert.equal(state.audioRun?.frac, .99);
  state = reducer(state, { type: 'audio-done', result: null });
  assert.equal(progress(5, 5).audioRun, null);
  assert.equal(reducer(state, { type: 'audio-start', now: 5 }).audioRun?.frac, 0);
});

test('Пауза не входит во время работы и оценку длительности этапа', () => {
  let state = reducer(initialState, { type: 'audio-start', now: 100 });
  const event = (now: number, pause?: 'pausing' | 'paused') => {
    state = reducer(state, { type: 'audio-progress', now, progress: { done: 2, total: 10, activity: {
      phase: 'reading', completed: 2, count: 6, active: 0, waiting: 1, fast: 0, cautious: 6, pause,
    } } });
  };
  event(200);
  event(300, 'pausing');
  event(500, 'paused');
  event(3500, 'paused');
  event(10500);
  event(10700);
  assert.equal(state.audioRun?.pausedMs, 10000);
  assert.equal(state.audioRun?.phaseStarted, 10200);
  assert.equal(state.audioRun?.frac, .2);
});
