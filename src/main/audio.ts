// Звук для сверки камер и волны на таймлинии. ffmpeg вынимает нужный кусок звука, ядро считает отпечаток.
import { AUDIO_SAMPLE_RATE, peakDb, SILENCE_DB, WAVE_RATE } from '../core/audioSync.ts';
import type { AudioPiece } from '../core/audioSync.ts';
import { BandEnergy, channelsDiffer, FEAT_RATE, FEAT_SR, FINE_SR, featuresFromEnergy, pickChannel } from '../core/audioFeatures.ts';
import { runTool, spawnTool } from './ffmpeg.ts';
import { stat } from 'node:fs/promises';

const featCache = new Map<string, AudioPiece>();
const featInflight = new Map<string, Promise<AudioPiece | null>>();
const waves = new Map<string, Uint8Array>();
const waveInflight = new Map<string, Promise<Uint8Array | null>>();
const wholeCache = new Map<string, { piece: AudioPiece; bytes: number }>();
const wholeInflight = new Map<string, Promise<AudioPiece | null>>();
const WHOLE_CACHE_BYTES = 192 * 1024 * 1024;
const SAMPLE_CACHE_BYTES = 48 * 1024 * 1024;
const sampleCache = new Map<string, Float32Array>();
let sampleBytes = 0;
let wholeBytes = 0;
let cacheGeneration = 0;
const CACHE_LIMIT = 400;
const WAVE_CACHE_LIMIT = 500;
const STREAM_IDLE_MS = 120_000;
const WAVE_FLOOR_DB = -54;

// Данные по тому же пути могут измениться между запусками синхронизации.
async function audioKey(path: string, ...params: (number | string)[]): Promise<string | null> {
  const file = await stat(path).catch(() => null);
  if (!file?.isFile()) return null;
  return JSON.stringify([path, file.size, file.mtimeMs, file.ctimeMs, ...params]);
}

function toFloat32(buf: Buffer): Float32Array {
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + Math.floor(buf.length / 4) * 4));
}

// Перемотка: быстрая — до секунды перед нужным местом, последняя секунда — точная, с разбором звука.
// Быстрая перемотка в AAC (M4A, звук телефонов, GoPro, DJI) попадает на границу блока по 1024 сэмпла
// и ошибается на 5–20 мс; точная последняя секунда это исправляет и почти ничего не стоит.
export function seekArgs(startSec: number, durSec: number | null): { input: string[]; output: string[] } {
  const len = durSec !== null ? ['-t', durSec.toFixed(4)] : [];
  if (startSec <= 0) return { input: [], output: len };
  const fast = Math.max(0, startSec - 1);
  return { input: fast > 0 ? ['-ss', fast.toFixed(4)] : [], output: ['-ss', (startSec - fast).toFixed(4), ...len] };
}

// Где в клипе первый сэмпл звука. У части телефонов звук в файле начинается позже видео (realme — на 0,22 с):
// разбор с начала файла отдаёт звук с первого сэмпла, а перемотка -ss считает от начала файла — без поправки
// разбор целиком и окна расходятся на этот сдвиг. Поэтому все разборы идут по времени клипа, а до первого сэмпла
// звука — тишина. copy — звук, вынутый из клипа в отдельный файл (расширенный отчёт): его время начинается
// с первого сэмпла.
export interface AudioTiming {
  start: number;
  copy?: boolean;
}

export const clipTiming = (c: { audioStartSec?: number }): AudioTiming => ({ start: c.audioStartSec ?? 0 });

function withSilence(data: Float32Array, samples: number): Float32Array {
  const out = new Float32Array(samples + data.length);
  out.set(data, samples);
  return out;
}

