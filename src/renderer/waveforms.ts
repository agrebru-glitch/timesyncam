// Только одна фоновая волна. При смене задачи дочитываем начатый файл,
// чтобы после паузы не пришлось заново проходить его с начала.
import { useSyncExternalStore } from 'react';
import type { ClipMeta } from '../core/types.ts';
import { api } from './api.ts';

const waves = new Map<string, Uint8Array>();
const queued = new Set<string>();
const queue: ClipMeta[] = [];
const listeners = new Set<() => void>();
let version = 0;
let running = 0;
let clearGen = 0;

function notify(): void {
  version += 1;
  for (const l of listeners) l();
}

// У оригинала и исправленной записи одинаковый id, но другая длина и форма волны.
const waveKey = (clip: ClipMeta) => JSON.stringify([clip.path, clip.audioStartSec ?? 0]);

function pump(): void {
  if (!running && queue.length) {
    const clip = queue.shift()!;
    const gen = clearGen;
    running++;
    void api.waveform(clip.path, clip.audioStartSec ?? 0).then((w) => {
      if (w && gen === clearGen) {
        waves.set(waveKey(clip), w);
        notify();
      }
    }).catch(() => undefined).finally(() => {
      running--;
      pump();
    });
  }
}

export function scheduleWaveforms(clips: ClipMeta[], showWaves: boolean): void {
  for (const clip of queue) queued.delete(waveKey(clip));
  queue.length = 0;
  for (const c of clips) {
    if ((!showWaves && c.hasVideo) || c.audioChannels === 0 || c.captureFps !== null || queued.has(waveKey(c))) continue;
    queued.add(waveKey(c));
    queue.push(c);
  }
  pump();
}

export function getWaveform(clip: ClipMeta): Uint8Array | undefined {
  return waves.get(waveKey(clip));
}

export function useWaveformVersion(): number {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => version,
  );
}

// Новый проект: волны старого не нужны.
export function clearWaveforms(): void {
  clearGen += 1;
  waves.clear();
  queued.clear();
  queue.length = 0;
  notify();
}
