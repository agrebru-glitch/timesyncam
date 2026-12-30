import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PreviewCache, frameLayout, copyOrigin, previewRoute } from '../src/core/preview.ts';
import { collectPaths, scanPaths } from '../src/main/scan.ts';
import { runTool } from '../src/main/ffmpeg.ts';
import { cancelVideo, requestVideo } from '../src/main/video.ts';
import { initialState, reducer } from '../src/renderer/state.ts';

test('Прокси ищется на своей карте даже при выборе одного файла или пары папок', async t => {
  const root = await mkdtemp(join(tmpdir(), 'timesyncam-pairs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = ['A/CLIP/C0001.MP4', 'A/SUB/C0001S03.MP4', 'B/CLIP/C0001.MP4',
    'C/one.mov', 'C/Proxy/one_Proxy.mp4', 'D/C0020.MP4', 'D/C0020S03.MP4', 'E/SPORT.TS'];
  for (const f of files) {
    await mkdir(join(root, f, '..'), { recursive: true });
    await writeFile(join(root, f), '');
  }
  const [a, sub, b, mov, proxy, d, next, ts] = files.map(f => join(root, f));
  for (const paths of [[a], [join(root, 'A', 'CLIP')], [join(root, 'A', 'CLIP'), join(root, 'A', 'SUB')]]) {
    assert.deepEqual((await collectPaths(paths)).media, [{ path: a, proxyPath: sub }]);
  }
  const result = await collectPaths([root]);
  assert.equal(result.media.length, 5);
  const pairs = new Map(result.media.map(m => [m.path, m.proxyPath]));
  assert.equal(pairs.get(a), sub);
  assert.equal(pairs.get(b), null);
  assert.equal(pairs.get(mov), proxy);
  assert.equal(pairs.get(d), next);
  assert.equal(pairs.get(ts), null);
  await writeFile(join(root, 'A', 'SUB', 'C0001.MOV'), '');
  assert.equal((await collectPaths([a])).media[0].proxyPath, null);
});

test('Задержка декодирования учитывается по DTS, небезопасные фрагменты отклоняются', () => {
  const log = '#tb 0: 1/90000\n0,    2797200,    2808000,    1800, 123';
  assert.ok(Math.abs(copyOrigin(log, 33)! - 31.08) < 1e-8);
  assert.equal(copyOrigin(log, 31), null);
  assert.equal(copyOrigin(log, 60), null);
  assert.equal(copyOrigin('no stream', 0), null);
  for (const ext of ['MTS', 'm2ts', 'TS']) {
    assert.deepEqual(previewRoute('a.' + ext, 'h264', false, false), ['copy', 'small']);
  }
  assert.deepEqual(previewRoute('a.mp4', 'mpeg2video', false, true), ['large']);
});

test('Перемотка и остановка отвергают запоздавший тик предыдущего воспроизведения', () => {
  const a = reducer(initialState, { type: 'play', playing: true });
  const b = reducer(a, { type: 'playhead', at: 400 });
  const old = { type: 'tick', at: 2, revision: a.seekRevision } as const;
  assert.equal(reducer(b, old), b);
  assert.equal(reducer(b, { ...old, revision: b.seekRevision }).playhead, 2);
  const stopped = reducer(a, { type: 'play', playing: false });
  assert.equal(reducer(stopped, old), stopped);
});

test('Фрагменты FFmpeg, повторный запрос, отмена и отбраковка чужого прокси по длине', async t => {
  const root = await mkdtemp(join(tmpdir(), 'timesyncam-preview-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const path = join(root, 'sport.ts');
  const proxy = join(root, 'sport_Proxy.mp4');
  const generate = async (target: string, duration: string) => {
    const r = await runTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
      '-t', duration, '-c:v', 'mpeg2video', '-y', target], 20000);
    assert.equal(r.code, 0, r.stderr);
  };
  await generate(path, '7');
  await generate(proxy, '2');
  const scan = async () => (await scanPaths([path], () => {})).clips[0];
  assert.equal((await scan()).proxyPath, null);
  await copyFile(path, proxy);
  assert.equal((await scan()).proxyPath, proxy);
  const request = { id: 'preview', path, at: 3, priority: 1, mode: 'small' as const };
  const pending = requestVideo(request);
  cancelVideo(request.id);
  assert.equal(await pending, null);
  for (const mode of ['small', 'large'] as const) {
    const result = await requestVideo({ ...request, mode });
    assert.ok(result);
    assert.equal(result.origin, 3);
    const { stride, fps } = frameLayout(mode);
    assert.equal(result.bytes.length, stride * 3 * fps);
    assert.notDeepEqual(result.bytes.subarray(0, 64), result.bytes.subarray(stride * fps, stride * fps + 64));
  }
  assert.equal(await requestVideo({ ...request, at: NaN }), null);
  assert.equal(await requestVideo({ ...request, path: join(root, 'missing') }), null);
});

test('Старт ждёт обе камеры, отказ и отмена не запускают видео', async t => {
  const elements: HTMLVideoElement[] = [];
  const host = { append() {}, replaceChildren() {} } as unknown as HTMLElement;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { api: {}, setTimeout } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    createElement() {
      const v = { currentTime: 0, duration: 10, readyState: 0, paused: true,
        buffered: { length: 1, start: () => 0, end: () => 4 },
        pause() {}, load() {}, remove() {}, removeAttribute() {} } as unknown as HTMLVideoElement;
      elements.push(v);
      return v;
    },
  } });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  const { VideoBuffer, videoReady } = await import('../src/renderer/previewVideo.ts');
  const buffers = ['one', 'two'].map(name => new VideoBuffer(host,
    { name, path: name + '.mp4', playable: true, durationSec: 10 } as import('../src/core/types.ts').ClipMeta,
    true, () => {}));
  t.after(() => buffers.forEach(b => b.dispose()));
  buffers.forEach(b => b.update(0, false));
  const session = new AbortController();
  Object.assign(elements[0], { readyState: 4 });
  let started = false;
  const wait = videoReady(session.signal).then(() => { started = !session.signal.aborted; });
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(started, false);
  Object.assign(elements[1], { readyState: 4 });
  await wait;
  assert.equal(started, true);
  Object.assign(elements[1], { readyState: 0 });
  const abort = videoReady(session.signal);
  session.abort();
  await abort;
  assert.equal(buffers[1].ready(), false);
  t.mock.method(buffers[1], 'failed', () => true);
  await assert.rejects(videoReady(new AbortController().signal), /two/);
});

test('Кэш видео хранит возврат назад, разделяет размеры и повторный импорт, вытесняет по байтам', () => {
  const cache = new PreviewCache(10);
  const clip = {};
  const a = cache.key(clip, 'small', 0);
  const b = cache.key(clip, 'small', 3);
  const c = cache.key(clip, 'small', 6);
  const part = { bytes: new Uint8Array(4), mode: 'small' as const, origin: 0 };
  cache.put(a, part);
  cache.put(b, part);
  assert.equal(cache.get(a), part);
  cache.put(c, part);
  assert.equal(cache.get(b), undefined);
  assert.equal(cache.get(a), part);
  assert.equal(cache.get(cache.key({}, 'small', 0)), undefined);
  assert.equal(cache.get(cache.key(clip, 'large', 0)), undefined);
  cache.put(c, { ...part, bytes: new Uint8Array(11) });
  assert.equal(cache.get(c), undefined);
  cache.clear();
  assert.equal(cache.get(a), undefined);
  assert.notEqual(cache.key(clip, 'small', 0), a);
});
