import { lstat, mkdtemp, open, rename, rm, rmdir, stat, statfs, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { planExport, sampleBytes, timelineXml, trackBytes, WAVE_FOLDER, type TimelineExport, type WaveTrack } from '../core/recorderExport.ts';
import type { ExportProgress, SavedTimeline, WaveNotice } from '../core/recorderExport.ts';
import { assertUnchanged, findWaves, INDEX, inspectWave, type WaveIndex } from './waveReuse.ts';
import { probe, spawnTool } from './ffmpeg.ts';

function tool(args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawnTool('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', ...args]);
  const stop = () => { child.kill('SIGKILL'); };
  signal.addEventListener('abort', stop, { once: true });
  child.stderr.resume();
  const done = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      resolve(code === 0);
    });
  });
  return { child, done, stop };
}

// Читаем по одному файлу. В памяти только буферы потока. Никакого изменения скорости, громкости или сведения.
async function render(w: WaveTrack, out: string, signal: AbortSignal, progress: (bytes: number) => void) {
  const block = sampleBytes(w.codec) * w.channels;
  const silence = Buffer.alloc(65536);
  function* zeros(samples: number) {
    for (let n = samples * block; n > 0; n -= silence.length) {
      signal.throwIfAborted();
      yield silence.subarray(0, Math.min(n, silence.length));
    }
  }
  async function* pcm() {
    let pos = 0;
    for (const part of w.parts) {
      signal.throwIfAborted();
      const before = await lstat(part.path);
      const streams = (await probe(part.path))?.streams?.filter(s => s.codec_type === 'audio');
      if (!before.isFile() || streams?.length !== 1 || streams[0].channels !== w.channels || Number(streams[0].sample_rate) !== w.rate) {
        throw new Error('Формат звука изменился или файл недоступен. Добавьте запись заново.');
      }
      yield* zeros(part.at - pos);
      const dec = tool(['-i', part.path, '-map', '0:a:0', '-c:a', 'pcm_' + w.codec, '-f', w.codec, 'pipe:1'], signal);
      dec.child.stdin.end();
      let bytes = 0;
      try {
        for await (const chunk of dec.child.stdout as AsyncIterable<Buffer>) {
          signal.throwIfAborted();
          const take = Math.min(chunk.length, part.take * block - bytes);
          if (take > 0) { yield chunk.subarray(0, take); progress(take); }
          bytes += chunk.length;
        }
        const after = await lstat(part.path);
        if (!await dec.done || bytes !== part.length * block || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
          throw new Error('Запись прочитана не полностью или изменилась. Проверьте исходные файлы.');
        }
      } finally {
        dec.stop();
        await dec.done;
      }
      pos = part.at + part.take;
    }
    yield* zeros(w.samples - pos);
  }

  const enc = tool(['-n', '-f', w.codec, '-ar', String(w.rate), '-ac', String(w.channels), '-i', 'pipe:0',
    '-map', '0:a:0', '-c:a', 'copy', '-rf64', 'auto', '-f', 'wav', out], signal);
  enc.child.stdout.resume();
  try {
    await pipeline(pcm(), enc.child.stdin, { signal });
    if (!await enc.done) throw new Error('Не удалось записать WAV. Проверьте свободное место.');
  } finally {
    enc.stop();
    await enc.done;
  }
  const audio = (await probe(out))?.streams?.find(s => s.codec_type === 'audio');
  if (audio?.channels !== w.channels || Number(audio.sample_rate) !== w.rate || Math.round(Number(audio.duration) * w.rate) !== w.samples) {
    throw new Error('Проверка записанного WAV не прошла. Таймлиния не сохранена.');
  }
}

