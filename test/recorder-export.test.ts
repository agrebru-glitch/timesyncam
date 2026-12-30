import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readdir, writeFile, readFile, stat, utimes, link, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { camera, clip, T16 } from './fixtures.ts';
import { planExport, timelineXml, WAVE_FOLDER, type TimelineExport } from '../src/core/recorderExport.ts';
import { saveTimeline } from '../src/main/recorderExport.ts';
import { collectPaths } from '../src/main/scan.ts';
import { runTool, toolsAvailable } from '../src/main/ffmpeg.ts';
import { buildFcpxml } from '../src/core/fcpxml.ts';
import { buildFcp7Xml, TIMELINE_PRESETS } from '../src/core/fcp7.ts';
import { fileTimeIssues } from '../src/renderer/issueFilters.ts';
import type { Issue } from '../src/core/types.ts';
import type { AudioSyncResult } from '../src/core/audioSync.ts';

// Windows иногда ещё удерживает только что записанный XML при удалении временной папки.
const cleanTemp = (dir: string) => rm(dir, { recursive: true, force: true, maxRetries: 5 });

function layout(dir = '', pause = 0): TimelineExport {
  const cams = [camera('V', [clip({ id: 'v', start: T16 })]), ...['a', 'b'].map(id =>
    camera(id, [0, 1].map(n => clip({ id: id+n, durationSec: 1.15, recordedSec: 1.15, name: id+n+'.wav',
      path: join(dir, id+n+'.wav'), hasVideo: false, audioChannels: 1, frames: null,
      rate: null, audioSampleRate: 48000, codec: 'pcm_s16le' }))))];
  const placements = cams.flatMap((c, i) => c.clips.map((k, n) => {
    const start = T16 + [0, .013, .033][i] + n * (1.15 + pause);
    return { start, end: start + k.durationSec, clipId: k.id, cameraId: c.id, lane: 0, method: 'clock' as const };
  }));
  return { cameras: cams, sync: { placements, cameras: [], issues: [], start: T16, end: T16 + 10, displayTzOffsetMin: 0 },
    opts: { width: 1920, height: 1080, name: 'Проверка', rate: { num: 25, den: 1 } }, fcpxml: true, precise: true };
}

test('Прогноз до сохранения различает разрывы FCPXML и смещение микрофонов XML, без копий экспорт прежний', () => {
  const job = layout();
  job.precise = false;
  const p = planExport(job);
  assert.equal(p.gaps, 2);
  assert.deepEqual(p.risks.map(r => r.name), ['a','b']);
  assert.ok(p.risks.every(r => r.at > 1 && r.at < 1.2));
  assert.ok(Math.abs(p.gapMs - 40) < .001 && p.pairMs < .03);
  assert.equal(timelineXml(job), buildFcpxml(job.cameras, job.sync, job.opts));
  job.fcpxml = false;
  assert.ok(Math.abs(planExport(job).pairMs - 20) < .001);
  assert.equal(timelineXml(job), buildFcp7Xml(job.cameras, job.sync, job.opts));
  job.sync.placements = job.sync.placements.filter(p => p.clipId === 'v' || p.clipId === 'a0' || p.clipId === 'b1');
  assert.equal(planExport(job).pairMs, 0);
  assert.ok(planExport(job).cameraMs > 0);
  job.opts.cameraAudio = false;
  assert.equal(planExport(job).cameraMs, 0);
});