// channels и sr — какими выходят сэмплы: тишина спереди должна быть в том же виде.
async function decode(path: string, startSec: number, durSec: number | null, args: string[], sr: number, channels: number, timing?: AudioTiming): Promise<Float32Array | null> {
  const first = timing?.start ?? 0;
  const pad = Math.max(0, first - startSec);
  const len = durSec === null ? null : durSec - pad;
  const silence = Math.round(pad * sr) * channels;
  if (len !== null && len <= 0) return new Float32Array(Math.round((durSec ?? 0) * sr) * channels);
  // Место в самом файле: у звука, вынутого в отдельный файл, время сдвинуто на начало звука в клипе.
  const from = Math.max(startSec, first) - (timing?.copy ? first : 0);
  const { input, output } = seekArgs(from, len);
  try {
    const r = await runTool('ffmpeg', ['-v', 'error', ...input, '-vn', '-i', path, ...output, '-vn', ...args, '-f', 'f32le', 'pipe:1'], 180000);
    if (r.code !== 0 || r.stdout.length < 4) return null;
    const data = toFloat32(r.stdout);
    return silence ? withSilence(data, silence) : data;
  } catch {
    return null;
  }
}

// Отпечаток звука: оба канала по отдельности, программа берёт тот, где звук чётче.
export async function audioFeatures(path: string, startSec: number, durSec: number, timing?: AudioTiming): Promise<AudioPiece | null> {
  const start = Math.max(0, startSec);
  const dur = durSec - (start - startSec);
  if (dur <= 0.5) return null;
  const first = timing?.start ?? 0;
  const copy = timing?.copy ? 1 : 0;
  const generation = cacheGeneration;
  const key = await audioKey(path, first, copy, start, dur);
  if (!key || generation !== cacheGeneration) return null;
  const hit = featCache.get(key);
  if (hit) return hit;
  const existing = featInflight.get(key);
  if (existing) return existing;
  const job = (async (): Promise<AudioPiece | null> => {
    const inter = await decode(path, start, dur, ['-ac', '2', '-ar', String(FEAT_SR)], FEAT_SR, 2, timing);
    if (!inter) return null;
    const n = Math.floor(inter.length / 2);
    const ch = [new Float32Array(n), new Float32Array(n)];
    for (let i = 0; i < n; i++) {
      ch[0][i] = inter[2 * i];
      ch[1][i] = inter[2 * i + 1];
    }
    const picked = pickChannel(ch, FEAT_SR, peakDb, SILENCE_DB);
    const piece: AudioPiece = { feat: picked.feat, peakDb: picked.peakDb, channel: picked.channel };
    if (generation !== cacheGeneration) return piece;
    if (featCache.size >= CACHE_LIMIT) featCache.delete(featCache.keys().next().value!);
    featCache.set(key, piece);
    return piece;
  })().finally(() => {
    if (featInflight.get(key) === job) featInflight.delete(key);
  });
  featInflight.set(key, job);
  return job;
}

// Отпечаток всего файла — для сверки «все со всеми». Звук читается потоком, по кускам, и сразу
// превращается в громкость по полосам для обоих каналов; берётся канал, где атаки звука чётче.
// Недавние отпечатки ускоряют повторную сверку в пределах бюджета памяти.
export type WatchPause = (change: (paused: boolean) => void) => () => void;
export async function audioWholeFeatures(path: string, durationSec: number, timing?: AudioTiming,
  progress?: (seconds: number) => void, watchPause?: WatchPause): Promise<AudioPiece | null> {
  const first = timing?.start ?? 0;
  const generation = cacheGeneration;
  const key = await audioKey(path, durationSec, first);
  if (!key || generation !== cacheGeneration) return null;
  const hit = wholeCache.get(key);
  if (hit) {
    wholeCache.delete(key);
    wholeCache.set(key, hit);
    return hit.piece;
  }
  const pending = wholeInflight.get(key);
  if (pending) return pending;
  const job = readWhole(path, durationSec, first, progress, watchPause).then((piece) => {
    if (!piece || generation !== cacheGeneration) return piece;
    const bytes = piece.feat.data.byteLength + (piece.alt?.feat.data.byteLength ?? 0);
    if (bytes <= WHOLE_CACHE_BYTES) {
      for (const [oldKey, old] of wholeCache) {
        if (wholeBytes + bytes <= WHOLE_CACHE_BYTES) break;
        wholeCache.delete(oldKey);
        wholeBytes -= old.bytes;
      }
      wholeCache.set(key, { piece, bytes });
      wholeBytes += bytes;
    }
    return piece;
  }).finally(() => {
    if (wholeInflight.get(key) === job) wholeInflight.delete(key);
  });
  wholeInflight.set(key, job);
  return job;
}

