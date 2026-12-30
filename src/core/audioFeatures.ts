// Отпечаток звука и точная сверка. Всё автоматически: программа сама выбирает канал и полосы частот.
//
// Отпечаток: звук делится на 12 полос от 150 Гц до 7 кГц, в каждой отмечаются резкие подъёмы громкости
// относительно обычного уровня полосы (хлопок, удар, свисток, начало слова). Ниже 150 Гц — ветер и гул,
// они не участвуют. Шум, который звучит ровно (трибуны, гул зала), подъёмов почти не даёт.
//
// Точная сверка (GCC-PHAT): сравнение самой волны на 48 кГц с выравниванием по фазе — стандартный способ
// находить задержку между микрофонами. Даёт точность в доли миллисекунды.

export const FEAT_RATE = 100; // кадров отпечатка в секунду
export const FEAT_SR = 16000;
export const FINE_SR = 48000;
const WIN = 512;
const BANDS = 12;
const F_LOW = 150;
const F_HIGH = 7000;

export interface Features {
  frames: number;
  bands: number;
  data: Float32Array; // кадры × полосы
}

// Быстрое преобразование Фурье по месту, длина — степень двойки.
export function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

export function nextPow2(n: number): number {
  let s = 1;
  while (s < n) s *= 2;
  return s;
}

const hann = (() => {
  const w = new Float64Array(WIN);
  for (let i = 0; i < WIN; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
  return w;
})();

function bandBins(sr: number): number[] {
  const edges: number[] = [];
  for (let i = 0; i <= BANDS; i++) {
    const f = F_LOW * (F_HIGH / F_LOW) ** (i / BANDS);
    edges.push(Math.max(1, Math.min(WIN / 2, Math.round((f * WIN) / sr))));
  }
  return edges;
}

export interface RawFeatures {
  feat: Features;
  clarity: number; // насколько звук «разборчивый»: во сколько раз сильные атаки выше обычного уровня
}

// Громкость по полосам для каждого кадра — первый шаг отпечатка. Считается потоком: звук можно подавать
// кусками по мере чтения файла, так отпечаток двухчасовой записи не требует держать всю волну в памяти.
export class BandEnergy {
  private readonly hop: number;
  private readonly edges: number[];
  private readonly re = new Float64Array(WIN);
  private readonly im = new Float64Array(WIN);
  private tail = new Float32Array(0); // хвост прошлого куска, которого не хватило на целое окно
  private out: Float32Array;
  frames = 0;
  peak = 0;

  private readonly sr: number;

  constructor(sr: number, expectedFrames = 1024) {
    this.sr = sr;
    this.hop = Math.round(sr / FEAT_RATE);
    this.edges = bandBins(sr);
    this.out = new Float32Array(Math.max(1, expectedFrames) * BANDS);
  }

  // До первого различия каналов достаточно одного потока. Неполное окно
  // и уже накопленные энергии нужны обоим каналам на границе разделения.
  fork(): BandEnergy {
    const copy = new BandEnergy(this.sr, this.out.length / BANDS);
    copy.out.set(this.energy());
    copy.tail = this.tail.slice();
    copy.frames = this.frames;
    copy.peak = this.peak;
    return copy;
  }

  push(chunk: Float32Array): void {
    for (let i = 0; i < chunk.length; i++) {
      const a = Math.abs(chunk[i]);
      if (a > this.peak) this.peak = a;
    }
    const buf = new Float32Array(this.tail.length + chunk.length);
    buf.set(this.tail);
    buf.set(chunk, this.tail.length);
    let off = 0;
    for (; off + WIN <= buf.length; off += this.hop) this.frame(buf, off);
    this.tail = buf.slice(off);
  }

  private frame(buf: Float32Array, off: number): void {
    const { re, im, edges } = this;
    for (let i = 0; i < WIN; i++) {
      re[i] = buf[off + i] * hann[i];
      im[i] = 0;
    }
    fft(re, im, false);
    if ((this.frames + 1) * BANDS > this.out.length) {
      const grown = new Float32Array(this.out.length * 2);
      grown.set(this.out);
      this.out = grown;
    }
    for (let b = 0; b < BANDS; b++) {
      let s = 0;
      for (let k = edges[b]; k < Math.max(edges[b] + 2, edges[b + 1]); k++) s += re[k] * re[k] + im[k] * im[k];
      this.out[this.frames * BANDS + b] = s;
    }
    this.frames++;
  }

  energy(): Float32Array {
    return this.out.subarray(0, this.frames * BANDS);
  }
}

function median(sorted: Float64Array): number {
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

// Из громкости по полосам — отпечаток атак.
export function featuresFromEnergy(energyIn: ArrayLike<number>, n: number): RawFeatures {
  const energy = Float64Array.from({ length: n * BANDS }, (_, i) => energyIn[i]);
  // Громкость полосы относительно её обычного уровня: ровный шум даёт около нуля, хлопок — сильный всплеск.
  const column = new Float64Array(n);
  for (let b = 0; b < BANDS; b++) {
    for (let t = 0; t < n; t++) column[t] = energy[t * BANDS + b];
    const floor = median(Float64Array.from(column).sort()) + 1e-12;
    for (let t = 0; t < n; t++) energy[t * BANDS + b] = Math.log(1 + energy[t * BANDS + b] / floor);
  }
  const data = new Float32Array(n * BANDS);
  const summed = new Float64Array(n);
  for (let t = 1; t < n; t++) {
    for (let b = 0; b < BANDS; b++) {
      const v = Math.max(0, energy[t * BANDS + b] - energy[(t - 1) * BANDS + b]);
      data[t * BANDS + b] = v;
      summed[t] += v;
    }
  }
  // Оставляем только явные атаки: в каждой полосе всё, что не выше обычного «дрожания» шума, обнуляется.
  // Тогда ровный шум вообще не участвует в сравнении, а масштаб у всех полос общий.
  let total = 0;
  const col = new Float64Array(n);
  for (let b = 0; b < BANDS; b++) {
    for (let t = 0; t < n; t++) col[t] = data[t * BANDS + b];
    const med = median(Float64Array.from(col).sort());
    const mad = median(Float64Array.from(col, (v) => Math.abs(v - med)).sort());
    const thr = med + 2 * mad;
    let mean = 0;
    for (let t = 0; t < n; t++) {
      col[t] = Math.max(0, col[t] - thr);
      mean += col[t];
    }
    mean /= n || 1;
    for (let t = 0; t < n; t++) {
      const v = col[t] - mean;
      data[t * BANDS + b] = v;
      total += v * v;
    }
  }
  const sd = Math.sqrt(total / (n * BANDS || 1)) || 1;
  for (let i = 0; i < data.length; i++) data[i] /= sd;
  const sorted = Float64Array.from(summed).sort();
  const p = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))] : 0);
  const clarity = sorted.length ? p(0.98) / (p(0.5) + 1e-3) : 0;
  return { feat: { frames: n, bands: BANDS, data }, clarity };
}

