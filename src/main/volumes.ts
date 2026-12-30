// Сведения живут только в рамках текущей операции. После замены диска
// буква или имя точки монтирования может достаться другому устройству.
import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import type { Medium } from '../core/readQueue.ts';

const unknown: Medium = { id: '?', kind: 'unknown' };
const timeoutMs = 4000;

function command(file: string, args: string[], input: string, signal: AbortSignal): Promise<string> {
  return new Promise(resolve => {
    const child = execFile(file, args, { windowsHide: true, signal, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (err, output) => resolve(err ? '' : output));
    // Например, утилита недоступна или проверка отменена во время записи.
    child.stdin?.on('error', () => resolve(''));
    child.stdin?.end(input);
  });
}

export function windowsMedia(output: string, count: number): Medium[] {
  const lines = output.trimEnd().split(/\r?\n/);
  if (lines.length !== count) return [];
  return lines.map(line => {
    const m = /^(\d+) (fast|slow|unknown)$/.exec(line);
    if (!m) return unknown;
    return { id: 'win-' + m[1], kind: m[2] === 'fast' ? 'ssd' : m[2] === 'slow' ? 'hdd' : 'unknown' };
  });
}

interface DiskInfo {
  SolidState?: boolean;
  VirtualOrPhysical?: string;
  WholeDisk?: boolean;
  Fusion?: boolean;
  ParentWholeDisk?: string;
  APFSContainerReference?: string;
  APFSPhysicalStores?: { APFSPhysicalStore?: string; DeviceIdentifier?: string }[];
}

export async function macMedium(device: string, info: (disk: string) => Promise<DiskInfo>): Promise<Medium> {
  if (!/^disk\d+(s\d+)*$/.test(device)) return unknown;
  const volume = await info(device);
  if (volume.Fusion) return unknown;
  let disk = volume.WholeDisk ? device : volume.ParentWholeDisk;
  if (volume.APFSContainerReference || volume.APFSPhysicalStores) {
    // Один контейнер может объединять HDD и SSD (Fusion Drive).
    const ref = volume.APFSContainerReference;
    const container = !volume.APFSPhysicalStores && ref && ref !== device && /^disk\d+$/.test(ref)
      ? await info(ref) : volume;
    if (container.Fusion) return unknown;
    const stores = container.APFSPhysicalStores;
    if (!Array.isArray(stores) || stores.length !== 1) return unknown;
    const store = stores[0].APFSPhysicalStore ?? stores[0].DeviceIdentifier ?? '';
    disk = /^(disk\d+)(?:s\d+)?$/.exec(store)?.[1];
  }
  if (!disk || !/^disk\d+$/.test(disk)) return unknown;
  const drive = device === disk ? volume : await info(disk);
  if (drive.VirtualOrPhysical !== 'Physical' || drive.Fusion) return unknown;
  return { id: disk, kind: drive.SolidState === true ? 'ssd' : drive.SolidState === false ? 'hdd' : 'unknown' };
}

async function macVolumes(dirs: string[], signal: AbortSignal): Promise<Medium[]> {
  const seen = new Map<string, Promise<DiskInfo>>();
  const info = (disk: string) => {
    let pending = seen.get(disk);
    if (!pending) {
      pending = (async () => {
        const xml = await command('/usr/sbin/diskutil', ['info', '-plist', disk], '', signal);
        if (!xml) return {};
        const data = await command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], xml, signal);
        return data ? JSON.parse(data) : {};
      })().catch(() => ({}));
      seen.set(disk, pending);
    }
    return pending;
  };
  const out: Medium[] = [];
  const devices = new Map<number, Medium>();
  for (const dir of dirs) {
    if (signal.aborted) break;
    const dev = await stat(dir).then(s => s.dev, () => undefined);
    if (dev !== undefined && devices.has(dev)) {
      out.push(devices.get(dev)!);
      continue;
    }
    const mount = await command('/bin/df', ['-P', dir], '', signal);
    const device = /^\/dev\/(disk\d+(?:s\d+)*)\s/m.exec(mount)?.[1];
    const medium = device ? await macMedium(device, info) : unknown;
    if (dev !== undefined) devices.set(dev, medium);
    out.push(medium);
  }
  return out;
}

export async function detectMedia(paths: string[], stop?: AbortSignal): Promise<Map<string, Medium>> {
  const result = new Map<string, Medium>();
  if (!paths.length || !['win32', 'darwin'].includes(process.platform) || stop?.aborted) return result;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = stop ? AbortSignal.any([timeout, stop]) : timeout;
  // Медленный сетевой realpath нельзя отменить. Не задерживаем им всю задачу.
  let stopped!: () => void;
  const fallback = new Promise<Map<string, Medium>>(resolve => { stopped = () => resolve(result); });
  signal.addEventListener('abort', stopped, { once: true });
  try {
    return await Promise.race([inspect(paths, signal), fallback]);
  } finally {
    signal.removeEventListener('abort', stopped);
  }
}

async function inspect(paths: string[], signal: AbortSignal): Promise<Map<string, Medium>> {
  const result = new Map<string, Medium>();
  try {
    const files = new Map<string, string[]>();
    for (const path of new Set(paths)) {
      if (signal.aborted) return result;
      if (process.platform === 'win32' && !/^[a-z]:\\/i.test(path)) continue;
      // Ссылки и папки, примонтированные внутрь другой файловой системы.
      const resolved = await realpath(path).catch(() => '');
      if (!resolved || (process.platform === 'win32' && !/^[a-z]:\\/i.test(resolved))) continue;
      const dir = dirname(resolved);
      if (/[\r\n]/.test(dir)) continue;
      if (!files.has(dir)) files.set(dir, []);
      files.get(dir)!.push(path);
    }
    const dirs = [...files.keys()];
    if (!dirs.length || signal.aborted) return result;
    let media: Medium[];
    if (process.platform === 'win32') {
      const base = typeof __dirname === 'string' ? __dirname : join(process.cwd(), 'dist', 'main');
      const exe = join(base, 'volume-info.exe').replace('app.asar' + sep, 'app.asar.unpacked' + sep);
      media = windowsMedia(await command(exe, [], dirs.join('\n') + '\n', signal), dirs.length);
    } else {
      media = await macVolumes(dirs, signal);
    }
    // Не ускорять ни один раздел при противоречивых сведениях об одном диске.
    const cautious = new Set(media.filter(m => m.kind !== 'ssd').map(m => m.id));
    for (const [i, dir] of dirs.entries()) {
      const m = media[i] ?? unknown;
      const item = m.kind === 'ssd' && cautious.has(m.id) ? { ...m, kind: 'unknown' as const } : m;
      for (const path of files.get(dir)!) result.set(path, item);
    }
  } catch { /* Сведения необязательны, при ошибке остаётся щадящая очередь. */ }
  return result;
}
