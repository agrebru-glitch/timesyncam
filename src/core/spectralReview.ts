import { gccPhat, fft, nextPow2, FEAT_RATE, type Features } from './audioFeatures.ts';
import type { ClipMeta } from './types.ts';

// Шаг 10 мс, частоты от 94 до 3609 Гц. Неперекрывающиеся окна исходника.
const B = 75, STEP = 80, WIN = 512, BLOCK = 19200, SEARCH = 600;
// Четыре непересекающихся окна минимум по 1.5 с. Обычный режим использует 2.4 с.
const MIN_SECONDS = 6;
export const FULL_REVIEW_SECONDS = 4 * BLOCK / 8000;
const hann = Float64Array.from({ length: WIN }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / (WIN - 1)));
function spectrum(pcm: Float32Array) {
  const n = Math.max(0, Math.floor((pcm.length - WIN) / STEP) + 1);
  const x = new Float32Array(n * B);
  const re = new Float64Array(WIN), im = new Float64Array(WIN);
  for (let t = 0; t < n; t++) {
    for (let j = 0; j < WIN; j++) re[j] = pcm[t * STEP + j] * hann[j] * 32768;
    im.fill(0);
    fft(re, im, false);
    for (let b = 0; b < B; b++) {
      let sum = 0;
      for (let k = 6 + 3 * b; k < 9 + 3 * b; k++) sum += re[k] ** 2 + im[k] ** 2;
      x[t * B + b] = Math.log1p(Math.sqrt(sum / 3));
    }
  }
  // Вычитаем медленный фон каждой полосы, затем общий уровень каждого кадра.
  const sums = new Float64Array(n + 1);
  function normalize(radius: number, power: boolean) {
    for (let b = 0; b < B; b++) {
      for (let t = 0; t < n; t++) {
        const v = x[t * B + b];
        sums[t + 1] = sums[t] + (power ? v * v : v);
      }
      for (let t = 0; t < n; t++) {
        const l = Math.max(0, t - radius), r = Math.min(n, t + radius + 1);
        const avg = (sums[r] - sums[l]) / (r - l);
        const i = t * B + b;
        x[i] = power ? Math.max(-3, Math.min(3, x[i] / Math.sqrt(Math.max(.17 ** 2, avg)))) : x[i] - avg;
      }
    }
  }
  normalize(33, false);
  for (let i = 0; i < x.length; i += B) {
    let v = 0;
    for (let j = i; j < i + B; j++) v += x[j];
    for (let j = i; j < i + B; j++) x[j] -= v / B;
  }
  normalize(75, true);
  return x;
}

// Корреляция нескольких полос с одной обратной БПФ. Для нужной части достаточно размера длинного сигнала.
function scores(a: Float32Array, b: Float32Array) {
  const n = nextPow2(b.length / B);
  const [ar, ai, br, bi, re, im] = Array.from({ length: 6 }, () => new Float64Array(n));
  for (let k = 0; k < B; k++) {
    ar.fill(0); ai.fill(0); br.fill(0); bi.fill(0);
    for (let j = k; j < a.length; j += B) ar[(j - k) / B] = a[j];
    for (let j = k; j < b.length; j += B) br[(j - k) / B] = b[j];
    fft(ar, ai, false); fft(br, bi, false);
    for (let j = 0; j < n; j++) {
      re[j] += ar[j] * br[j] + ai[j] * bi[j];
      im[j] += ar[j] * bi[j] - ai[j] * br[j];
    }
  }
  fft(re, im, true);
  return re.subarray(0, (b.length - a.length) / B + 1);
}
interface Vote { lag: number; at: number; score: number; ratio: number }
function vote(a: Float32Array, b: Float32Array, at: number): Vote | null {
  const s = scores(a, b);
  const mid = s.slice().sort()[SEARCH];
  const mad = s.map(v => Math.abs(v - mid)).sort()[SEARCH] * 1.4826;
  if (!(mad > 1e-6)) return null;
  let k = 0;
  for (let j = 0; j < s.length; j++) if (s[j] > s[k]) k = j;
  const lag = k - SEARCH;
  const prominence = (s[k] - mid) / mad;
  if (prominence < 4.5 || Math.abs(lag) >= SEARCH - 20) return null;
  let rival = 0;
  for (let j = 0; j < s.length; j++) if (Math.abs(k - j) > 15) rival = Math.max(rival, s[j] - mid);
  const ratio = (s[k] - mid) / Math.max(rival, mad);
  // Новое место обязано выиграть и у прежней позиции.
  if (ratio < 1.16 || (Math.abs(lag) > 6 && s[k] - s[SEARCH] < mad)) return null;
  // В отчёте, как и для обычных опор, сохраняем нормированную корреляцию.
  let aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    aa += a[i] ** 2;
    bb += b[k * B + i] ** 2;
  }
  const score = Math.min(1, s[k] / Math.max(1e-12, Math.sqrt(aa * bb)));
  return { lag, at, score, ratio };
}
function consensus(v: Vote[]) {
  const sorted = v.slice().sort((a,b) => a.lag - b.lag);
  let group: Vote[] = [];
  for (const p of sorted) {
    const near = sorted.filter(z => z.lag >= p.lag && z.lag <= p.lag + 6);
    if (near.length > group.length) group = near;
  }
  if (group.length < 2 || group.length * 2 <= v.length) return null;
  const i = Math.floor(group.length / 2);
  return { lag: (group[i].lag + group[group.length - 1 - i].lag) / 2, group };
}

