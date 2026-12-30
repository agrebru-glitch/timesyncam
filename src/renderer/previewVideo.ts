import type { ClipMeta } from '../core/types.ts';
import { PreviewCache, frameLayout, SEGMENT, previewRoute, type VideoMode } from '../core/preview.ts';
import { api, mediaUrl } from './api.ts';

type Route = 'proxy' | 'native' | VideoMode;
const visible = new Set<VideoBuffer>();
const cache = new PreviewCache();
export function clearPreviewCache() { cache.clear(); }

// Ждём фактической готовности. Таймаут останавливает запуск, а не разрешает неполное воспроизведение.
export async function videoReady(signal: AbortSignal): Promise<void> {
  for (const buffer of visible) buffer.retryFailed();
  const start = performance.now();
  const end = start + 30000;
  while (!signal.aborted) {
    for (const buffer of visible) buffer.prepare();
    const buffers = [...visible];
    const pending = buffers.find(v => v.failed()) ?? buffers.find(v => !v.ready());
    if (!pending) return;
    if (performance.now() - start > 4500) pending.fallbackIfShort();
    if (performance.now() >= end || pending.failed()) {
      throw new Error(`Не удалось подготовить видео «${pending.name}». Повторите запуск или выберите «Только аудио».`);
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

interface Slot {
  at: number;
  origin: number;
  id: string;
  route: Route;
  video?: HTMLVideoElement;
  raw?: Uint8Array;
  canvas?: HTMLCanvasElement;
  painted?: number;
  url?: string;
  timer?: number;
  lastSeek?: number;
  corrections?: number;
  disposed?: boolean;
  loading?: boolean;
}

export function videoStarved(): boolean {
  return [...visible].some(v => v.starved());
}

// В сетке маленькие кадры позволяют читать ещё один фрагмент вперёд.
// Время задаёт общая шкала, собственные часы плеера не двигают монтаж.
export class VideoBuffer {
  private host: HTMLElement;
  private clip: ClipMeta;
  private label: (value: string) => void;
  private large: boolean;
  private routes: Route[];
  private current?: Slot;
  private ahead?: Slot;
  private reserve?: Slot;
  private time = 0;
  private moving = false;
  private disposed = false;
  private stillTimer?: number;
  private backward?: Slot;
  private lastLabel = '';

  constructor(host: HTMLElement, clip: ClipMeta, large: boolean, label: (value: string) => void) {
    this.host = host;
    this.clip = clip;
    this.large = large;
    this.label = label;
    this.routes = previewRoute(clip.path, clip.codec, clip.playable, large);
    if (clip.playable) this.routes.unshift('native');
    if (!large && (Math.max(clip.width ?? 0, clip.height ?? 0) >= 3840 || this.routes[0] === 'copy')) {
      this.routes = ['small'];
    }
    if (clip.proxyPath) this.routes.unshift('proxy');
    visible.add(this);
  }

  private show(value: string) {
    if (value !== this.lastLabel) this.label(this.lastLabel = value);
  }

  private release(slot?: Slot) {
    if (!slot || slot.disposed) return;
    slot.disposed = true;
    clearTimeout(slot.timer);
    if (slot.loading) api.cancelVideo(slot.id);
    const v = slot.video;
    if (v) {
      v.oncanplay = v.onerror = v.onloadedmetadata = v.onseeked = null;
      v.pause();
      v.removeAttribute('src');
      v.load();
      v.remove();
    }
    if (slot.url) URL.revokeObjectURL(slot.url);
    slot.canvas?.remove();
    slot.raw = undefined;
  }

  dispose() {
    this.disposed = true;
    visible.delete(this);
    this.release(this.backward);
    clearTimeout(this.stillTimer);
    this.release(this.current);
    this.release(this.ahead);
    this.release(this.reserve);
    this.host.replaceChildren();
  }

  // После перемотки назад на паузе подготавливаем предыдущий кусок, если его ещё нет.
  // Ошибка этого чтения не меняет маршрут текущего плеера и не блокирует Play.
  private readBehind(at: number, route: 'small' | 'large') {
    const key = cache.key(this.clip, route, at);
    if (cache.get(key)) return;
    const slot: Slot = { at, origin: at, id: crypto.randomUUID(), route };
    this.backward = slot;
    slot.timer = window.setTimeout(async () => {
      if (slot.disposed || cache.get(key)) return;
      slot.loading = true;
      const part = await api.videoPart({
        id: slot.id, path: this.clip.path, at, mode: route, priority: -2,
      }).catch(() => null);
      slot.loading = false;
      if (!slot.disposed && part && key === cache.key(this.clip, route, at)) cache.put(key, part);
    }, 350);
  }

  private fail(slot: Slot) {
    if (slot.disposed) return;
    if (slot === this.ahead || slot === this.reserve) {
      this.release(slot);
      return; // Новый маршрут выбирается только при достижении границы.
    }
    this.release(slot);
    this.release(this.ahead);
    this.release(this.reserve);
    this.current = this.ahead = this.reserve = undefined;
    this.routes.shift();
    this.update(this.time, this.moving);
  }

  private load(at: number, ahead: boolean, reserve = false) {
    const route = this.routes[0];
    const slot: Slot = { at, origin: 0, id: crypto.randomUUID(), route };
    if (reserve) this.reserve = slot;
    else if (ahead) this.ahead = slot;
    else this.current = slot;
    if (route === 'proxy' || route === 'native') {
      this.attach(slot, mediaUrl(route === 'proxy' ? this.clip.proxyPath! : this.clip.path));
      return;
    }
    const key = cache.key(this.clip, route, at);
    const cached = cache.get(key);
    if (cached) {
      slot.origin = cached.origin;
      slot.raw = cached.bytes;
      return;
    }
    // При быстром скраббинге не запускать декодер на каждом движении мыши.
    slot.timer = window.setTimeout(async () => {
      slot.loading = true;
      const part = await api.videoPart({
        id: slot.id, path: this.clip.path, at, mode: route,
        priority: (reserve ? -1 : ahead ? 0 : 2) + Number(this.large),
      }).catch(() => null);
      slot.loading = false;
      if (slot.disposed) return;
      if (!part) return this.fail(slot);
      slot.origin = part.origin;
      if (part.mode !== 'copy') {
        if (key === cache.key(this.clip, route, at)) cache.put(key, part);
        slot.raw = part.bytes;
        if (slot === this.current) this.follow(slot);
        return;
      }
      slot.url = URL.createObjectURL(new Blob([new Uint8Array(part.bytes)], { type: 'video/mp4' }));
      this.attach(slot, slot.url);
    }, this.moving || ahead ? 0 : 95);
  }

  private attach(slot: Slot, url: string) {
    const v = document.createElement('video');
    slot.video = v;
    v.preload = 'auto';
    v.muted = true;
    v.hidden = slot !== this.current;
    v.onerror = () => this.fail(slot);
    v.onloadedmetadata = () => {
      if (!v.videoWidth || !Number.isFinite(v.duration)) return this.fail(slot);
      const target = (slot === this.current ? this.time : slot.at) - slot.origin;
      if (target >= v.duration + 0.05) return this.fail(slot);
      v.currentTime = Math.max(0, target);
    };
    slot.timer = window.setTimeout(() => this.fail(slot), 4200);
    v.onseeked = v.oncanplay = () => {
      if (slot.disposed || v.seeking || v.readyState < 2) return;
      clearTimeout(slot.timer);
      if (slot === this.current) this.follow(slot);
    };
    this.host.append(v);
    v.src = url;
  }

  get name() { return this.clip.name; }

  failed() { return !this.routes.length || !!this.ahead?.disposed || !!this.reserve?.disposed; }

  retryFailed() {
    if (this.reserve?.disposed) this.reserve = undefined;
    if (this.ahead?.disposed) {
      this.ahead = undefined;
      this.release(this.reserve);
      this.reserve = undefined;
    }
    if (!this.routes.length) {
      clearTimeout(this.stillTimer);
      this.host.replaceChildren();
      this.routes = [this.large ? 'large' : 'small'];
      this.update(this.time, false);
    }
  }

  prepare() {
    this.release(this.backward);
    this.backward = undefined;
    const slot = this.current;
    if (slot && slot.route !== 'native' && slot.route !== 'proxy' && !this.ahead &&
        slot.at + SEGMENT < this.clip.durationSec) this.load(slot.at + SEGMENT, true);
    if (slot?.route === 'small' && !this.reserve &&
        slot.at + 2 * SEGMENT < this.clip.durationSec) this.load(slot.at + 2 * SEGMENT, true, true);
  }

  fallbackIfShort() {
    const s = this.current;
    if (s && (s.route === 'native' || s.route === 'proxy') && s.video?.readyState === 4) this.fail(s);
  }

  starved() {
    const s = this.current;
    if (!s || this.failed()) return true;
    if (s.route === 'native' || s.route === 'proxy') {
      const v = s.video;
      return !v || v.readyState < 2 || Math.abs(v.currentTime - this.time) > 0.12;
    }
    const target = this.time >= s.at + SEGMENT - 0.08 && this.ahead ? this.ahead : s;
    if (target.raw) return false;
    const v = target.video;
    return !v || v.seeking || v.readyState < 2 ||
      (target === s && Math.abs(v.currentTime + s.origin - this.time) > 0.12);
  }

  ready() {
    if (this.failed()) return false;
    const slot = this.current;
    if (slot && this.ahead &&
        !this.ahead.raw && (this.ahead.video?.seeking || (this.ahead.video?.readyState ?? 0) < 2)) return false;
    if (this.reserve && !this.reserve.raw) return false;
    if (slot?.raw) return slot.painted !== undefined;
    const v = slot?.video;
    if (!slot || !v || v.seeking || v.readyState < 2 ||
        Math.abs(v.currentTime + slot.origin - this.time) >= 0.09) return false;
    if (slot.url) return true; // Фрагмент уже полностью в памяти.
    const until = Math.min(v.duration, v.currentTime + SEGMENT);
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= v.currentTime + 0.05 && v.buffered.end(i) >= until - 0.05) return true;
    }
    return false;
  }

  private draw(slot: Slot, bytes: Uint8Array, mode: 'large' | 'small') {
    const { width, height, stride, fps } = frameLayout(mode);
    const index = Math.min(bytes.length / stride - 1, Math.max(0, Math.floor((this.time - slot.origin) * fps)));
    if (index === slot.painted) return;
    if (!slot.canvas) {
      slot.canvas = document.createElement('canvas');
      slot.canvas.width = width;
      slot.canvas.height = height;
      slot.canvas.className = 'preview-frame';
      this.host.append(slot.canvas);
    }
    const ctx = slot.canvas.getContext('2d', { alpha: false });
    if (!ctx) return this.fail(slot);
    try {
      const frame = new VideoFrame(bytes.subarray(index * stride, (index + 1) * stride), {
        format: 'I420', codedWidth: width, codedHeight: height, timestamp: Math.round(index * 1e6 / fps),
      });
      try { ctx.drawImage(frame, 0, 0); } finally { frame.close(); }
      slot.painted = index;
      this.show('кадры из оригинала');
    } catch {
      this.fail(slot);
    }
  }

  private follow(slot: Slot) {
    if (slot.raw && (slot.route === 'large' || slot.route === 'small')) {
      this.draw(slot, slot.raw, slot.route);
      return;
    }
    const v = slot.video;
    if (!v || !v.readyState) return;
    if (!this.moving) v.pause();
    if (v.seeking) return;
    const target = Math.max(0, this.time - slot.origin);
    if (v.ended && target < v.duration - 0.1) v.currentTime = target;
    if (v.ended && target > v.duration + 0.1) return this.fail(slot);
    const error = target - v.currentTime;
    const now = performance.now();
    const seek = !this.moving || now - (slot.lastSeek ?? -Infinity) > 800;
    if (seek && Math.abs(error) > (this.moving ? 0.12 : 0.015) && target < v.duration) {
      if (this.moving) {
        slot.lastSeek = now;
        slot.corrections = (slot.corrections ?? 0) + 1;
        if (slot.corrections >= 3 && this.routes.length > 1) return this.fail(slot);
      }
      v.currentTime = target;
    }
    if (this.moving && v.paused && !v.ended) {
      void v.play().catch(e => { if (e.name !== 'AbortError') this.fail(slot); });
    }
    this.show(v.readyState < 2 ? 'буферизация' : slot.route === 'proxy' ? 'прокси' :
      slot.route === 'native' ? 'оригинал' : slot.route === 'copy' ? 'без перекодирования' : 'кадры из оригинала');
  }

  update(time: number, moving: boolean) {
    if (this.disposed) return;
    const backward = time < this.time;
    if (moving || time !== this.time) {
      this.release(this.backward);
      this.backward = undefined;
    }
    this.time = time;
    this.moving = moving;
    if (!this.routes.length) {
      this.show('стоп-кадр');
      clearTimeout(this.stillTimer);
      if (!moving) this.stillTimer = window.setTimeout(async () => {
        const src = await api.grabFrame(this.clip.path, time).catch(() => null);
        if (!this.disposed && !this.moving && time === this.time && src) {
          const image = new Image();
          image.src = src;
          this.host.replaceChildren(image);
        }
      }, 180);
      return;
    }
    const route = this.routes[0];
    const fragment = route !== 'native' && route !== 'proxy';
    const at = fragment ? Math.floor(time / SEGMENT) * SEGMENT : 0;
    if (this.current?.at !== at) {
      this.release(this.current);
      if (this.ahead?.at === at && !this.ahead.disposed) {
        this.current = this.ahead;
        this.ahead = this.reserve;
        if (this.current.video) this.current.video.hidden = false;
      } else {
        this.release(this.ahead);
        this.release(this.reserve);
        this.ahead = undefined;
        this.load(at, false);
      }
      this.reserve = undefined;
      this.show('буферизация');
    }
    if (backward && !moving && at >= SEGMENT && (route === 'large' || route === 'small')) {
      this.readBehind(at - SEGMENT, route);
    }
    if (this.current) this.follow(this.current);
    if (fragment && moving) this.prepare();
  }
}
