export const SEGMENT = 3;
export type VideoMode = 'copy' | 'small' | 'large';
export interface VideoRequest {
  id: string;
  path: string;
  at: number;
  mode: VideoMode;
  priority: number;
}
export interface VideoPart {
  bytes: Uint8Array;
  origin: number;
  mode: VideoMode;
}

// MP4-фрагмент начинается с нулевого DTS. Не путать его с первым PTS:
// при B-кадрах разница бывает несколько кадров. framecrc отдаёт обе метки до упаковки.
export function copyOrigin(info: string, at: number): number | null {
  const scale = /^#tb 0:\s*(\d+)\/(\d+)/m.exec(info);
  const first = /^0,\s*(-?\d+),\s*(-?\d+),/m.exec(info);
  if (!scale || !first) return null;
  const unit = Number(scale[1]) / Number(scale[2]);
  const start = Number(first[1]) * unit;
  const picture = Number(first[2]) * unit;
  if (!Number.isFinite(start) || start > at || start < at - 5 || picture > at + 0.045) return null;
  return start;
}

export function previewRoute(path: string, codec: string | null, native: boolean, large: boolean): VideoMode[] {
  const copy = !native && /\.(m?ts|m2ts|mkv|avi)$/i.test(path) && codec === 'h264';
  const fallback = large ? 'large' : 'small';
  return copy ? ['copy', fallback] : [fallback];
}

// Ограничение для пары фрагментов в памяти. Без повторного сжатия и записи на диск.
export function frameLayout(mode: 'large' | 'small') {
  const [width, height, fps] = mode === 'large' ? [640, 360, 25] : [320, 180, 25];
  return { width, height, fps, stride: width * height * 3 / 2 };
}

// Храним ссылки на уже полученные фрагменты, без копирования кадров.
// Ключ привязан к объекту сканирования: повторный импорт того же пути не вернёт старые кадры.
export class PreviewCache {
  private ids = new WeakMap<object, number>();
  private sequence = 0;
  private items = new Map<string, VideoPart>();
  private bytes = 0;
  private limit: number;
  constructor(limit = 256 * 1024 * 1024) { this.limit = limit; }

  key(clip: object, mode: VideoMode, at: number) {
    if (!this.ids.has(clip)) this.ids.set(clip, ++this.sequence);
    return this.ids.get(clip) + '/' + mode + '/' + at;
  }

  get(key: string) {
    const part = this.items.get(key);
    if (part) {
      this.items.delete(key);
      this.items.set(key, part);
    }
    return part;
  }

  put(key: string, part: VideoPart) {
    const prior = this.items.get(key);
    if (prior) {
      this.items.delete(key);
      this.bytes -= prior.bytes.byteLength;
    }
    if (part.bytes.byteLength > this.limit) return;
    this.items.set(key, part);
    this.bytes += part.bytes.byteLength;
    for (const [k, old] of this.items) {
      if (this.bytes <= this.limit) break;
      this.items.delete(k);
      this.bytes -= old.bytes.byteLength;
    }
  }

  clear() {
    this.items.clear();
    this.bytes = 0;
    this.ids = new WeakMap();
  }
}
