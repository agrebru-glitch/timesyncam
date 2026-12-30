import { availableParallelism } from 'node:os';
import { spawnTool } from './ffmpeg.ts';
import { frameLayout, copyOrigin, SEGMENT, type VideoPart, type VideoRequest } from '../core/preview.ts';

const parallel = Math.min(3, Math.max(1, Math.floor(availableParallelism() / 4)));
const MAX_BYTES = 24 * 1024 * 1024;
const waiting: Task[] = [];
const active = new Map<string, AbortController>();
interface Task {
  request: VideoRequest;
  resolve: (part: VideoPart | null) => void;
}

export function cancelVideo(id?: string) {
  for (let i = waiting.length - 1; i >= 0; i--) {
    if (id === undefined || waiting[i].request.id === id) waiting.splice(i, 1)[0].resolve(null);
  }
  for (const [key, controller] of active) if (id === undefined || key === id) controller.abort();
}

function pump() {
  while (active.size < parallel && waiting.length) {
    const { request, resolve } = waiting.shift()!;
    const controller = new AbortController();
    active.set(request.id, controller);
    const timer = setTimeout(() => controller.abort(), 12000);
    void segment(request, controller.signal).catch(() => null).then(part => {
      clearTimeout(timer);
      active.delete(request.id);
      resolve(part);
      pump();
    });
  }
}

export function requestVideo(request: VideoRequest): Promise<VideoPart | null> {
  const { at, mode, id, priority } = request;
  if (!Number.isFinite(at) || at < 0 || !Number.isFinite(priority) || typeof id !== 'string' ||
      !['copy', 'small', 'large'].includes(mode) || waiting.length >= 48 ||
      active.has(id) || waiting.some(t => t.request.id === id)) return Promise.resolve(null);
  return new Promise(resolve => {
    waiting.push({ request, resolve });
    waiting.sort((a, b) => b.request.priority - a.request.priority);
    pump();
  });
}

function collect(args: string[], signal: AbortSignal, limit = MAX_BYTES): Promise<{ bytes: Buffer; info: string } | null> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve(null);
    const child = spawnTool('ffmpeg', ['-nostdin', '-v', 'error', ...args]);
    const stop = () => child.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    const chunks: Buffer[] = [];
    let size = 0;
    let info = '';
    child.stdin.end();
    child.stdout.on('data', (b: Buffer) => {
      size += b.length;
      if (size > limit) stop();
      else chunks.push(b);
    });
    child.stderr.on('data', b => { if (info.length < 4096) info += b.toString(); });
    child.on('error', () => resolve(null));
    child.on('close', code => {
      signal.removeEventListener('abort', stop);
      resolve(code === 0 && !signal.aborted && size > 0 && size <= limit
        ? { bytes: Buffer.concat(chunks), info } : null);
    });
  });
}

// Весь фрагмент остаётся в памяти. После перемотки процесс и очередь отменяются.
async function segment({ path, at, mode }: VideoRequest, signal: AbortSignal): Promise<VideoPart | null> {
  const seek = mode === 'copy' ? Math.max(0, at - 2) : at;
  const input = ['-ss', String(seek), '-i', path, '-map', '0:v:0', '-an', '-sn', '-dn'];
  const flags = '+empty_moov+frag_keyframe+default_base_moof';
  if (mode === 'copy') {
    // Сохраняем исходную шкалу относительно начала контейнера даже при скачке к ключевому кадру.
    const part = await collect(['-copyts', '-start_at_zero', ...input, '-to', String(at + SEGMENT + 0.2), '-c:v', 'copy', '-tag:v', 'avc1', '-f', 'tee',
      `[f=mp4:movflags=${flags}]pipe:1|[f=framecrc]pipe:2`], signal);
    const origin = part && copyOrigin(part.info, at);
    return part && origin !== null ? { bytes: part.bytes, mode, origin } : null;
  }

  // Передаём плоскости YUV прямо в VideoFrame. Ни видеокодера, ни файлов прокси.
  const { width, height, fps, stride } = frameLayout(mode);
  const filter = [
    `fps=${fps}:start_time=0`,
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`, 'setsar=1', 'format=yuv420p',
  ].join(',');
  for (const hw of [process.platform === 'darwin' ? 'videotoolbox' : 'auto', 'none']) {
    const part = await collect(['-hwaccel', hw, '-threads', String(Math.min(12, availableParallelism())),
      ...input, '-t', String(SEGMENT), '-filter_threads', '2', '-vf', filter, '-f', 'rawvideo', 'pipe:1'], signal, stride * fps * SEGMENT);
    if (part && part.bytes.length % stride === 0) return { bytes: part.bytes, mode, origin: at };
    if (signal.aborted) break;
  }
  return null;
}
