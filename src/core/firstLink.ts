import { FEAT_RATE, xcorrFeatures, type Features, fft, gccPhat, nextPow2 } from './audioFeatures.ts';
import { SILENCE_DB } from './audioSync.ts';
import type { ReadSpectrum } from './spectralReview.ts';
import type { ClipMeta } from './types.ts';

const RATE = 8000, HOP = 128, SIZE = 512;
const MIN_SHARED = 3.25; // секунд общего звука для проверки на краю
const hann = Float64Array.from({ length: SIZE }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / SIZE));

export interface LinkSource {
  clip: ClipMeta;
  start: number;
  channel: number;
}

async function fingerprint(source: LinkSource, read: ReadSpectrum, abort: () => boolean) {
  const { clip, channel } = source;
  const stereo = clip.audioChannels === 2;
  if (clip.audioChannels > 2 || channel < 0 || channel >= clip.audioChannels || abort()) return null;
  const samples = await read(clip, 0, clip.durationSec, stereo);
  if (!samples || abort()) return null;
  const pcm = stereo ? samples.filter((_, i) => i % 2 === channel) : samples;
  if (Math.abs(pcm.length / RATE - clip.durationSec) > .02) return null;
  // Четыре частотных максимума на шаг. Низкие частоты меньше влияют на выбор.
  const re = new Float64Array(SIZE), im = new Float64Array(SIZE), power = new Float64Array(SIZE / 2);
  const frames: number[][] = [];
  for (let i = 0; i + SIZE <= pcm.length; i += HOP) {
    if (abort()) return null;
    for (let j = 0; j < SIZE; j++) re[j] = hann[j] * pcm[i + j];
    im.fill(0);
    fft(re, im, false);
    for (let k = 7; k <= 225; k++) power[k] = re[k] ** 2 + im[k] ** 2;
    const peaks: number[] = [];
    for (let k = 8; k <= 224; k++) {
      if (power[k] > 1e-10 && power[k] > power[k - 1] && power[k] >= power[k + 1]) peaks.push(k);
    }
    peaks.sort((a, b) => power[b] * b - power[a] * a);
    frames.push(peaks.slice(0, 4));
  }
  return { pcm, frames };
}

// Ключ содержит частоты двух пиков и расстояние между ними. Индекс
// строится по короткой записи, частые сочетания исключаются.
function pairs(frames: number[][], visit: (key: number, at: number) => void) {
  for (let i = 0; i < frames.length; i++) for (const step of [4, 10, 19]) {
    if (i + step >= frames.length) break;
    for (const a of frames[i]) for (const b of frames[i + step]) visit((step << 16) | (a << 8) | b, i);
  }
}

function indexOfPeaks(frames: number[][]) {
  const index = new Map<number, number[]>();
  pairs(frames, (key, at) => {
    const list = index.get(key);
    if (!list) index.set(key, [at]);
    else if (list.length <= 6) list.push(at);
  });
  return index;
}

function locate(index: Map<number, number[]>, length: number, ref: number[][], edges = false) {
  // В изолированной паре ищем также отрицательные сдвиги. Второй пик
  // на краю может оспорить полное совпадение. В группе оставляем прежнее
  // окно с запасом на округление начала.
  const pad = edges ? length : 2;
  const scores = new Uint32Array(ref.length + 2 * pad);
  pairs(ref, (key, at) => {
    const list = index.get(key);
    if (list && list.length <= 6) for (const i of list) {
      const t = at - i + pad;
      if (t >= 0 && t < scores.length) scores[t]++;
    }
  });
  const sum = (i: number) => scores[i - 1] + scores[i] + scores[i + 1];
  let top = 0, best = 0, rival = 0;
  const end = edges ? ref.length + pad - 1 : ref.length - length + 3;
  for (let i = 1; i <= end; i++) {
    if (sum(i) > top) { top = sum(i); best = i; }
  }
  const shift = best - pad;
  const shared = Math.min(ref.length, shift + length) - Math.max(0, shift);
  if (top < (edges ? shared : length)) return null;
  for (let i = 1; i <= end; i++) {
    if (Math.abs(i - best) > 5) rival = Math.max(rival, sum(i));
  }
  return { offset: shift * HOP, ratio: top / Math.max(1, rival) };
}

