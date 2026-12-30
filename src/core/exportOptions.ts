// Опции экспорта — все выключены по умолчанию: раскладку программы они не меняют, только то, что уйдёт в монтажку.
import type { AudioSyncResult } from './audioSync.ts';
import { frameDuration, sameRate } from './timecode.ts';
import type { Camera, Rate, SyncResult } from './types.ts';

export function hasMixedFrameRates(cameras: Camera[], sync: SyncResult, rate: Rate): boolean {
  const placed = new Set(sync.placements.map(p => p.clipId));
  return cameras.some(cam => cam.clips.some(c =>
    c.hasVideo && c.rate && !sameRate(c.rate, rate) && placed.has(c.id)));
}

// Смена частоты при экспорте меняет оценку в кадрах, но не раскладку.
export function frameWarnings(sync: SyncResult, audio: AudioSyncResult | null | undefined, rate: Rate): number {
  if (!audio?.accuracy) return 0;
  const frame = frameDuration(rate);
  const alone = new Set(audio.alone);
  return sync.placements.filter(({ clipId }) => {
    const reason = audio.unsure?.[clipId];
    return (!reason || reason === 'rough') && !alone.has(clipId) && (audio.accuracy?.[clipId] ?? 0) >= frame;
  }).length;
}

// Проблемные клипы — те, чьё место звук не нашёл: устройство не нашлось по звуку, часть съёмки не связана
// с остальной, или у устройства нет звука вовсе. Клипы, стоящие по тайм-коду рядом с найденными соседями,
// и клипы с точностью хуже кадра сюда не входят: их место известно, пусть и не идеально.
export function problemClips(cameras: Camera[], audio: AudioSyncResult | null | undefined): Set<string> {
  const out = new Set<string>();
  const unsure = audio?.unsure;
  if (!unsure) return out;
  for (const cam of cameras) {
    const live = cam.clips.filter((c) => !cam.excludedClipIds.includes(c.id));
    const allUnsure = live.length > 0 && live.every((c) => unsure[c.id]);
    for (const c of live) {
      const r = unsure[c.id];
      if (r === 'not-found' || r === 'apart' || (r === 'no-sound' && allUnsure)) out.add(c.id);
    }
  }
  return out;
}

export const END_GAP = 10; // секунд между концом съёмки и перенесёнными клипами

// Проблемные клипы — в конец таймлинии, как делает PluralEyes: каждый на своей дорожке, подряд, в прежнем
// порядке, через 10 секунд после последнего клипа. Остальные клипы не двигаются.
export function moveToEnd(sync: SyncResult, ids: Set<string>): SyncResult {
  if (!ids.size || !sync.placements.some((p) => ids.has(p.clipId))) return sync;
  const stay = sync.placements.filter((p) => !ids.has(p.clipId));
  const end = Math.max(...(stay.length ? stay : sync.placements).map((p) => p.end));
  const at = new Map<string, number>(); // где следующий перенесённый клип каждой дорожки
  const moved = sync.placements
    .filter((p) => ids.has(p.clipId))
    .sort((a, b) => a.start - b.start)
    .map((p) => {
      const start = at.get(p.cameraId) ?? end + END_GAP;
      const len = p.end - p.start;
      at.set(p.cameraId, start + len);
      return { ...p, start, end: start + len, lane: 0 };
    });
  const placements = [...stay, ...moved];
  return {
    ...sync,
    placements,
    start: Math.min(...placements.map((p) => p.start)),
    end: Math.max(...placements.map((p) => p.end)),
  };
}