export function bandFeatures(samples: Float32Array, sr: number): RawFeatures {
  const e = new BandEnergy(sr, Math.ceil(samples.length / Math.round(sr / FEAT_RATE)) + 1);
  e.push(samples);
  return featuresFromEnergy(e.energy(), e.frames);
}

// Каналы несут разный звук хотя бы на одном звучащем участке: сходство отпечатков каналов по участкам в минуту
// ниже ALT_SIMILARITY. У рекордера тестера церемонию на улице слышал только левый канал (сходство 0,31), камера
// с петличкой в одном канале — 0,27 на всю длину; у обычной стереокамеры — 0,7–1,0. Участки тише четверти
// обычного уровня не считаются: в паузах оба канала — шум, и их несходство ничего не говорит.
// Только у записей длиннее двух участков: на коротком клипе выбор канала по ясности и так сделан по самому участку,
// а беда — один канал на часы записи.
export const ALT_SIMILARITY = 0.6;
const ALT_SEGMENT = 60; // секунд
export function channelsDiffer(a: Features, b: Features): boolean {
  const n = Math.min(a.frames, b.frames);
  const B = a.bands;
  const seg = ALT_SEGMENT * FEAT_RATE;
  const parts: { sab: number; saa: number; sbb: number }[] = [];
  for (let s = 0; s < n; s += seg) {
    const e = Math.min(n, s + seg);
    if (e - s < seg / 2 && parts.length) break;
    let sab = 0;
    let saa = 0;
    let sbb = 0;
    for (let i = s * B; i < e * B; i++) {
      sab += a.data[i] * b.data[i];
      saa += a.data[i] * a.data[i];
      sbb += b.data[i] * b.data[i];
    }
    parts.push({ sab, saa, sbb });
  }
  if (parts.length < 2) return false;
  const loud = parts.map((p) => Math.max(p.saa, p.sbb));
  const usual = median(Float64Array.from(loud).sort());
  return parts.some((p, i) => loud[i] >= usual / 4 && p.saa > 0 && p.sbb > 0 && p.sab / Math.sqrt(p.saa * p.sbb) < ALT_SIMILARITY);
}