// Не даём заменить исходный файл или XML камеры, даже если его выбрали вручную.
async function destination(path: string) {
  const stat = await lstat(path, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return null;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Выберите отдельный файл для таймлинии.');
  const handle = await open(path, 'r');
  try {
    const header = Buffer.alloc(512);
    await handle.read(header, 0, header.length, 0);
    if (!/^<\?xml[^>]+>\s*<!DOCTYPE (xmeml|fcpxml)>\s*<\1\b/.test(header.toString())) {
      throw new Error('Здесь уже есть другой файл. Выберите новое имя таймлинии.');
    }
  } finally { await handle.close(); }
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/');
}

// Несколько карт могут быть скопированы в разные каталоги одного тома.
async function checkSpace(needed: Map<string, number>) {
  const totals = new Map<bigint, number>();
  for (const [dir, bytes] of needed) {
    const { dev } = await stat(dir, { bigint: true });
    const total = (totals.get(dev) ?? 0) + bytes;
    totals.set(dev, total);
    const fs = await statfs(dir).catch(() => null);
    if (fs && fs.blocks && fs.bavail * fs.bsize < total) {
      throw new Error('Недостаточно места для WAV на диске с исходниками. Освободите место или отключите точный звук. Папка — ' + dir);
    }
  }
}

export async function saveTimeline(path: string, job: TimelineExport, signal: AbortSignal,
  progress: (state: ExportProgress) => void, confirm: (notice: WaveNotice) => Promise<boolean>,
  driftCopies: ReadonlySet<string> = new Set()): Promise<SavedTimeline | null> {
  const plan = planExport(job);
  if (extname(path).toLowerCase() !== (job.fcpxml ? '.fcpxml' : '.xml') ||
      job.cameras.some(c => c.clips.some(k => resolve(k.path).toLowerCase() === resolve(path).toLowerCase()))) {
    throw new Error('Выберите отдельный файл для таймлинии с правильным расширением.');
  }
  const target = await destination(path);
  const dir = dirname(path);
  const tmp = join(dir, '.timesyncam-' + randomUUID() + '.tmp');
  const folders = new Map<string, { path: string; records: WaveIndex }>();
  const paths: string[] = [];
  const created: string[] = [];
  let committed = false;
  let reused = 0;
  try {
    signal.throwIfAborted();
    if (job.precise) {
      if (plan.blocked || !plan.waves.length || !Number.isSafeInteger(plan.bytes)) throw new Error(plan.blocked || 'Нет записей для WAV.');
      const { entries, bytes, checked } = await findWaves(plan.waves, job.opts.rate, signal,
        percent => progress({ checking: true, percent }), driftCopies);
      signal.throwIfAborted();
      reused = entries.filter(e => e.file).length;
      if (bytes) {
        const needed = new Map<string, number>();
        for (const { dir, file, track } of entries) {
          if (!file) needed.set(dir, (needed.get(dir) ?? 0) + trackBytes(track));
        }
        await checkSpace(needed);
        signal.throwIfAborted();
        if (!await confirm({ reused, created: entries.length - reused, bytes, directories: [...needed.keys()] })) return null;
        await assertUnchanged(checked.values(), signal);
        for (const dir of needed.keys()) {
          signal.throwIfAborted();
          try {
            folders.set(dir, { path: await mkdtemp(join(dir, WAVE_FOLDER)), records: {} });
          } catch {
            throw new Error('Не удалось создать подпапку для WAV. Проверьте доступ на запись и место на диске с исходниками. Папка — ' + dir);
          }
        }
      }
      let total = 0, last = -1;
      for (const { track, dir, key, file } of entries) {
        signal.throwIfAborted();
        if (file) { paths.push(file); continue; }
        const folder = folders.get(dir)!;
        const out = join(folder.path, track.name);
        created.push(out);
        const update = (n: number) => {
          total += n;
          const percent = Math.min(99, Math.floor(total * 100 / bytes));
          if (last !== percent) { last = percent; progress({ checking: false, percent }); }
        };
        update(0);
        await render(track, out, signal, update);
        const written = await inspectWave(out, signal);
        folder.records[key] = written.hash;
        checked.set(out, written);
        paths.push(out);
      }
      for (const folder of folders.values()) {
        const index = join(folder.path, INDEX);
        created.push(index);
        await writeFile(index, JSON.stringify(folder.records), { flag: 'wx' });
      }
      await assertUnchanged(checked.values(), signal);
    }
    signal.throwIfAborted();
    await writeFile(tmp, timelineXml(job, paths, plan), { flag: 'wx' });
    if (target !== await destination(path)) throw new Error('Файл таймлинии изменился. Выберите другое имя.');
    signal.throwIfAborted();
    await rename(tmp, path);
    committed = true;
    return { path, reused, created: paths.length - reused };
  } finally {
    if (!committed) {
      // Отключение одной карты не должно мешать уборке на остальных. Старые WAV не трогаем.
      for (const file of [tmp, ...created]) await rm(file, { force: true }).catch(() => {});
      for (const folder of folders.values()) await rmdir(folder.path).catch(() => {});
    }
  }
}