export function spectralMatch(pcm: Float32Array, ref: Float32Array, startSec: number) {
  if (pcm.length < MIN_SECONDS * 8000) return null;
  const block = Math.min(BLOCK, Math.floor(pcm.length / (4 * STEP)) * STEP);
  const count = Math.min(16, Math.floor(pcm.length / block));
  const start = Math.round(startSec * 100);
  if (count < 4 || start < SEARCH || !Number.isFinite(start)) return null;
  const y = spectrum(ref);
  const halves: Vote[][] = [[], []];
  for (let j = 0; j < count; j++) {
    const t = Math.floor(j * Math.floor((pcm.length - block) / STEP) / (count - 1));
    const a = spectrum(pcm.subarray(t * STEP, t * STEP + block));
    const l = (start + t - SEARCH) * B, r = l + a.length + 2 * SEARCH * B;
    if (r > y.length) return null;
    const hit = vote(a, y.subarray(l, r), t / 100 + block / 16000);
    if (hit) halves[Number(j >= Math.floor(count / 2))].push(hit);
  }
  const first = consensus(halves[0]), last = consensus(halves[1]);
  if (!first || !last || Math.abs(first.lag - last.lag) > 5) return null;
  if (block < BLOCK) {
    // На коротком материале требуем согласия всех четырёх окон.
    const lags = [...first.group, ...last.group].map(v => v.lag);
    if (lags.length !== 4 || Math.max(...lags) - Math.min(...lags) > 6) return null;
  }
  return { shift: (first.lag + last.lag) / 200 + start / 100 - startSec, votes: [...first.group, ...last.group] };
}

// Повтор в самой опоре за пределами узкого поиска. Требуем совпадения двух разных участков.
export function repeatedPassage(pcm: Float32Array, startSec: number, length: number) {
  const y = spectrum(pcm);
  const start = Math.round(startSec * 100), n = Math.round(length * 100);
  if (start < 0 || start + n > y.length / B + 7 || n < MIN_SECONDS * 100) return true;
  const power = new Float64Array(y.length / B + 1);
  for (let t = 0; t < power.length - 1; t++) {
    let sum = 0;
    for (let k = 0; k < B; k++) sum += y[t * B + k] ** 2;
    power[t + 1] = power[t] + sum;
  }
  const seen = new Set<number>();
  const probes = length < FULL_REVIEW_SECONDS
    ? [start + 50, start + n - 270]
    : [start + 100, start + Math.floor(n / 2) - 120, start + n - 340];
  for (const t of probes) {
    const energy = power[t + 220] - power[t];
    const s = scores(y.subarray(t * B, (t + 220) * B), y);
    const peaks: number[] = [];
    for (let k = 0; k < s.length; k++) {
      const delta = k - t;
      if (Math.abs(delta) <= 100 || s[k] <= .55 * Math.sqrt(Math.max(1, energy * (power[k + 220] - power[k])))) continue;
      if (seen.has(delta)) return true;
      peaks.push(delta);
    }
    for (const p of peaks) for (let j = -2; j <= 2; j++) seen.add(p + j);
  }
  return false;
}

export interface ReviewClip { clip: ClipMeta; cameraId: string; start: number; fingerprints?: Features[]; inherited?: boolean }
export type ReadSpectrum = (clip: ClipMeta, start: number, length: number, stereo?: boolean) => Promise<Float32Array | null>;