// Счётчик совпадающих ключей даёт только гипотезу. Требуется независимая
// проверка по волне на неперекрывающихся участках обеих половин клипа.
function verify(x: Float32Array, y: Float32Array, offset: number, abort: () => boolean) {
  const size = Math.min(12000, Math.floor(x.length / 4));
  const count = Math.floor(x.length / size);
  const frame = new Float32Array(size + 2 * RATE);
  const hits: { at: number; lag: number; score: number; unique: boolean }[] = [];
  for (let j = 0; j < count; j++) {
    if (abort()) return null;
    const at = Math.round(j * (x.length - size) / (count - 1));
    const from = offset + at - RATE;
    frame.fill(0);
    frame.set(y.subarray(Math.max(0, from), from + frame.length), Math.max(0, -from));
    const g = gccPhat(x.subarray(at, at + size), frame, RATE, RATE, RATE);
    if (!g || g.confidence < 6) continue;
    if (Math.abs(g.lag) > .04 * RATE) {
      if (g.rival <= .8) return null;
      continue;
    }
    hits.push({ at: (at + size / 2) / RATE, lag: (offset + g.lag) / RATE, score: g.confidence, unique: g.rival <= .8 });
  }
  if (hits.length < 3 || hits.length * 3 < 2 * count || hits.filter(h => h.unique).length < 2) return null;
  const sorted = hits.map(h => h.lag).sort((a, b) => a - b);
  const lag = (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
  if (hits.some(h => Math.abs(h.lag - lag) > .005) || lag < -.001 || lag + x.length / RATE > y.length / RATE + .001) return null;
  return { lag, hits };
}

// Проверяем опору на повтор самой себя с другой громкостью. Нормируем
// каждую позицию отдельно, иначе тихая копия проиграет даже при точном совпадении.
function repeated(pcm: Float32Array, lag: number, length: number, abort: () => boolean, edges = false) {
  const start = Math.max(0, Math.min(pcm.length - length, Math.round(lag * RATE)));
  // Дополняем нулями, чтобы при проверке края конец не смешивался с началом.
  const margin = edges ? Math.max(0, length - MIN_SHARED * RATE) : 0;
  const n = nextPow2(pcm.length + margin);
  const xr = new Float64Array(n), xi = new Float64Array(n);
  const yr = new Float64Array(n), yi = new Float64Array(n);
  let energy = 0, power = 0;
  for (let i = 0; i < length; i++) {
    xr[i] = pcm[start + i];
    energy += xr[i] ** 2;
    power += pcm[i] ** 2;
  }
  // При уровне в несколько единиц 16-битного PCM тихий повтор может
  // исчезнуть в шуме квантования. Для первой привязки нужна слышимая опора.
  if (energy / length < 10 ** (SILENCE_DB / 10) || abort()) return true;
  yr.set(pcm);
  fft(xr, xi, false);
  fft(yr, yi, false);
  if (abort()) return true;
  for (let k = 0; k < n; k++) {
    const r = yr[k] * xr[k] + yi[k] * xi[k];
    xi[k] = yi[k] * xr[k] - yr[k] * xi[k];
    xr[k] = r;
  }
  fft(xr, xi, true);
  // После прохода power содержит энергию последнего полного окна.
  const first = power;
  for (let i = 0; i <= pcm.length - length; i++) {
    if (i) power += pcm[i + length - 1] ** 2 - pcm[i - 1] ** 2;
    if (Math.abs(i - start) > RATE * .04 && power > 1e-10 &&
        Math.abs(xr[i]) > .35 * Math.sqrt(energy * power)) return true;
  }
  // Проверяем также неполные копии в начале и конце. Нормируем только
  // общую часть, иначе громкие звуки вне неё могут скрыть повтор.
  let head = first, tail = power, suffix = energy, prefix = energy;
  for (let cut = 1; cut <= margin; cut++) {
    head -= pcm[length - cut] ** 2;
    tail -= pcm[pcm.length - length + cut - 1] ** 2;
    suffix -= pcm[start + cut - 1] ** 2;
    prefix -= pcm[start + length - cut] ** 2;
    const right = pcm.length - length + cut;
    if (start + cut > RATE * .04 && head > 1e-10 && suffix > 1e-10 &&
        Math.abs(xr[n - cut]) > .35 * Math.sqrt(head * suffix)) return true;
    if (right - start > RATE * .04 && tail > 1e-10 && prefix > 1e-10 &&
        Math.abs(xr[right]) > .35 * Math.sqrt(tail * prefix)) return true;
  }
  return false;
}

function atBoundary(x: Float32Array, y: Float32Array, offset: number, abort: () => boolean) {
  // Отступ от края нужен для уточнения сдвига между шагами спектра.
  const margin = 3 * HOP;
  const begin = Math.max(0, -offset), end = Math.min(x.length, y.length - offset);
  if (end - begin < MIN_SHARED * RATE || end - begin >= 12 * RATE) return null;
  const from = begin + margin, length = end - margin - from;
  const hit = verify(x.subarray(from, from + length), y, offset + from, abort);
  if (!hit || hit.hits.length < 4 || hit.hits.filter(h => h.unique).length < 3) return null;
  if (repeated(y, hit.lag, length, abort, true) || repeated(x, from / RATE, length, abort, true)) return null;
  return { lag: hit.lag - from / RATE, hits: hit.hits.map(h => ({ ...h, at: h.at + from / RATE })) };
}

// Основная и резервная дорожки одного микрофона не дают двух подтверждений.
// Сопоставляем только часть, общую для всех трёх записей, с учётом полярности.
function independent(a: Float32Array, b: Float32Array, lagA: number, lagB: number, length: number) {
  const i = Math.round(lagA * RATE), j = Math.round(lagB * RATE);
  const begin = Math.max(0, -i, -j) + RATE / 20;
  const end = Math.min(length, a.length - i, b.length - j) - RATE / 20;
  if (end - begin < 2 * RATE) return false;
  // Первые разности уменьшают влияние общего низкочастотного гула.
  const radius = Math.round(.002 * RATE);
  for (let d = -radius; d <= radius; d++) {
    let aa = 0, bb = 0, ab = 0;
    for (let n = begin; n < end; n++) {
      const x = a[i + n] - a[i + n - 1], y = b[j + n + d] - b[j + n + d - 1];
      aa += x * x;
      bb += y * y;
      ab += x * y;
    }
    if (Math.abs(ab) >= .5 * Math.sqrt(aa * bb)) return false;
  }
  return true;
}

export async function firstLinks<T extends LinkSource>(targets: T[], refs: T[], read: ReadSpectrum, abort: () => boolean, edges = false, third = false) {
  type Result = { target: T; ref: T; start: number; ratio: number; hits: { at: number; score: number }[] };
  const results: Result[] = [];
  // Ограничиваем чтение на весь проект. Не выбираем первые N камер:
  // пропущенная опора может содержать такой же фрагмент.
  if (!targets.length || !refs.length || targets.length > 12 || refs.length > 8 ||
      refs.reduce((s, r) => s + r.clip.durationSec, 0) > 240) return results;
  if (refs.some(r => r.clip.durationSec < 12 || r.clip.durationSec > 120)) return results;
  if (edges && (targets.length !== 1 || refs.length !== 1)) return results;
  const sources = [];
  for (const ref of refs) {
    const fp = await fingerprint(ref, read, abort);
    if (!fp) return [];
    sources.push({ ref, ...fp });
  }
  for (const target of targets) {
    if (abort()) return [];
    if (!(target.clip.durationSec >= 4 && (target.clip.durationSec < 12 || (edges || third) && target.clip.durationSec <= 30))) continue;
    const fp = await fingerprint(target, read, abort);
    if (!fp) continue;
    const index = indexOfPeaks(fp.frames);
    const matches: Result[] = [];
    for (const { ref, pcm, frames } of sources) {
      if (abort()) return [];
      if (target.clip.id === ref.clip.id) continue;
      const guess = locate(index, fp.frames.length, frames, edges);
      if (!guess) continue;
      if (guess.ratio < 2) { matches.length = 0; break; }
      if (edges && (guess.offset < -3 * HOP || guess.offset + fp.pcm.length > pcm.length + 3 * HOP)) {
        const hit = atBoundary(fp.pcm, pcm, guess.offset, abort);
        if (hit) matches.push({ target, ref, start: ref.start + hit.lag, ratio: guess.ratio, hits: hit.hits });
        continue;
      }
      if (target.clip.durationSec >= 12) continue;
      const verified = verify(fp.pcm, pcm, guess.offset, abort);
      // Неравная громкость и сдвиг сетки спектра могут скрыть повтор
      // при подсчёте ключей. Ищем дубликат уже в самой опоре.
      if (verified && repeated(pcm, verified.lag, fp.pcm.length, abort, edges)) {
        matches.length = 0;
        break;
      }
      if (verified) matches.push({ target, ref, start: ref.start + verified.lag, ratio: guess.ratio, hits: verified.hits });
    }
    if (abort()) return [];
    // У свободного третьего клипа обе опоры должны подтвердить одно время.
    if (!matches.length && third && refs.length === 2 && targets.length === 1) {
      for (const { ref, pcm, frames } of sources) {
        if (abort()) return [];
        if (ref.clip.id === target.clip.id) break;
        const guess = locate(index, fp.frames.length, frames, true);
        if (!guess || guess.ratio < 2) break;
        const hit = atBoundary(fp.pcm, pcm, guess.offset, abort);
        if (!hit) break;
        matches.push({ target, ref, start: ref.start + hit.lag, ratio: guess.ratio, hits: hit.hits });
      }
      if (abort()) return [];
      if (matches.length < 2 || Math.abs(matches[0].start - matches[1].start) > .01 ||
          !independent(sources[0].pcm, sources[1].pcm, matches[0].start - matches[0].ref.start,
            matches[1].start - matches[1].ref.start, fp.pcm.length)) continue;
    }
    if (!matches.length) continue;
    const starts = matches.map(m => m.start);
    if (Math.max(...starts) - Math.min(...starts) > .02) continue;
    matches.sort((a, b) => b.hits.length - a.hits.length || b.ratio - a.ratio || a.start - b.start);
    results.push(matches[0]);
  }
  return results;
}

// Для уже поставленной пары ищем очень похожий фрагмент на другом краю.
// Только предупреждение. При очень высоком сходстве предупреждаем и тогда,
// когда в одной половине мало звука. Положение камер не меняем.
export function competingEdge(x: Features, y: Features, shift: number): boolean {
  const minimum = Math.ceil(MIN_SHARED * FEAT_RATE);
  const table = xcorrFeatures(x, y, minimum);
  if (!table) return false;
  const similar = (begin: number, end: number, delta: number) => {
    let xy = 0, xx = 0, yy = 0;
    for (let i = begin * x.bands; i < end * x.bands; i++) {
      const a = x.data[i], b = y.data[i + delta * x.bands];
      xy += a * b;
      xx += a * a;
      yy += b * b;
    }
    return xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : 0;
  };
  const trim = Math.round(FEAT_RATE / 4);
  for (let j = 0; j < table.scores.length; j++) {
    if (table.scores[j] < .5) continue;
    const k = table.lo + j;
    if (Math.abs(k / FEAT_RATE + shift) < 1) continue;
    const start = Math.max(0, -k), end = Math.min(x.frames, y.frames - k);
    if (end - start >= 12 * FEAT_RATE) continue;
    // У самого среза отпечаток атаки искажён. Сохраняем требования
    // к сходству и проверяем их также без крайних 250 мс.
    const mid = Math.floor((start + end) / 2);
    for (const pad of [0, trim]) {
      const score = pad ? similar(start + pad, end - pad, k) : table.scores[j];
      if (score < .8) continue;
      const left = similar(start + pad, mid, k), right = similar(mid, end - pad, k);
      if (Math.min(left, right) > .7 || (score > .85 && Math.max(left, right) > .85)) return true;
    }
  }
  return false;
}