// Каналы с разным звуком (внешний микрофон и встроенный) — берём тот, где атаки звука чётче.
export function pickChannel(channels: Float32Array[], sr: number, peakOf: (s: Float32Array) => number, silenceDb: number): { feat: Features; channel: number; peakDb: number } {
  let best: { feat: Features; channel: number; peakDb: number; clarity: number } | null = null;
  let loudest = -Infinity;
  channels.forEach((ch, i) => {
    const peak = peakOf(ch);
    loudest = Math.max(loudest, peak);
    if (peak < silenceDb) return;
    if (i > 0 && channels.length === 2 && identical(channels[0], ch)) return;
    const f = bandFeatures(ch, sr);
    if (!best || f.clarity > best.clarity) best = { feat: f.feat, channel: i, peakDb: peak, clarity: f.clarity };
  });
  if (best) {
    const b = best as { feat: Features; channel: number; peakDb: number };
    return { feat: b.feat, channel: b.channel, peakDb: b.peakDb };
  }
  return { feat: bandFeatures(channels[0], sr).feat, channel: 0, peakDb: loudest };
}

function identical(a: Float32Array, b: Float32Array): boolean {
  const n = Math.min(a.length, b.length, 4000);
  for (let i = 0; i < n; i += 7) if (Math.abs(a[i] - b[i]) > 1e-6) return false;
  return true;
}

// Сравнение отпечатков при всех сдвигах сразу: score(k) — насколько target[0..] совпадает с ref[k..].
export interface ScoreTable {
  lo: number;
  scores: Float64Array;
}

// Кусок отпечатка с кадра from длиной len (за краями — тишина).
export function sliceFeatures(f: Features, from: number, len: number): Features {
  const out = new Float32Array(len * f.bands);
  const s = Math.max(0, from);
  const e = Math.min(f.frames, from + len);
  if (e > s) out.set(f.data.subarray(s * f.bands, e * f.bands), (s - from) * f.bands);
  return { frames: len, bands: f.bands, data: out };
}

// Есть ли в куске отпечатка атаки звука, а не только тишина и ровный шум.
export function hasAttacks(f: Features): boolean {
  let n = 0;
  for (let i = 0; i < f.data.length; i++) if (f.data[i] > 1) n++;
  return n >= f.frames * 0.01;
}

// Грубый отпечаток: максимум по k кадрам — атаки не теряются.
export function poolFeatures(f: Features, k: number): Features {
  const n = Math.ceil(f.frames / k);
  const out = new Float32Array(n * f.bands);
  for (let t = 0; t < n; t++) {
    for (let b = 0; b < f.bands; b++) {
      let m = -Infinity;
      for (let j = t * k; j < Math.min(f.frames, (t + 1) * k); j++) m = Math.max(m, f.data[j * f.bands + b]);
      out[t * f.bands + b] = m;
    }
  }
  return { frames: n, bands: f.bands, data: out };
}

export interface XcorrSpectrum {
  size: number;
  re: Float64Array[];
  im: Float64Array[];
  bytes: number;
}

export type XcorrCache = Map<Features, XcorrSpectrum>;

export function createXcorrCache(): XcorrCache {
  return new Map();
}

const CACHE_MIN_SIZE = 32768;
const CACHE_MAX_BYTES = 256 * 1024 * 1024;