test('Нельзя заменить исходник, XML камеры или файл с дополнительной жёсткой ссылкой', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'timesyncam-guard-'));
  try {
    const job = layout(dir);
    job.precise = false;
    const save = (path: string) => saveTimeline(path, job, new AbortController().signal, () => {}, async () => true);
    const original = join(dir, 'a0.wav');
    const sidecar = join(dir, 'clip.xml');
    await writeFile(original, 'audio');
    await writeFile(sidecar, '<NonRealTimeMeta/>');
    await assert.rejects(save(original));
    job.fcpxml = false;
    await assert.rejects(save(sidecar));
    await link(original, join(dir, 'linked.xml'));
    await assert.rejects(save(join(dir, 'linked.xml')));
    assert.equal(await readFile(original, 'utf8'), 'audio');
    assert.equal(await readFile(sidecar, 'utf8'), '<NonRealTimeMeta/>');
    assert.equal(await save(join(dir, 'plain.xml')).then(r => r?.created), 0);
    assert.equal(await save(join(dir, 'plain.xml')).then(r => r?.created), 0);
  } finally { await cleanTemp(dir); }
});

test('Переиспользование по дорожкам, контроль содержимого, отказ и защита уже готовых WAV', async t => {
  const tools = await toolsAvailable();
  if (!tools.ffmpeg || !tools.ffprobe) return t.skip('Нужны FFmpeg и FFprobe');
  const dir = await mkdtemp(join(tmpdir(), 'timesyncam-reuse-'));
  try {
    const job = layout(dir);
    const plan = planExport(job);
    const source = job.cameras[1].clips[0].path;
    const run = (name: string, confirm: Parameters<typeof saveTimeline>[4]) =>
      saveTimeline(join(dir, name + '.fcpxml'), job, new AbortController().signal, () => {}, confirm);
    const files = async () => (await readdir(dir)).filter(n => n.startsWith(WAVE_FOLDER));
    const yes = async () => true;
    const never = async () => assert.fail('Повторная запись не нужна');
    const alter = async (path: string) => {
      const before = await stat(path);
      const data = await readFile(path);
      data[data.length - 128] ^= 4;
      await writeFile(path, data);
      await utimes(path, before.atime, before.mtime);
    };
    for (const k of job.cameras.slice(1).flatMap(c => c.clips)) {
      const r = await runTool('ffmpeg', ['-v','error','-f','lavfi','-i','anoisesrc=r=48000:seed=9',
        '-t','1.15','-c:a','pcm_s16le',k.path], 10000);
      assert.equal(r.code, 0);
    }
    assert.equal(await run('cancel', async n => {
      assert.deepEqual(n, { created: 2, reused: 0, bytes: plan.bytes, directories: [dir] });
      assert.deepEqual(await files(), []);
      return false;
    }), null);
    assert.deepEqual(await files(), []);
    assert.ok(!(await readdir(dir)).includes('cancel.fcpxml'));
    await run('first', yes);
    const folder = join(dir, (await files())[0]);
    const old = join(folder, plan.waves[0].name);
    const second = join(folder, plan.waves[1].name);
    const firstBytes = await readFile(old);
    const stamp = await stat(old, { bigint: true });
    const firstXml = await readFile(join(dir, 'first.fcpxml'));
    job.opts.name = 'Другая таймлиния';
    job.opts.width = 3840;
    assert.equal((await run('second', never))?.reused, 2);
    assert.equal((await stat(old, { bigint: true })).mtimeNs, stamp.mtimeNs);
    assert.equal((await files()).length, 1);
    // Сдвиг границы одного файла при сохранении длительности всей дорожки.
    job.sync.placements[1].start -= .001;
    job.sync.placements[1].end -= .001;
    assert.equal(await run('moved', async n => {
      assert.equal(n.created, 1);
      assert.equal(n.reused, 1);
      assert.ok(n.bytes < plan.bytes);
      return false;
    }), null);
    job.sync.placements = layout(dir).sync.placements;
    await alter(source);
    assert.equal((await run('changed', yes))?.created, 1);
    assert.ok(firstBytes.equals(await readFile(old)));
    assert.ok(firstXml.equals(await readFile(join(dir, 'first.fcpxml'))));
    assert.equal((await run('same', never))?.reused, 2);
    await alter(second);
    const broken = await readFile(second);
    assert.equal((await run('fixed', yes))?.created, 1);
    assert.ok(broken.equals(await readFile(second)));
    assert.equal((await run('fixed2', never))?.reused, 2);
    const folders = await files();
    job.opts.rate = { num: 30, den: 1 };
    const before = await readFile(join(dir, 'first.fcpxml'));
    await assert.rejects(run('first', async n => {
      assert.equal(n.created, 2);
      await alter(source);
      return true;
    }), /изменился/);
    assert.deepEqual(await files(), folders);
    assert.ok(before.equals(await readFile(join(dir, 'first.fcpxml'))));
    job.opts.rate = { num: 25, den: 1 };
    await rename(old, old + '.backup');
    assert.equal((await run('missing', yes))?.created, 1);
    assert.ok(firstBytes.equals(await readFile(old + '.backup')));
    for (const f of await files()) await writeFile(join(dir, f, '.timesyncam-v1.json'), '{');
    assert.equal(await run('bad-index', async n => {
      assert.equal(n.created, 2);
      return false;
    }), null);
  } finally { await cleanTemp(dir); }
});

