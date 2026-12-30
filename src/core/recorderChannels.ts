import type { Camera, ClipMeta } from './types.ts';
import { FEAT_RATE, hasAttacks, sliceFeatures, type Features } from './audioFeatures.ts';
import { correlate, SILENCE_DB, type AudioPiece } from './audioSync.ts';

export type ChannelPair = [string, string];

// Один и тот же повторяющийся фрагмент не даёт нескольких независимых подтверждений.
function repeated(x: Features, y: Features): boolean {
  let xx = 0, yy = 0, xy = 0;
  for (let i = 0; i < x.data.length; i++) {
    const a = x.data[i], b = y.data[i];
    xx += a * a;
    yy += b * b;
    xy += a * b;
  }
  return xy >= 0.9 * Math.sqrt(xx * yy);
}

// Два номера в имени сами по себе ничего не доказывают. Ищем общий звук у начала,
// середины и конца записи без подбора сдвига под ответ. Используем уже прочитанные отпечатки.
export function simultaneousAudio(a: Features, b: Features): boolean {
  const frames = Math.min(a.frames, b.frames);
  // На длинных записях две минуты анализа достаточно. Тихий конец не должен
  // лишать нас участков с полезным звуком в середине.
  const count = Math.max(5, Math.min(12, Math.ceil(frames / (10 * FEAT_RATE))));
  const size = Math.min(10 * FEAT_RATE, Math.floor(frames / count));
  if (size < 4 * FEAT_RATE || Math.abs(a.frames - b.frames) > 1 || a.bands !== b.bands) return false;
  const votes: { start: number; x: Features; y: Features; lag: number }[] = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor((frames - size) * i / (count - 1));
    const x = sliceFeatures(a, start, size);
    const y = sliceFeatures(b, start, size);
    if (!hasAttacks(x) || !hasAttacks(y)) continue;
    const peak = correlate(x, y, 0, size);
    if (!peak || peak.score < 0.30 || peak.ratio < 1.8) continue;
    // Одна сильная противоречащая точка отменяет объединение. Один шаг отпечатка — 10 мс.
    if (Math.abs(peak.lag) >= 1.5) return false;
    if (votes.some(v => repeated(x, v.x) || repeated(y, v.y))) continue;
    votes.push({ start, x, y, lag: peak.lag });
  }
  // Хотя бы один пик в нуле. Постоянная задержка даже в один шаг — повод оставить файлы раздельными.
  return votes.length >= 3 && votes.some(v => Math.abs(v.lag) < 0.5)
    && 2 * (votes[votes.length - 1].start - votes[0].start) >= frames - size;
}

export function numericChannels(cameras: Camera[], read: ReadonlyMap<string, AudioPiece | null>): ChannelPair[] {
  const pairs: ChannelPair[] = [];
  for (const cam of cameras) {
    const groups = new Map<string, ClipMeta[]>();
    for (const c of cam.clips) {
      if (c.hasVideo) continue;
      const name = /^(.+[_-])\d{1,2}(\.[^.]+)$/u.exec(c.name);
      if (!name) continue;
      const key = (name[1] + name[2]).toLowerCase();
      const group = groups.get(key) ?? [];
      group.push(c);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      // Не угадываем состав многоканального дубля из отдельных пар и не объединяем серии.
      if (group.length !== 2) continue;
      const [a, b] = group;
      if (a.name === b.name || a.tc || b.tc || a.clock?.source !== 'file' || b.clock?.source !== 'file') continue;
      if (a.audioChannels !== 1 || b.audioChannels !== 1 || !a.audioSampleRate || a.audioSampleRate !== b.audioSampleRate) continue;
      if (Math.abs(a.durationSec - b.durationSec) * a.audioSampleRate > 1) continue;
      if (Math.abs(a.clock.epochSec - b.clock.epochSec) * 2 >= Math.min(a.durationSec, b.durationSec)) continue;
      const x = read.get(a.id), y = read.get(b.id);
      if (!x || !y || x.peakDb < SILENCE_DB || y.peakDb < SILENCE_DB) continue;
      if (simultaneousAudio(x.feat, y.feat)) pairs.push([a.id, b.id]);
    }
  }
  return pairs;
}