// Не декодируем всю опору повторно. Ищем похожую последовательность атак в уже
// рассчитанном отпечатке. Два удалённых участка должны повториться с одним сдвигом.
export function distantRepeat(f: Features, at: number, duration: number, abort: () => boolean) {
  const { bands, data, frames } = f;
  const width = Math.round(2.2 * FEAT_RATE);
  const margin = duration < FULL_REVIEW_SECONDS ? .5 : 1;
  const first = Math.round((at + margin) * FEAT_RATE);
  const last = Math.round((at + duration - margin - 2.2) * FEAT_RATE);
  const local = 60 * FEAT_RATE;
  if (first < 0 || last + width > frames) return true;
  if (first <= local && frames - last - width <= local) return false;
  function similar(start: number, delta: number) {
    let aa = 0, bb = 0, ab = 0;
    for (let j = start * bands; j < (start + width) * bands; j++) {
      const a = data[j], b = data[j + delta * bands];
      aa += a * a;
      bb += b * b;
      ab += a * b;
    }
    return ab > 0 && ab * ab >= .65 ** 2 * aa * bb;
  }
  // Дешёвый отбор по сильнейшей атаке каждых 200 мс перед полной корреляцией.
  const peaks: number[] = [];
  for (const start of [first, last]) {
    const step = Math.round(.2 * FEAT_RATE) * bands;
    for (let j = start * bands; j < (start + width) * bands; j += step) {
      let best = j;
      for (let k = j + 1; k < j + step; k++) if (data[k] > data[best]) best = k;
      if (data[best] > 0) peaks.push(best);
    }
  }
  if (!peaks.length) return false;
  for (let d = -first; d <= frames - last - width; d++) {
    if ((d & 4095) === 0 && abort()) return true;
    if (Math.abs(d) <= local) continue;
    let hits = 0;
    for (const k of peaks) if (data[k + d * bands] >= .35 * data[k]) hits++;
    if (hits * 2 >= peaks.length && similar(first, d) && similar(last, d)) return true;
  }
  return false;
}

async function channels(read: ReadSpectrum, clip: ClipMeta, t: number, n: number, mono: Float32Array) {
  if (!(clip.audioChannels > 1)) return [mono];
  const pair = await read(clip, t, n, true);
  if (!pair || pair.length !== mono.length * 2) return [];
  const left = new Float32Array(mono.length), right = new Float32Array(mono.length);
  let same = true;
  for (let i = 0; i < mono.length; i++) {
    left[i] = pair[2 * i];
    right[i] = pair[2 * i + 1];
    if (left[i] !== right[i]) same = false;
  }
  return same ? [left] : [left, right];
}
export interface WaveVote { at: number; lagMs: number; confidence: number; rival: number }
export interface Proposal { target: ReviewClip; ref: ReviewClip; shift: number; votes: Vote[]; wave?: WaveVote[] }

// Перепроверяем форму волны без подсказки от спектра. Ищем во всём диапазоне
// ±2 с от исходного места, затем сравниваем независимый максимум с предложением.
export function waveformSupport(x: Float32Array, y: Float32Array, start: number, shift: number, abort: () => boolean) {
  const rate = 8000, size = 12000, radius = 2 * rate;
  const count = Math.min(10, Math.floor(x.length / size));
  const hits: WaveVote[] = [];
  if (count < 4) return null;
  for (let j = 0; j < count; j++) {
    if (abort()) return null;
    const i = Math.round(j * (x.length - size) / (count - 1));
    const k = Math.round(start * rate) + i - radius;
    if (k < 0 || k + size + 2 * radius > y.length) return null;
    const peak = gccPhat(x.subarray(i, i + size), y.subarray(k, k + size + 2 * radius), rate, radius, radius);
    if (!peak || peak.confidence < 5) continue;
    const lag = peak.lag / rate;
    if (Math.abs(lag - shift) > .04) {
      if (peak.confidence >= 8 && peak.rival <= .8) return null;
      continue;
    }
    hits.push({ at: (i + size / 2) / rate, lagMs: lag * 1000, confidence: peak.confidence, rival: peak.rival });
  }
  // Два сильных пика либо три согласных, хотя бы один с отчётливым преимуществом.
  const half = x.length / (2 * rate);
  for (const h of hits) {
    const group = hits.filter(p => p.lagMs >= h.lagMs && p.lagMs <= h.lagMs + 20);
    if (!group.some(p => p.at < half) || !group.some(p => p.at >= half)) continue;
    if (group.filter(p => p.confidence >= 8 && p.rival <= .8).length >= 2 ||
        (group.length >= 3 && group.some(p => p.rival <= .8))) return group;
  }
  return null;
}

// Если каналы взаимно гасят звук хотя бы в одном окне, сумма не годится
// для подтверждения. Проверяем знак скалярного произведения, без порога громкости.
function coherent(pair: Float32Array[]) {
  if (pair.length !== 2) return false;
  const [l, r] = pair;
  for (let i = 0; i < l.length; i += BLOCK) {
    let cross = 0;
    for (let j = i; j < Math.min(i + BLOCK, l.length); j++) cross += l[j] * r[j];
    if (cross <= 0) return false;
  }
  return true;
}

