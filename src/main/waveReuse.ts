import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isWaveFolder, trackBytes, type WaveTrack } from '../core/recorderExport.ts';
import type { Rate } from '../core/types.ts';

// Храним только контрольные суммы. Имена и пути берём из текущей раскладки, никогда из чужого JSON.
export const INDEX = '.timesyncam-v1.json';
export type WaveIndex = Record<string, string>;
type Checked = { path: string; stamp: string; hash: string };
type Candidate = { folder: string; hash: string };

async function indexFolders(dir: string, signal: AbortSignal) {
  const found = new Map<string, Candidate[]>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    signal.throwIfAborted();
    if (!entry.isDirectory() || !isWaveFolder(entry.name)) continue;
    const folder = join(dir, entry.name);
    const file = join(folder, INDEX);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size > 8 * 1024 * 1024 || !(await lstat(folder)).isDirectory()) continue;
      const records = JSON.parse(await readFile(file, 'utf8'));
      for (const [key, hash] of Object.entries(records)) {
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(key) || !/^[a-f0-9]{64}$/.test(hash)) continue;
        const list = found.get(key) ?? [];
        list.push({ folder, hash });
        found.set(key, list);
      }
    } catch { /* Папки без индекса или с повреждённым индексом пропускаем. */ }
  }
  return found;
}

async function stamp(path: string) {
  const s = await lstat(path, { bigint: true });
  if (!s.isFile()) throw new Error('Вместо записи найден другой объект. Проверьте звуковые файлы.');
  return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs, s.nlink].join('/');
}

// Считываем последовательно и небольшими порциями. Даже замена файла с сохранением даты и размера
// меняет ключ. Перед публикацией XML ещё раз исключаем смену файлов во время проверки или записи.
export async function inspectWave(path: string, signal: AbortSignal, progress?: (n: number) => void): Promise<Checked> {
  const before = await stamp(path);
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024, signal }) as AsyncIterable<Buffer>) {
    sum.update(chunk);
    progress?.(chunk.length);
  }
  if (before !== await stamp(path)) throw new Error('Звук изменился во время проверки. Повторите экспорт.');
  return { path, stamp: before, hash: sum.digest('hex') };
}

export async function assertUnchanged(files: Iterable<Checked>, signal: AbortSignal) {
  for (const f of files) {
    signal.throwIfAborted();
    if (f.stamp !== await stamp(f.path)) throw new Error('Звуковой файл изменился. Повторите экспорт.');
  }
}

export async function findWaves(tracks: WaveTrack[], rate: Rate, signal: AbortSignal,
  onPercent: (percent: number) => void, driftCopies: ReadonlySet<string>) {
  const indexes = new Map<string, Map<string, Candidate[]>>();
  const checked = new Map<string, Checked>();
  const entries: { track: WaveTrack; dir: string; key: string; file?: string }[] = [];
  let bytes = 0;
  let previous = -1;
  for (const track of tracks) {
    // Сохраняем стык целым даже при смене карты. Учитываем только подтверждённые копии
    // из TimesynCam Drift, а не случайное совпадение имени пользовательской папки.
    const source = track.parts[0].path;
    const dir = driftCopies.has(source) ? dirname(dirname(source)) : dirname(source);
    const index = indexes.get(dir) ?? await indexFolders(dir, signal);
    indexes.set(dir, index);
    const parts = [];
    const size = trackBytes(track);
    let read = 0;
    const report = (n: number) => {
      read += n;
      const pc = Math.floor(100 * (entries.length + Math.min(read / (2 * size), .99)) / tracks.length);
      if (pc > previous) { previous = pc; onPercent(pc); }
    };
    for (const part of track.parts) {
      signal.throwIfAborted();
      const f = checked.get(part.path) ?? await inspectWave(part.path, signal, report);
      checked.set(part.path, f);
      parts.push([f.hash, part.at, part.length, part.take]);
    }
    // Не зависим от временных ID клипов, названия проекта и разрешения видео.
    const key = createHash('sha256').update(JSON.stringify([
      'pcm-v1', rate.num, rate.den, track.name, track.frame, track.rate, track.channels, track.codec, track.samples, parts,
    ])).digest('hex');
    let file: string | undefined;
    for (const candidate of index.get(key) ?? []) {
      signal.throwIfAborted();
      const path = join(candidate.folder, track.name);
      try {
        const s = await lstat(path);
        if (!s.isFile() || s.nlink !== 1 || s.size < size || checked.has(path)) continue;
        const f = await inspectWave(path, signal, report);
        if (candidate.hash !== f.hash) continue;
        checked.set(path, f);
        file = path;
        break;
      } catch { signal.throwIfAborted(); }
    }
    if (!file) bytes += size;
    entries.push({ track, dir, key, file });
  }
  return { entries, bytes, checked };
}
