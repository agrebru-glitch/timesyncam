import { gccPhat } from './audioFeatures.ts';
import { repeatedPassage, type ReadSpectrum } from './spectralReview.ts';
import type { ClipMeta } from './types.ts';

const RATE = 8000;
const PAD = RATE; // По секунде в обе стороны от уже принятого сдвига.
const SIZE = 2 * RATE;
const MIN_WINDOWS = 6;
const MAX_WINDOWS = 10;

type Source = { clip: ClipMeta; start0: number; channel: number; length: number };

async function channelOf(it: Source, start: number, duration: number, read: ReadSpectrum) {
  const stereo = it.clip.audioChannels === 2;
  const pcm = await read(it.clip, start - it.start0, duration, stereo);
  if (!pcm || pcm.length < (duration - .01) * RATE * (stereo ? 2 : 1)) return null;
  return stereo ? pcm.filter((_, i) => i % 2 === it.channel) : pcm;
}

// Измеряем только уже связанную пару без точных опор. Две записи читаются
// с одной точки таймлинии. Положительный lag означает более поздний звук в y.
export async function recheckWave(a: Source, b: Source, read: ReadSpectrum, abort: () => boolean) {
  const start = Math.max(a.start0, b.start0);
  const duration = Math.min(a.start0 + a.length, b.start0 + b.length) - start;
  if (duration * RATE < MIN_WINDOWS * SIZE + 2 * PAD || duration > 60 || abort()) return null;
  if ([a, b].some(it => it.clip.audioChannels > 2 || it.channel < 0 || it.channel >= it.clip.audioChannels)) return null;
  const [x, y] = await Promise.all([channelOf(a, start, duration, read), channelOf(b, start, duration, read)]);
  if (!x || !y) return null;
  const span = Math.min(x.length, y.length) - 2 * PAD;
  const count = Math.min(MAX_WINDOWS, Math.floor(span / SIZE));
  if (count < MIN_WINDOWS) return null;
  const peaks: { at: number; lag: number; score: number; unique: boolean }[] = [];
  for (let j = 0; j < count; j++) {
    if (abort()) return null;
    const k = Math.round(j * (span - SIZE) / (count - 1));
    const g = gccPhat(x.subarray(k + PAD, k + PAD + SIZE), y.subarray(k, k + SIZE + 2 * PAD), RATE, PAD, PAD);
    if (!g || g.confidence < 8 || Math.abs(g.lag) >= PAD * .95) continue;
    peaks.push({ at: (k + PAD) / RATE, lag: g.lag / RATE, score: g.confidence, unique: g.rival <= .8 });
  }
  // Доля от всех проверенных окон, включая слабые. Нужны три явных пика
  // и согласие по всей записи. Два явных голоса за другой сдвиг — отказ.
  if (peaks.length * 3 < 2 * count) return null;
  const sorted = peaks.map(p => p.lag).sort((a, b) => a - b);
  const mid = sorted[Math.floor(sorted.length / 2)];
  const agree = peaks.filter(p => Math.abs(p.lag - mid) <= .002);
  if (agree.length * 3 < 2 * count || agree.filter(p => p.unique).length < 3) return null;
  if (peaks.filter(p => p.unique && Math.abs(p.lag - mid) > .005).length > 1) return null;
  if (agree[agree.length - 1].at - agree[0].at < span / RATE / 2) return null;
  if (abort() || repeatedPassage(x, 0, x.length / RATE) || abort() || repeatedPassage(y, 0, y.length / RATE)) return null;
  return { start, agree, mid, count, windowSec: SIZE / RATE };
}