// first — где в клипе первый сэмпл звука: до него — тишина, чтобы отпечаток шёл по времени клипа.
function readWhole(path: string, durationSec: number, first: number, progress?: (seconds: number) => void,
  watchPause?: WatchPause): Promise<AudioPiece | null> {
  return new Promise((resolve) => {
    const expected = Math.ceil(durationSec * FEAT_RATE) + 16;
    const ch = [new BandEnergy(FEAT_SR, expected)];
    const silence = Math.round(first * FEAT_SR);
    if (silence > 0) ch[0].push(new Float32Array(silence));
    let rest: Buffer = Buffer.alloc(0);
    let same = true; // каналы одинаковые по всему файлу (моно, разложенное на два) — второй не берём
    const child = spawnTool('ffmpeg', ['-v', 'error', '-i', path, '-vn', '-ac', '2', '-ar', String(FEAT_SR), '-f', 'f32le', 'pipe:1']);
    let settled = false;
    let paused = false;
    let unwatch: (() => void) | undefined;
    const done = (res: AudioPiece | null) => {
      if (settled) return;
      settled = true;
      unwatch?.();
      clearTimeout(timer);
      resolve(res);
    };
    const kill = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done(null);
    };
    let timer = setTimeout(kill, STREAM_IDLE_MS);
    const bump = () => {
      clearTimeout(timer);
      if (!paused && !settled) timer = setTimeout(kill, STREAM_IDLE_MS);
    };
    child.stderr.on('data', () => bump());
    child.stdout.on('data', (d: Buffer) => {
      bump();
      const buf = rest.length ? Buffer.concat([rest, d]) : d;
      const usable = Math.floor(buf.length / 8) * 8;
      rest = buf.subarray(usable);
      const inter = buf.byteOffset % 4 === 0
        ? new Float32Array(buf.buffer, buf.byteOffset, usable / 4)
        : new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + usable));
      const n = inter.length / 2;
      const l = new Float32Array(n);
      let r = ch.length === 2 ? new Float32Array(n) : null;
      for (let i = 0; i < n; i++) {
        l[i] = inter[2 * i];
        const right = inter[2 * i + 1];
        // Даже малое различие важно, если каналы разойдутся позже.
        // Порог для выбора запасного канала при этом остаётся прежним.
        if (!r && l[i] !== right) {
          ch.push(ch[0].fork());
          r = l.slice();
        }
        if (r) r[i] = right;
        if (same && Math.abs(l[i] - right) > 1e-6) same = false;
      }
      ch[0].push(l);
      if (r) ch[1].push(r);
      progress?.(ch[0].frames / FEAT_RATE);
    });
    // Канал до FFmpeg ограничен по объёму. При паузе не накапливаем
    // оставшийся звук в памяти и не обрываем процесс по тайм-ауту.
    unwatch = watchPause?.(value => {
      paused = value;
      if (value) child.stdout.pause();
      else child.stdout.resume();
      bump();
    });
    child.on('error', () => done(null));
    child.on('close', (code) => {
      if (code !== 0 || ch[0].frames < 2) return done(null);
      const db = (peak: number) => (peak > 0 ? 20 * Math.log10(peak) : -200);
      const cands = (same ? [0] : [0, 1]).map((i) => ({ i, peakDb: db(ch[i].peak), raw: featuresFromEnergy(ch[i].energy(), ch[i].frames) }));
      const loud = cands.filter((c) => c.peakDb >= SILENCE_DB);
      const best = (loud.length ? loud : cands).reduce((a, b) => (b.raw.clarity > a.raw.clarity ? b : a));
      // Оба канала звучат и местами несут разный звук — второй канал хранится запасным: сверка пробует его, если по
      // основному пара не нашлась. Какой канал слышит общий звук, может меняться по ходу записи: у рекордера тестера
      // церемонию слышал только левый, а «чётче в целом» за 7,7 ч был правый.
      const other = loud.length === 2 ? loud.find((c) => c !== best)! : null;
      const alt = other && channelsDiffer(best.raw.feat, other.raw.feat) ? { feat: other.raw.feat, channel: other.i } : undefined;
      done({ feat: best.raw.feat, peakDb: Math.max(...cands.map((c) => c.peakDb)), channel: best.i, ...(alt ? { alt } : {}) });
    });
  });
}

