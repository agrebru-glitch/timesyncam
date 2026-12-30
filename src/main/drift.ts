// Выровненная копия звука: запись растягивается на найденный ход часов и проверяется по звуку.
// Копия пишется под временным именем и получает настоящее только после проверки — неудачная удаляется,
// исходные файлы не меняются никогда.
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, extname, join } from 'node:path';
import { conflictingCopies } from '../core/driftPairs.ts';
import { Stretcher } from '../core/resample.ts';
import { FINE_SR, gccPhat } from '../core/audioFeatures.ts';
import { CHECK_LEN, CHECK_OFFSET, DRIFT_FOLDER, canVerify, driftJobs, unsafeJoins, judgeImprovement } from '../core/driftExport.ts';
import type { AudioSyncResult } from '../core/audioSync.ts';
import type { Camera, SyncResult } from '../core/types.ts';
import type { DriftReview, DriftCheck, PairedLag, DriftJob, DriftRendered } from '../core/driftExport.ts';
import { audioSamples } from './audio.ts';
import { probe, spawnTool } from './ffmpeg.ts';

const ECHO_SPAN = 0.12;
const NEAR_ECHO = 0.01; // отражение у самого микрофона (4–6 мс) — не повод отбрасывать место, как и в сверке

// PCM той же разрядности, что у оригинала; сжатый звук — в 24 бита.
function pcmCodec(codec: string | undefined): string {
  return codec && /^pcm_(s16le|s24le|s32le|f32le)$/.test(codec) ? codec : 'pcm_s24le';
}

type Checkpoint = () => Promise<void>;
const proceed: Checkpoint = async () => {};

async function render(job: DriftJob, outPath: string, checkpoint: Checkpoint, onProgress: (frac: number) => void): Promise<{ durationSec: number }> {
  const info = await probe(job.path);
  const stream = info?.streams?.find((s) => s.codec_type === 'audio');
  if (!info || !stream?.channels || !stream.sample_rate) throw new Error('не удалось прочитать звук');
  const ch = stream.channels;
  const sr = Number(stream.sample_rate);
  const total = Math.max(1, Math.round(Number(info.format?.duration ?? stream.duration ?? 0) * sr));
  // BWF: время начала записи остаётся тем же — копия начинается там же, где оригинал.
  const tags = info.format?.tags ?? {};
  const meta: string[] = [];
  if (tags.time_reference) meta.push('-metadata', `time_reference=${tags.time_reference}`);
  if (tags.date) meta.push('-metadata', `origination_date=${tags.date}`);
  if (tags.creation_time && /^\d{2}:\d{2}:\d{2}$/.test(tags.creation_time)) meta.push('-metadata', `origination_time=${tags.creation_time}`);
  if (tags.encoded_by) meta.push('-metadata', `originator=${tags.encoded_by}`);
  meta.push('-metadata', `coding_history=${[tags.coding_history?.trim(), `A=PCM,F=${sr},T=TimesynCam drift ${job.ppm.toFixed(2)} ppm`].filter(Boolean).join('\r\n')}`);

  if (info.streams?.filter(s => s.codec_type === 'audio').length !== 1) throw new Error('несколько аудиопотоков');
  await checkpoint();
  const dec = spawnTool('ffmpeg', ['-v', 'error', '-i', job.path, '-map', '0:a:0', '-f', 'f32le', '-acodec', 'pcm_f32le', 'pipe:1']);
  const enc = spawnTool('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(sr), '-ac', String(ch), '-i', 'pipe:0', '-c:a', pcmCodec(stream.codec_name), '-write_bext', '1', '-rf64', 'auto', ...meta, '-f', 'wav', outPath]);
  let encErr = '';
  let pipeError: Error | null = null;
  enc.stderr.on('data', (d: Buffer) => {
    if (encErr.length < 4000) encErr += d.toString();
  });
  dec.stderr.on('data', () => {});
  const waitClose = (child: typeof enc) => new Promise<number | null>((resolve) => {
    child.once('error', (e) => {
      pipeError ??= e;
      resolve(null);
    });
    child.once('close', (code) => resolve(code));
  });
  const encDone = waitClose(enc);
  const decDone = waitClose(dec);
  enc.stdin.on('error', (e) => { pipeError ??= e; });
  const st = new Stretcher(ch, job.ratio);
  let rest = Buffer.alloc(0);
  let frames = 0;
  let finished = false;
  const write = async (f: Float32Array) => {
    if (!f.length) return;
    if (pipeError || enc.stdin.destroyed || enc.stdin.writableEnded) throw pipeError ?? new Error('поток записи закрыт');
    if (enc.stdin.write(Buffer.from(f.buffer, f.byteOffset, f.byteLength))) return;
    await new Promise<void>((resolve, reject) => {
      if (pipeError || enc.stdin.destroyed || enc.stdin.writableEnded) return reject(pipeError ?? new Error('поток записи закрыт'));
      const cleanup = () => {
        enc.stdin.off('drain', onDrain);
        enc.stdin.off('close', onFail);
        enc.stdin.off('error', onFail);
        enc.off('close', onFail);
      };
      const onDrain = () => { cleanup(); resolve(); };
      const onFail = (e?: unknown) => {
        cleanup();
        reject(e instanceof Error ? e : (pipeError ?? new Error('поток записи закрыт')));
      };
      enc.stdin.once('drain', onDrain);
      enc.stdin.once('close', onFail);
      enc.stdin.once('error', onFail);
      enc.once('close', onFail);
    });
  };
  try {
    for await (const chunk of dec.stdout as AsyncIterable<Buffer>) {
      await checkpoint();
      if (pipeError) throw pipeError;
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const usable = buf.length - (buf.length % (4 * ch));
      rest = Buffer.from(buf.subarray(usable));
      if (!usable) continue;
      const floats = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + usable));
      frames += floats.length / ch;
      await write(st.push(floats));
      onProgress(Math.min(1, frames / total));
    }
    await write(st.finish(frames));
    enc.stdin.end();
    const [decCode, encCode] = await Promise.all([decDone, encDone]);
    if (pipeError || decCode !== 0 || encCode !== 0) {
      const msg = (pipeError as Error | null)?.message;
      throw new Error(`ffmpeg: ${encErr.trim().split('\n').pop() || msg || 'ошибка записи'}`);
    }
    finished = true;
    return { durationSec: Stretcher.outputFrames(frames, job.ratio) / sr };
  } finally {
    if (!finished) {
      enc.stdin.destroy();
      try { dec.kill('SIGKILL'); } catch { /* ignore */ }
      try { enc.kill('SIGKILL'); } catch { /* ignore */ }
      await Promise.allSettled([decDone, encDone]);
    }
  }
}