test('Каждый рекордер остаётся на своей дорожке, сетка камеры неизменна, смещение не накапливается', () => {
  const job = layout('', -.00025);
  for (const { rate } of TIMELINE_PRESETS) for (const fcpxml of [true, false]) {
    job.opts.rate = rate;
    job.fcpxml = fcpxml;
    const before = structuredClone(job);
    const p = planExport(job);
    assert.equal(p.blocked, '');
    assert.equal(p.waves.length, 2);
    for (const w of p.waves) {
      assert.equal(w.parts[0].take, 55200 - 12);
      for (const part of w.parts) {
        const original = job.sync.placements.find(x => x.clipId === part.id)!;
        const actual = (w.frame - p.pad) * rate.den / rate.num + part.at / w.rate;
        assert.ok(Math.abs(actual - (original.start - p.origin)) <= .5001 / w.rate);
      }
      assert.ok(w.samples >= w.parts[1].at + 55200);
    }
    const xml = timelineXml(job, p.waves.map(w => '/audio/'+w.name));
    for (const w of p.waves) assert.ok(xml.includes(w.name));
    if (fcpxml) {
      const entries = Array.from(xml.split('<spine>')[1].split('</spine>')[0].matchAll(/<asset-clip [^>]+name="[^"]+\.wav"[^>]*>/g));
      assert.equal(entries.length, 2);
      for (const [entry] of entries) assert.match(entry, / start="0s"/);
    } else {
      const seq = xml.split('<sequence ')[1];
      for (const w of p.waves) {
        const item = seq.split('<name>' + w.name + '</name>')[1].split('</clipitem>')[0];
        assert.ok(item.includes('<start>' + w.frame + '</start>'));
      }
    }
    assert.ok(!xml.includes('a1.wav') && !xml.includes('b0.wav'));
    assert.deepEqual(job, before);
  }
});

test('Границы отдельных дублей, настоящая пауза, смена частоты и наложение', () => {
  assert.equal(planExport(layout('', 20)).waves.length, 4);
  const a = planExport(layout('', .04)).waves[0].parts;
  assert.equal(a[1].at - a[0].at - a[0].take, 1920);
  const job = layout('', -.03);
  const split = planExport(job);
  assert.equal(split.extraLanes, 2);
  assert.deepEqual(split.waves.map(w => w.lane), [0,0,1,1]);
  assert.ok(split.waves.every(w => w.parts[0].take === w.parts[0].length));
  assert.throws(() => timelineXml(job, []), /WAV/);
  job.sync.placements[2].lane++;
  job.sync.placements[4].lane++;
  assert.equal(planExport(job).waves.length, 4);
  const other = layout();
  other.cameras[1].clips[1].audioSampleRate = 44100;
  assert.equal(planExport(other).waves.length, 3);
  other.cameras[1].clips[1].audioSampleRate = null;
  assert.ok(planExport(other).blocked);
});

test('Для мультикама сохраняются порядок ракурсов и отдельный звук каждого микрофона', () => {
  const job = layout();
  job.opts.multicam = true;
  job.opts.materialOrder = true;
  const plan = planExport(job);
  const xml = timelineXml(job, plan.waves.map(w => '/audio/'+w.name));
  assert.equal(xml.match(/<mc-angle /g)?.length, 3);
  const timeline = xml.split('<spine>')[1].split('</spine>')[0];
  assert.equal(timeline.match(/<mc-source [^>]+srcEnable="audio"/g)?.length, 1);
  const angles = xml.split('<multicam ')[1].split('</multicam>')[0];
  assert.ok(angles.indexOf('001 a.wav') >= 0 && angles.indexOf('001 a.wav') < angles.indexOf('002 b.wav'));
});

test('Дата файла не выдаётся за ошибку часов. Частичная сверка оставляет предупреждение', () => {
  const issue: Issue = { id: 'i', severity: 'warning', title: 'Время', cameraId: 'm', actions: [],
    fileTime: { name: 'Микрофон', clipIds: ['a','b'] } };
  const audio: AudioSyncResult = { corrections: {}, issues: [], cameras: [{ cameraId: 'm', status: 'applied', model: 'per-clip',
    steps: [], correction: -13, anchors: ['a','b'].map(clipId => ({ cameraId: 'm', refCameraId: 'v', refClipId: 'x',
      clipId, role: 'confirm', at: T16, score: 1, ratio: 2, accepted: true, fine: true, fineConfidence: 1, correction: -13 })) }] };
  assert.equal(fileTimeIssues([issue], null)[0], issue);
  assert.equal(fileTimeIssues([issue], audio)[0].severity, 'info');
  audio.unsure = { b: 'not-found' };
  const partial = fileTimeIssues([issue], audio)[0];
  assert.equal(partial.severity, 'warning');
  assert.deepEqual(partial.actions, [{ kind: 'show-clip', clipId: 'b' }]);
  audio.cameras[0].status = 'no-match';
  assert.equal(fileTimeIssues([issue], audio)[0], issue);
});

test('Отдельные папки источников, стык карт, коррекция и перенос XML без дублирования WAV', async t => {
  const tools = await toolsAvailable();
  if (!tools.ffmpeg || !tools.ffprobe) return t.skip('Нужны FFmpeg и FFprobe');
  const root = await mkdtemp(join(tmpdir(), 'timesyncam-locations-'));
  try {
    const [a, b, card, xml, other] = ['Карта 1', 'Микрофон', 'Карта 2', 'Монтаж', 'Другой'].map(s => join(root, s));
    const drift = join(b, 'TimesynCam Drift');
    for (const dir of [a, b, card, drift, xml, other]) await mkdir(dir);
    const job = layout(root);
    const sources = job.cameras.slice(1).flatMap(c => c.clips);
    const paths = [a, card, drift, b];
    for (const [i, k] of sources.entries()) {
      k.path = join(paths[i], k.name);
      const r = await runTool('ffmpeg', ['-v','error','-f','lavfi','-i','anoisesrc=r=48000:seed=' + (1+i),
        '-t','1.15','-c:a','pcm_s16le', k.path], 10000);
      assert.equal(r.code, 0);
    }
    const copies = new Set([sources[2].path]);
    const run = (dir: string, confirm: Parameters<typeof saveTimeline>[4]) =>
      saveTimeline(join(dir, 'edit.fcpxml'), job, new AbortController().signal, () => {}, confirm, copies);
    const dirs = async (dir: string) => (await readdir(dir)).filter(n => n.startsWith(WAVE_FOLDER));
    const original = await readFile(sources[3].path);
    await writeFile(sources[3].path, 'повреждён второй источник');
    await assert.rejects(run(xml, async () => true));
    for (const d of [a,b,card,xml,drift]) assert.deepEqual(await dirs(d), []);
    await writeFile(sources[3].path, original);
    assert.equal((await run(xml, async n => {
      assert.deepEqual(n.directories, [a,b]);
      return true;
    }))?.created, 2);
    const first = await readFile(join(xml, 'edit.fcpxml'), 'utf8');
    for (const d of [a,b]) {
      const folders = await dirs(d);
      assert.equal(folders.length, 1);
      assert.ok(first.includes(encodeURI(folders[0])));
    }
    for (const d of [card,drift,xml]) assert.deepEqual(await dirs(d), []);
    assert.equal((await run(other, async () => assert.fail('Повторная запись')))?.reused, 2);
    assert.equal(await readFile(join(other, 'edit.fcpxml'), 'utf8'), first);
    assert.deepEqual(await dirs(other), []);
    assert.equal((await collectPaths([root])).media.length, 3);
    assert.deepEqual(await readFile(sources[3].path), original);
  } finally { await cleanTemp(root); }
});

test('Запись и отмена WAV, повтор, повреждение, сохранность старой таймлинии и исходников', async t => {
  const tools = await toolsAvailable();
  if (!tools.ffmpeg || !tools.ffprobe) return t.skip('Нужны FFmpeg и FFprobe');
  const dir = await mkdtemp(join(tmpdir(), 'timesyncam-join-'));
  try {
    const job = layout(dir, .005);
    const out = join(dir, 'test.fcpxml');
    const originals = new Map<string, Buffer>();
    for (const k of job.cameras.slice(1).flatMap(c => c.clips)) {
      const result = await runTool('ffmpeg', ['-v','error','-f','lavfi','-i','anoisesrc=r=48000:seed=' + (1+originals.size),
        '-t','1.15','-c:a','pcm_s16le',k.path], 10000);
      assert.equal(result.code, 0);
      originals.set(k.path, await readFile(k.path));
    }
    const ctrl = new AbortController();
    const previous = buildFcpxml(job.cameras, job.sync, job.opts);
    await writeFile(out, previous);
    await assert.rejects(saveTimeline(out, job, ctrl.signal, p => { if (!p.checking && p.percent > 0) ctrl.abort(); }, async () => true));
    assert.equal(await readFile(out, 'utf8'), previous);
    const folders = async () => (await readdir(dir)).filter(n => n.startsWith(WAVE_FOLDER));
    assert.deepEqual(await folders(), []);
    const write = () => saveTimeline(out, job, new AbortController().signal, () => {}, async () => true);
    assert.deepEqual(await write(), { path: out, reused: 0, created: 2 });
    const [folder] = await folders();
    const s = await readFile(out, 'utf8');
    assert.ok(s.includes(encodeURI(folder)));
    assert.equal((await collectPaths([dir])).media.length, 4);
    for (const w of planExport(job).waves) {
      const pcm = async (path: string) => {
        const r = await runTool('ffmpeg', ['-v','error','-i',path,'-f','s16le','pipe:1'], 10000);
        assert.equal(r.code, 0);
        return r.stdout;
      };
      const actual = await pcm(join(dir,folder,w.name));
      const reference = Buffer.alloc(w.samples * 2);
      for (const part of w.parts) (await pcm(part.path)).copy(reference, part.at * 2);
      assert.ok(actual.equals(reference));
    }
    assert.deepEqual(await write(), { path: out, reused: 2, created: 0 });
    assert.equal(await readFile(out, 'utf8'), s);
    assert.equal((await folders()).length, 1);
    assert.ok((await folders()).includes(folder));
    for (const [file, bytes] of originals) assert.ok(bytes.equals(await readFile(file)));
    const prev = await readFile(out);
    await writeFile(job.cameras[2].clips[1].path, 'не WAV');
    await assert.rejects(write());
    assert.ok(prev.equals(await readFile(out)));
    assert.equal((await folders()).length, 1);
  } finally { await cleanTemp(dir); }
});