// После совпадения в моносумме проверяем каналы раздельно (чередуются L, R).
export async function spectralSamples(path: string, startSec: number, durSec: number, timing?: AudioTiming, stereo = false) {
  const channels = stereo ? 2 : 1;
  return decode(path, startSec, durSec, ['-ac', String(channels), '-ar', '8000'], 8000, channels, timing);
}

// Волна выбранного канала на 48 кГц — для точной сверки.
export async function audioSamples(path: string, startSec: number, durSec: number, channel: number, timing?: AudioTiming): Promise<Float32Array | null> {
  if (startSec < 0 || durSec <= 0) return null;
  return decode(path, startSec, durSec, ['-af', `pan=mono|c0=c${channel === 1 ? 1 : 0}`, '-ar', String(FINE_SR)], FINE_SR, 1, timing);
}

export function sampleKey(path: string, startSec: number, durSec: number, channel: number, timing?: AudioTiming) {
  const first = timing?.start ?? 0;
  // Разные вычисления времени иногда дают ровно одну команду FFmpeg.
  // При дополнении тишиной и у копий сохраняем точные исходные координаты.
  const start = startSec >= 0 && startSec >= first && !timing?.copy
    ? JSON.stringify(seekArgs(startSec, durSec)) : startSec;
  return audioKey(path, start, durSec, channel, first, timing?.copy ? 1 : 0);
}

// Только для очереди синхронизации. Предпросмотр и контроль экспорта
// по-прежнему читают напрямую.
export async function syncSamples(path: string, startSec: number, durSec: number, channel: number, timing?: AudioTiming) {
  const generation = cacheGeneration;
  const key = await sampleKey(path, startSec, durSec, channel, timing);
  if (!key || generation !== cacheGeneration) return null;
  const hit = sampleCache.get(key);
  if (hit) {
    sampleCache.delete(key);
    sampleCache.set(key, hit);
    return hit.slice();
  }
  const samples = await audioSamples(path, startSec, durSec, channel, timing);
  if (samples?.length && samples.byteLength <= SAMPLE_CACHE_BYTES &&
      generation === cacheGeneration && !sampleCache.has(key)) {
    for (const [k, old] of sampleCache) {
      if (sampleBytes + samples.byteLength <= SAMPLE_CACHE_BYTES && sampleCache.size < CACHE_LIMIT) break;
      sampleCache.delete(k);
      sampleBytes -= old.byteLength;
    }
    sampleCache.set(key, samples.slice());
    sampleBytes += samples.byteLength;
  }
  return samples;
}

// Звук для предпросмотра: моно 48 кГц, кусок клипа по его времени. Плеер ставит куски всех дорожек на общие
// часы — с точностью до сэмпла, чтобы на слух было слышно, совпали записи или двоятся.
export const PREVIEW_SR = 48000;
export function audioPreview(path: string, startSec: number, durSec: number, timing?: AudioTiming): Promise<Float32Array | null> {
  return decode(path, Math.max(0, startSec), Math.max(0.01, durSec), ['-ac', '1', '-ar', String(PREVIEW_SR)], PREVIEW_SR, 1, timing);
}