function buildHalfSpectra(f: Features, size: number): XcorrSpectrum {
  const half = size >> 1;
  const B = f.bands;
  const n = f.frames;
  const len = half + 1;
  const re: Float64Array[] = new Array(B);
  const im: Float64Array[] = new Array(B);
  const zr = new Float64Array(size);
  const zi = new Float64Array(size);
  for (let b = 0; b < B; b += 2) {
    zr.fill(0);
    zi.fill(0);
    for (let i = 0; i < n; i++) zr[i] = f.data[i * B + b];
    const hasSecond = b + 1 < B;
    if (hasSecond) for (let i = 0; i < n; i++) zi[i] = f.data[i * B + b + 1];
    fft(zr, zi, false);
    const re0 = new Float64Array(len);
    const im0 = new Float64Array(len);
    re0[0] = zr[0];
    re0[half] = zr[half];
    if (hasSecond) {
      const re1 = new Float64Array(len);
      const im1 = new Float64Array(len);
      re1[0] = zi[0];
      re1[half] = zi[half];
      for (let k = 1; k < half; k++) {
        const nk = size - k;
        re0[k] = 0.5 * (zr[k] + zr[nk]);
        im0[k] = 0.5 * (zi[k] - zi[nk]);
        re1[k] = 0.5 * (zi[k] + zi[nk]);
        im1[k] = 0.5 * (zr[nk] - zr[k]);
      }
      re[b] = re0;
      im[b] = im0;
      re[b + 1] = re1;
      im[b + 1] = im1;
    } else {
      for (let k = 1; k < half; k++) {
        re0[k] = zr[k];
        im0[k] = zi[k];
      }
      re[b] = re0;
      im[b] = im0;
    }
  }
  return { size, re, im, bytes: B * 2 * len * 8 };
}

function getCachedSpectra(cache: XcorrCache, f: Features, size: number): XcorrSpectrum {
  const hit = cache.get(f);
  if (hit && hit.size === size) {
    cache.delete(f);
    cache.set(f, hit);
    return hit;
  }
  const spec = buildHalfSpectra(f, size);
  let total = spec.bytes;
  for (const v of cache.values()) total += v.bytes;
  for (const [k, v] of cache) {
    if (total <= CACHE_MAX_BYTES) break;
    cache.delete(k);
    total -= v.bytes;
  }
  cache.set(f, spec);
  return spec;
}