function channelsAgree(a: Float32Array[], b: Float32Array[], pcm: Float32Array, window: Float32Array,
  start: number, shift: number, abort: () => boolean) {
  function check(pairs: [Float32Array, Float32Array][]) {
    let confirmed = false;
    for (const [x, y] of pairs) {
      if (abort()) return 'conflict';
      const other = spectralMatch(x, y, start);
      if (!other) continue;
      if (Math.abs(other.shift - shift) > .05) return 'conflict';
      confirmed = true;
    }
    return confirmed ? 'confirmed' : 'unknown';
  }
  const direct: [Float32Array, Float32Array][] = [];
  for (const x of a) for (const y of b) direct.push([x, y]);
  const result = check(direct);
  if (result !== 'unknown') return result === 'confirmed';
  // Слабый общий звук может проявиться только после суммирования.
  // Оставляем одну сторону раздельной и проверяем все её каналы.
  if (a.length !== 2 || b.length !== 2) return false;
  const mixed: [Float32Array, Float32Array][] = [];
  if (coherent(a)) for (const y of b) mixed.push([pcm, y]);
  if (coherent(b)) for (const x of a) mixed.push([x, window]);
  return check(mixed) === 'confirmed';
}

export function conflicts(p: Proposal, all: ReviewClip[], proposals: Proposal[]) {
  const t = p.target;
  const s = t.start + p.shift, e = s + t.clip.durationSec;
  return all.some(other => {
    if (other.cameraId !== t.cameraId || other === t) return false;
    const proposed = proposals.find(x => x.target === other)?.shift ?? 0;
    return [other.start, other.start + proposed].some(a => Math.min(e, a + other.clip.durationSec) - Math.max(s, a) > .001);
  });
}

export async function reviewClip(target: ReviewClip, refs: ReviewClip[], read: ReadSpectrum, abort: () => boolean): Promise<Proposal | null> {
  const n = target.clip.durationSec;
  if (n < MIN_SECONDS || n > 120 || abort()) return null;
  const options = refs.filter(r => r.cameraId !== target.cameraId && target.start >= r.start + 6 &&
    target.start + n + 6 <= r.start + r.clip.durationSec);
  if (!options.length) return null;
  const pcm = await read(target.clip, 0, n);
  if (!pcm || pcm.length < (n - .05) * 8000 || abort()) return null;
  // У длинного клипа недостающие сэмплы не должны включать короткий
  // режим в ветке, где разрешена автоматическая поправка.
  if (n >= FULL_REVIEW_SECONDS && pcm.length < 4 * BLOCK) return null;
  const proposals: Proposal[] = [];
  for (const ref of options) {
    const pos = target.start - ref.start;
    const from = Math.max(0, pos - 7);
    const length = Math.min(ref.clip.durationSec - from, n + 14);
    const window = await read(ref.clip, from, length);
    if (!window || abort()) return null;
    const match = spectralMatch(pcm, window, pos - from);
    if (!match) continue;
    if (Math.abs(match.shift) > 1.5 || Math.abs(match.shift) < .12) return null;
    // Противофаза может убрать основной звук из суммы. Требуем подтверждения
    // хотя бы одной парой каналов и отсутствия уверенного противоречия.
    if (target.clip.audioChannels > 1 || ref.clip.audioChannels > 1) {
      const a = await channels(read, target.clip, 0, n, pcm);
      if (!a.length || abort()) return null;
      const b = await channels(read, ref.clip, from, length, window);
      if (!channelsAgree(a, b, pcm, window, pos - from, match.shift, abort)) return null;
    }
    const verifyWave = n < FULL_REVIEW_SECONDS || target.inherited;
    const wave = verifyWave ? waveformSupport(pcm, window, pos - from, match.shift, abort) : undefined;
    if (wave === null) return null;
    const at = pos + match.shift;
    if (ref.fingerprints?.some(f => distantRepeat(f, at, n, abort)) || abort()) return null;
    const left = Math.max(0, at - 60);
    const duration = Math.min(ref.clip.durationSec, at + n + 60) - left;
    const context = await read(ref.clip, left, duration);
    if (!context || context.length < (duration - .05) * 8000 || abort() || repeatedPassage(context, at - left, n)) return null;
    proposals.push({ target, ref, ...match, wave });
  }
  if (!proposals.length || Math.max(...proposals.map(p => p.shift)) - Math.min(...proposals.map(p => p.shift)) > .05) return null;
  return proposals.sort((a,b) => b.votes.length - a.votes.length)[0];
}