// Волна всего клипа считается потоком по 80 сэмплов (100 точек/с), чтобы на длинных записях не держать в RAM гигабайты PCM.
function streamWaveform(path: string, first: number, copy: boolean): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    const hop = Math.round(AUDIO_SAMPLE_RATE / WAVE_RATE);
    const out: number[] = [];
    let inBucket = 0;
    let peak = 0;
    const pushPeak = (p: number) => {
      const db = p > 0 ? 20 * Math.log10(p) : -200;
      out.push(Math.round(Math.max(0, Math.min(1, (db - WAVE_FLOOR_DB) / -WAVE_FLOOR_DB)) * 255));
    };
    const silenceSamples = Math.max(0, Math.round(first * AUDIO_SAMPLE_RATE));
    const wholeSilence = Math.floor(silenceSamples / hop);
    for (let i = 0; i < wholeSilence; i++) out.push(0);
    inBucket = silenceSamples % hop;
    const from = Math.max(0, first) - (copy ? first : 0);
    const { input, output } = seekArgs(from, null);
    const child = spawnTool('ffmpeg', ['-v', 'error', ...input, '-vn', '-i', path, ...output, '-vn', '-ac', '1', '-ar', String(AUDIO_SAMPLE_RATE), '-f', 'f32le', 'pipe:1']);
    let rest: Buffer = Buffer.alloc(0);
    let anySample = false;
    let settled = false;
    const done = (res: Uint8Array | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const kill = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done(null);
    };
    let timer = setTimeout(kill, STREAM_IDLE_MS);
    const bump = () => {
      clearTimeout(timer);
      timer = setTimeout(kill, STREAM_IDLE_MS);
    };
    child.stderr.on('data', () => bump());
    child.stdout.on('data', (d: Buffer) => {
      bump();
      const buf = rest.length ? Buffer.concat([rest, d]) : d;
      const usable = Math.floor(buf.length / 4) * 4;
      rest = buf.subarray(usable);
      if (!usable) return;
      const samples = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + usable));
      if (samples.length) anySample = true;
      for (let i = 0; i < samples.length; i++) {
        const v = Math.abs(samples[i]);
        if (v > peak) peak = v;
        if (++inBucket >= hop) {
          pushPeak(peak);
          peak = 0;
          inBucket = 0;
        }
      }
    });
    child.on('error', () => done(null));
    child.on('close', (code) => {
      if (code !== 0 || !anySample) return done(null);
      if (inBucket > 0) pushPeak(peak);
      done(new Uint8Array(out));
    });
  });
}

// Волна всего клипа для таймлинии. Считается один раз на клип и хранится, пока программа открыта.
export async function audioWaveform(path: string, timing?: AudioTiming): Promise<Uint8Array | null> {
  const first = timing?.start ?? 0;
  const copy = timing?.copy ? 1 : 0;
  const generation = cacheGeneration;
  const key = await audioKey(path, first, copy);
  if (!key || generation !== cacheGeneration) return null;
  const hit = waves.get(key);
  if (hit) return hit;
  const existing = waveInflight.get(key);
  if (existing) return existing;
  const job = streamWaveform(path, first, copy === 1).then((peaks) => {
    if (peaks && generation === cacheGeneration) {
      if (waves.size >= WAVE_CACHE_LIMIT) waves.delete(waves.keys().next().value!);
      waves.set(key, peaks);
    }
    return peaks;
  }).finally(() => {
    if (waveInflight.get(key) === job) waveInflight.delete(key);
  });
  waveInflight.set(key, job);
  return job;
}

// Новый проект: прочитанный звук и волны старого больше не нужны.
export function clearAudioCaches(): void {
  sampleCache.clear();
  sampleBytes = 0;
  featCache.clear();
  featInflight.clear();
  waves.clear();
  waveInflight.clear();
  cacheGeneration += 1;
  wholeCache.clear();
  wholeInflight.clear();
  wholeBytes = 0;
}