export function xcorrFeatures(target: Features, ref: Features, minOverlap: number, cache?: XcorrCache): ScoreTable | null {
  const n = target.frames;
  const m = ref.frames;
  const B = target.bands;
  if (n < 2 || m < 2 || n < minOverlap || m < minOverlap || n + m - 2 * minOverlap < 0) return null;
  // Нужны только сдвиги от minOverlap − n до m − minOverlap. При таком периоде
  // соседние копии этих сдвигов уже за пределами пересечения (≤ −n или ≥ m).
  const size = nextPow2(n + m - minOverlap);
  const half = size >> 1;
  const accR = new Float64Array(size);
  const accI = new Float64Array(size);
  const zr = new Float64Array(size);
  const zi = new Float64Array(size);

  if (cache && size >= CACHE_MIN_SIZE) {
    const longRef = m >= n;
    const longF = longRef ? ref : target;
    const shortF = longRef ? target : ref;
    const sn = shortF.frames;
    const inv = longRef ? 1 : -1;
    const spec = getCachedSpectra(cache, longF, size);
    for (let b = 0; b < B; b += 2) {
      zr.fill(0);
      zi.fill(0);
      for (let i = 0; i < sn; i++) zr[i] = shortF.data[i * B + b];
      const hasSecond = b + 1 < B;
      if (hasSecond) for (let i = 0; i < sn; i++) zi[i] = shortF.data[i * B + b + 1];
      fft(zr, zi, false);
      const lre0 = spec.re[b];
      const lim0 = spec.im[b];
      accR[0] += lre0[0] * zr[0];
      accR[half] += lre0[half] * zr[half];
      if (hasSecond) {
        const lre1 = spec.re[b + 1];
        const lim1 = spec.im[b + 1];
        accR[0] += lre1[0] * zi[0];
        accR[half] += lre1[half] * zi[half];
        for (let k = 1; k < half; k++) {
          const nk = size - k;
          const x0r = 0.5 * (zr[k] + zr[nk]);
          const x0i = 0.5 * (zi[k] - zi[nk]);
          const x1r = 0.5 * (zi[k] + zi[nk]);
          const x1i = 0.5 * (zr[nk] - zr[k]);
          const pr = (lre0[k] * x0r + lim0[k] * x0i) + (lre1[k] * x1r + lim1[k] * x1i);
          const pi = inv * ((lim0[k] * x0r - lre0[k] * x0i) + (lim1[k] * x1r - lre1[k] * x1i));
          accR[k] += pr;
          accI[k] += pi;
          accR[nk] += pr;
          accI[nk] -= pi;
        }
      } else {
        for (let k = 1; k < half; k++) {
          const nk = size - k;
          const pr = lre0[k] * zr[k] + lim0[k] * zi[k];
          const pi = inv * (lim0[k] * zr[k] - lre0[k] * zi[k]);
          accR[k] += pr;
          accI[k] += pi;
          accR[nk] += pr;
          accI[nk] -= pi;
        }
      }
    }
  } else {
    // Оба входа вещественные: считаем их спектры за один комплексный БПФ.
    for (let b = 0; b < B; b++) {
      zr.fill(0);
      zi.fill(0);
      for (let j = 0; j < m; j++) zr[j] = ref.data[j * B + b];
      for (let i = 0; i < n; i++) zi[i] = target.data[i * B + b];
      fft(zr, zi, false);
      accR[0] += zr[0] * zi[0];
      accR[half] += zr[half] * zi[half];
      for (let k = 1; k < half; k++) {
        const nk = size - k;
        const xr = 0.5 * (zr[k] + zr[nk]);
        const xi = 0.5 * (zi[k] - zi[nk]);
        const yr = 0.5 * (zi[k] + zi[nk]);
        const yi = 0.5 * (zr[nk] - zr[k]);
        const pr = xr * yr + xi * yi;
        const pi = xi * yr - xr * yi;
        accR[k] += pr;
        accI[k] += pi;
        accR[nk] += pr;
        accI[nk] -= pi;
      }
    }
  }
  fft(accR, accI, true);
  const et = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let b = 0; b < B; b++) s += target.data[i * B + b] ** 2;
    et[i + 1] = et[i] + s;
  }
  const er = new Float64Array(m + 1);
  for (let j = 0; j < m; j++) {
    let s = 0;
    for (let b = 0; b < B; b++) s += ref.data[j * B + b] ** 2;
    er[j + 1] = er[j] + s;
  }
  const lo = -(n - minOverlap);
  const hi = m - minOverlap;
  const scores = new Float64Array(hi - lo + 1);
  for (let k = lo; k <= hi; k++) {
    const i0 = Math.max(0, -k);
    const i1 = Math.min(n, m - k);
    const st = et[i1] - et[i0];
    const sr = er[i1 + k] - er[i0 + k];
    scores[k - lo] = st > 0 && sr > 0 ? accR[k >= 0 ? k : size + k] / Math.sqrt(st * sr) : -1;
  }
  return { lo, scores };
}

function gccInput(x: Float32Array, y: Float32Array, sr: number) {
  const size = nextPow2(x.length + y.length);
  const xr = new Float64Array(size);
  const xi = new Float64Array(size);
  const yr = new Float64Array(size);
  const yi = new Float64Array(size);
  // Плавные края куска, чтобы обрез не давал ложных щелчков.
  const taper = Math.min(Math.floor(x.length / 10), Math.round(sr * 0.05));
  for (let i = 0; i < x.length; i++) {
    let w = 1;
    if (i < taper) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / taper);
    else if (i > x.length - taper) w = 0.5 - 0.5 * Math.cos((Math.PI * (x.length - i)) / taper);
    xr[i] = x[i] * w;
  }
  for (let j = 0; j < y.length; j++) yr[j] = y[j];
  fft(xr, xi, false);
  fft(yr, yi, false);
  return { xr, xi, yr, yi, size, sr };
}

type Band = readonly [number, number];

// Точная задержка между двумя кусками волны. x[0] при нулевом сдвиге совпадает с y[off].
// rival — высота самого сильного другого пика в пределах ±rivalLag относительно лучшего: эхо зала даёт второй пик
// на своей задержке, и тогда неясно, какой из них — прямой звук. Ищется шире, чем сам сдвиг: отражение бывает
// дальше окна поиска (y для этого берётся с запасом).
export function gccPhat(x: Float32Array, y: Float32Array, sr: number, off: number, maxLag: number, rivalLag = maxLag, whitening: 1 | 0.75 = 1, band?: readonly [number, number]): { lag: number; confidence: number; rival: number; rivalLag: number } | null {
  return gccPeak(gccInput(x, y, sr), off, maxLag, rivalLag, whitening, band);
}