const CHECK_CONFIDENCE = 8; // для проверки — строже, чем в сверке: пики 6–7 в гулком зале бывают ложными

// Только что записанную копию антивирус Windows может ещё держать открытой — тогда ffmpeg её не прочтёт.
async function readFresh(path: string, at: number, len: number, checkpoint: Checkpoint): Promise<Float32Array | null> {
  for (let i = 0; i < 4; i++) {
    await checkpoint();
    const x = await audioSamples(path, at, len, 0);
    if (x) return x;
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

// Контрольные окна не участвовали в оценке скорости. Проверяем исходный звук до записи
// большого WAV. Для сравнения оставляем те же фрагменты опоры, заново их не читаем.
type Sample = { check: DriftCheck; ref: Float32Array; before: number };

function measure(x: Float32Array, y: Float32Array) {
  const off = Math.round(ECHO_SPAN * FINE_SR);
  const g = gccPhat(x, y, FINE_SR, off, Math.round(CHECK_OFFSET * FINE_SR), off);
  if (!g || g.confidence < CHECK_CONFIDENCE) return null;
  if (g.rival >= 0.7 && Math.abs(g.lag - g.rivalLag) / FINE_SR > NEAR_ECHO) return null;
  return g.lag / FINE_SR;
}

async function originalSamples(job: DriftJob, duration: number, checkpoint: Checkpoint) {
  const len = job.checkSec ?? CHECK_LEN;
  const shift = duration * (1 - 1 / job.ratio) / 2;
  const samples: Sample[] = [];
  let lastAt = -1;
  let original: Float32Array | null = null;
  for (const c of job.checks) {
    if (c.refAt < ECHO_SPAN || c.at - shift < 0) continue;
    if (lastAt !== c.at) {
      await checkpoint();
      original = await audioSamples(job.path, c.at - shift, len, 0);
      lastAt = c.at;
    }
    if (!original || original.length < FINE_SR * len * 0.99) continue;
    await checkpoint();
    const ref = await audioSamples(c.refPath, c.refAt - ECHO_SPAN, len + 2 * ECHO_SPAN, c.refChannel, { start: c.refAudioStart ?? 0 });
    if (!ref || ref.length < FINE_SR * len) continue;
    const before = measure(original, ref);
    if (before !== null) samples.push({ check: c, ref, before });
  }
  return samples;
}

async function verifyCopy(path: string, samples: Sample[], len: number, checkpoint: Checkpoint) {
  const lags: PairedLag[] = [];
  let lastAt = -1;
  let copy: Float32Array | null = null;
  for (const { check: c, ref, before } of samples) {
    if (lastAt !== c.at) {
      copy = await readFresh(path, c.at, len, checkpoint);
      lastAt = c.at;
    }
    if (!copy || copy.length < FINE_SR * len * 0.99) continue;
    const lag = measure(copy, ref);
    if (lag !== null) lags.push({ refId: c.refId, at: c.at, before, lag });
  }
  return lags;
}

// В Windows только что записанный файл бывает занят ещё долю секунды — антивирусом или уходящим ffmpeg:
// публикация копии тогда падает с EBUSY/EPERM. Пробуем ещё раз, до двух секунд.
async function settle(op: () => Promise<void>): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await op();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 10 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

async function digest(path: string, checkpoint: Checkpoint) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    await checkpoint();
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function publishCopy(part: string, preferred: string, checkpoint: Checkpoint): Promise<string> {
  let hash: string | undefined;
  const ext = extname(preferred);
  const stem = preferred.slice(0, -ext.length);
  for (let n = 1; ; n++) {
    await checkpoint();
    const path = n === 1 ? preferred : `${stem} (${n})${ext}`;
    try {
      try {
        await link(part, path);
      } catch (e) {
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
        await settle(() => copyFile(part, path, constants.COPYFILE_EXCL));
      }
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const prev = await lstat(path);
      if (prev.isFile() && prev.size === (await lstat(part)).size) {
        hash ??= await digest(part, checkpoint);
        if (hash === await digest(path, checkpoint)) return path;
      }
    }
  }
}

// Проверка действует только для конкретного файла, в том числе после перезапуска рекордера.
export async function renderDriftCopies(jobs: DriftJob[], outDir: string, onProgress: (done: number) => void): Promise<DriftRendered[]> {
  const results: DriftRendered[] = [];
  for (const [i, job] of jobs.entries()) {
    results.push(await renderDriftCopy(job, outDir, f => onProgress(i + f * 0.9)));
    onProgress(i + 1);
  }
  return results;
}

type Pending = Map<string, { part: string; preferred: string; stamp: string }>;

export async function renderDriftCopy(job: DriftJob, outDir: string, onProgress: (frac: number) => void,
  checkpoint = proceed, pending?: Pending): Promise<DriftRendered> {
  const failed = { clipId: job.clipId, ok: false, checked: 0, residualMs: null };
  if (!job.checks.length || (job.durationSec && !canVerify(job.checks, job.durationSec, job.checkSec ?? CHECK_LEN))) {
    return { ...failed, reason: 'недостаточно контрольных участков одной опоры' };
  }
  const preferred = join(outDir, job.outName);
  const part = `${preferred}.${randomUUID()}.part`;
  let created = false;
  try {
    const len = job.checkSec ?? CHECK_LEN;
    const samples = job.durationSec ? await originalSamples(job, job.durationSec, checkpoint) : undefined;
    if (samples && !canVerify(samples.map(s => s.check), job.durationSec!, len)) {
      return { ...failed, checked: samples.length, reason: 'нет устойчивого общего звука в начале, середине и конце' };
    }
    await checkpoint();
    const folder = dirname(preferred);
    await mkdir(folder, { recursive: true });
    if (!(await lstat(folder)).isDirectory()) throw new Error('папка для копий заменена ссылкой');
    const file = await open(part, 'wx');
    created = true;
    await file.close();
    const { durationSec } = await render(job, part, checkpoint, onProgress);
    if (job.durationSec && Math.abs(job.durationSec - durationSec) > 0.005) {
      return { ...failed, reason: 'длительность исходной записи изменилась' };
    }
    const points = await verifyCopy(part, samples ?? await originalSamples(job, durationSec, checkpoint), len, checkpoint);
    const verdict = judgeImprovement(points, durationSec, job.ratio, job.checkSec);
    const base = {
      clipId: job.clipId,
      checked: verdict.checked,
      residualMs: verdict.worst === null ? null : verdict.worst * 1000,
      spreadMs: verdict.spread === null ? null : verdict.spread * 1000,
    };
    if (!verdict.ok) return { ...base, ok: false, reason: verdict.reason };
    if (pending) {
      pending.set(job.clipId, { part, preferred, stamp: await fileStamp(part) });
      created = false; // теперь за очистку отвечает prepareDrift, в том числе при отмене
      return { ...base, ok: true, durationSec };
    }
    const outPath = await publishCopy(part, preferred, checkpoint);
    return { ...base, ok: true, outPath, durationSec };
  } catch (e) {
    return { ...failed, reason: e instanceof Error ? e.message : String(e) };
  } finally {
    // Не держим гигабайты отклонённых WAV до окончания всей очереди.
    if (created) await settle(() => rm(part, { force: true })).catch(() => {});
  }
}


export async function fileStamp(path: string) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() || !(await lstat(dirname(path))).isDirectory()) throw new Error('недоступная копия');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

// Обработка по одной записи. Нельзя менять темп видео, уже исправленного WAV или
// записи, которую пользователь закрепил либо собирается сдвинуть вручную.
async function prepareCandidates(
  pending: Pending, paired: Set<string>,
  cameras: Camera[], sync: SyncResult, audio: AudioSyncResult, fixed: string[],
  progress: (done: number, total: number, file: string) => void, checkpoint = proceed,
): Promise<DriftReview[]> {
  const jobs = driftJobs(cameras, sync, audio);
  const unsafe = unsafeJoins(sync, jobs);
  const positions = new Map(sync.placements.map(p => [p.clipId, p.start]));
  const clips = new Map(cameras.flatMap(c => c.clips.map(k => [k.id, k] as const)));
  const uncertain = (id: string) => audio.unsure?.[id] || audio.rechecks?.[id] || audio.alone?.includes(id);
  const results: DriftReview[] = [];
  for (const [i, job] of jobs.entries()) {
    await checkpoint();
    const clip = clips.get(job.clipId)!;
    progress(i, jobs.length, clip.name);
    const checks = job.checks.filter(c => !uncertain(c.refId));
    const refs = [...new Set(checks.map(c => c.refId))].map(clipId => ({ clipId, start: positions.get(clipId)! }));
    const base = { clipId: clip.id, start: positions.get(clip.id)!, refs, ratio: job.ratio };
    const skip = (reason: string) => results.push({ ...base, ok: false, checked: 0, residualMs: null, reason });
    const dir = dirname(clip.path);
    if (unsafe.has(clip.id)) skip('появится наложение соседних клипов');
    else if (fixed.includes(job.deviceId) || uncertain(clip.id)) skip('позиция закреплена или требует проверки');
    else if (basename(dir).toLowerCase() === DRIFT_FOLDER.toLowerCase() ||
      clip.bwfHistory?.some(t => /TimesynCam drift/i.test(t))) skip('запись уже исправлена');
    else {
      const outName = basename(job.outName).replace(/[\\/:*?"<>|]/g, '_');
      const result = await renderDriftCopy({ ...job, checks, outName }, join(dir, DRIFT_FOLDER),
        f => progress(i + f * 0.9, jobs.length, clip.name), checkpoint, paired.has(clip.id) ? pending : undefined);
      await checkpoint();
      if (result.ok) {
        if (pending.has(clip.id)) results.push({ ...base, ...result });
        else if (result.outPath) {
          try {
            results.push({ ...base, ...result, stamp: await fileStamp(result.outPath) });
          } catch { skip('копия недоступна'); }
        } else skip('копия недоступна');
      } else {
        // Не переносим в отчёт ошибки файловой системы и ffmpeg с путями пользователя.
        const reason = result.reason;
        results.push({ ...base, ...result, reason: reason && !/[\\/:]/.test(reason) ? reason : 'не удалось создать WAV. Проверьте свободное место и доступ к папке' });
      }
    }
    progress(i + 1, jobs.length, '');
  }
  return results;
}

// Сначала проверяем каждую запись относительно независимой опоры. Связанные
// записи остаются временными, пока не известен результат всех участников.
export async function prepareDrift(
  cameras: Camera[], sync: SyncResult, audio: AudioSyncResult, fixed: string[],
  progress: (done: number, total: number, file: string) => void, checkpoint = proceed,
): Promise<DriftReview[]> {
  const links = audio.clockLinks ?? [];
  const paired = new Set(links.flatMap(l => [l.a, l.b]));
  const pending: Pending = new Map();
  try {
    const reviews = await prepareCandidates(pending, paired, cameras, sync, audio, fixed, progress, checkpoint);
    if (!pending.size) return reviews;
    const protect = () => {
      const blocked = conflictingCopies(links, sync.placements, reviews.filter(r => r.ok));
      for (const r of reviews) {
        const conflict = blocked.get(r.clipId);
        if (conflict) {
          r.ok = false;
          delete r.outPath;
          delete r.stamp;
          r.conflict = conflict;
          r.reason = 'Поправка нарушила бы совпадение с другой аудиодорожкой';
        }
      }
    };
    protect();
    for (const r of reviews) {
      const f = pending.get(r.clipId);
      if (!r.ok || !f) continue;
      await checkpoint();
      try {
        if (await fileStamp(f.part) !== f.stamp) throw new Error('Копия изменилась');
        const path = await publishCopy(f.part, f.preferred, checkpoint);
        // При публикации через жёсткую ссылку удаление временного имени меняет ctime.
        await settle(() => rm(f.part, { force: true }));
        pending.delete(r.clipId);
        r.stamp = await fileStamp(path);
        r.outPath = path;
      } catch {
        await checkpoint();
        r.ok = false;
        r.reason = 'Не удалось сохранить проверенный WAV';
        // Если один WAV недоступен, другой нельзя автоматически включать в одиночку.
        protect();
      }
    }
    return reviews;
  } finally {
    for (const f of pending.values()) await settle(() => rm(f.part, { force: true })).catch(() => {});
  }
}