// Для двух полос одни и те же входные спектры. После первой проверки
// ненужные частоты можно отбросить, после второй освободить весь буфер.
export function gccPhatBands(x: Float32Array, y: Float32Array, sr: number, radius: number,
  low: Band, high: Band) {
  const input = gccInput(x, y, sr);
  const a = gccPeak(input, radius, radius, radius, 1, low, true);
  if (!a) return null;
  const b = gccPeak(input, radius, radius, radius, 1, high);
  return b ? [a, b] as const : null;
}

function gccPeak(input: ReturnType<typeof gccInput>, off: number, maxLag: number, rivalLag: number,
  whitening: 1 | 0.75, band?: Band, preserve = false) {
  const { xr: ar, xi: ai, yr, yi, size, sr } = input;
  const loBin = Math.round(((band?.[0] ?? 150) * size) / sr);
  const hiBin = Math.round((Math.min(band?.[1] ?? 8000, sr / 2 - 1) * size) / sr);
  if (band) {
    // После нормировки PHAT почти пустая полоса может выглядеть убедительно.
    // Проверяем наличие сигнала до нормировки, не меняя обычную сверку.
    let ax = 0, ay = 0, bx = 0, by = 0;
    for (let k = 1; k <= size / 2; k++) {
      const px = ar[k] ** 2 + ai[k] ** 2, py = yr[k] ** 2 + yi[k] ** 2;
      ax += px;
      ay += py;
      if (k >= loBin && k <= hiBin) {
        bx += px;
        by += py;
      }
    }
    if (bx <= ax * 1e-5 || by <= ay * 1e-5) return null;
  }
  const xr = preserve ? new Float64Array(size) : ar;
  const xi = preserve ? new Float64Array(size) : ai;
  for (let k = 0; k < size; k++) {
    const f = k <= size / 2 ? k : size - k;
    if (f < loBin || f > hiBin) {
      xr[k] = 0;
      xi[k] = 0;
      continue;
    }
    const gr = yr[k] * ar[k] + yi[k] * ai[k];
    const gi = yi[k] * ar[k] - yr[k] * ai[k];
    // Частичное выравнивание сохраняет больше веса у полос с сильным сигналом.
    const power = Math.hypot(gr, gi) + 1e-12;
    const mag = whitening === 1 ? power : power ** whitening;
    xr[k] = gr / mag;
    xi[k] = gi / mag;
  }
  fft(xr, xi, true);
  let best = -Infinity;
  let bestK = -1;
  for (let k = off - maxLag; k <= off + maxLag; k++) {
    if (k < 0 || k >= size) continue;
    if (xr[k] > best) {
      best = xr[k];
      bestK = k;
    }
  }
  // Фон — по всему окну, где ищется соперник: в узком окне поиска (±20 мс) лежат склоны самого пика и отражения
  // у микрофона, фон выходил завышенным, и чёткий пик казался слабым.
  const span = Math.max(maxLag, rivalLag);
  let sum2 = 0;
  let count = 0;
  for (let k = off - span; k <= off + span; k++) {
    if (k < 0 || k >= size) continue;
    sum2 += xr[k] * xr[k];
    count++;
  }
  if (bestK < 0 || best <= 0 || count === 0) return null;
  const rms = Math.sqrt(sum2 / count) || 1e-12;
  let frac = 0;
  if (bestK > 0 && bestK < size - 1) {
    const y0 = xr[bestK - 1];
    const y1 = xr[bestK];
    const y2 = xr[bestK + 1];
    const d = y0 - 2 * y1 + y2;
    if (d < 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / d));
  }
  // Другой пик — локальный максимум дальше 0,2 мс от лучшего (ширина самого пика при полосе до 8 кГц).
  const guard = Math.max(2, Math.round(sr * 0.0002));
  let second = 0;
  let secondK = bestK;
  for (let k = Math.max(1, off - rivalLag); k <= Math.min(size - 2, off + rivalLag); k++) {
    if (Math.abs(k - bestK) <= guard) continue;
    const v = xr[k];
    if (v > second && v >= xr[k - 1] && v >= xr[k + 1]) {
      second = v;
      secondK = k;
    }
  }
  return { lag: bestK + frac - off, confidence: best / rms, rival: second / best, rivalLag: secondK - off };
}
