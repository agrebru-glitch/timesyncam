import { fft, FINE_SR, gccPhat, xcorrFeatures } from './audioFeatures.ts';
import type { Features } from './audioFeatures.ts';

// На разных микрофонах атаки могут быть слабыми. Сравниваем и нарастание,
// и затухание по девяти полосам, независимо от уровня каждой полосы.
const SIZE = 2048;
const HOP = FINE_SR / 100;
const boundaries = [100, 200, 400, 600, 900, 1300, 2000, 3000, 4500, 6750]
  .map(hz => Math.round(hz * SIZE / FINE_SR));
const hann = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (SIZE - 1)));

function changes(samples: Float32Array): Features {
  const bands = boundaries.length - 1;
  const n = Math.floor((samples.length - SIZE) / HOP) + 1;
  const energy = new Float64Array(n * bands);
  const mean = new Float64Array(bands);
  const re = new Float64Array(SIZE);
  const im = new Float64Array(SIZE);
  for (let t = 0; t < n; t++) {
    for (let i = 0; i < SIZE; i++) re[i] = samples[t * HOP + i] * hann[i];
    im.fill(0);
    fft(re, im, false);
    for (let b = 0; b < bands; b++) {
      let sum = 0;
      for (let i = boundaries[b]; i < boundaries[b + 1]; i++) sum += re[i] ** 2 + im[i] ** 2;
      energy[t * bands + b] = sum;
      mean[b] += sum / n;
    }
  }
  const data = new Float32Array((n - 2) * bands);
  for (let i = 0; i < data.length; i++) {
    const floor = Math.max(1e-10, mean[i % bands] * 0.001);
    const delta = Math.log((energy[i + 2 * bands] + floor) / (energy[i] + floor));
    data[i] = Math.max(-3, Math.min(3, delta));
  }
  return { frames: n - 2, bands, data };
}

export const BAND_MARGIN = 0.2;

// Проверка половины клипа. Оба канала должны указывать на уже предложенную
// позицию. Соседние окна волны считаются отдельно, каждое даёт один голос.
export function bandEvidence(x: Float32Array, y: Float32Array): number[] {
  const pad = Math.round(BAND_MARGIN * FINE_SR);
  if (x.length < FINE_SR || y.length < x.length + 2 * pad) return [];
  const target = changes(x);
  const table = xcorrFeatures(target, changes(y), target.frames);
  if (!table) return [];
  let near = 0;
  let rival = 0;
  for (let i = 0; i < table.scores.length; i++) {
    const distance = Math.abs(i + table.lo - pad / HOP);
    if (distance <= 2) near = Math.max(near, table.scores[i]);
    if (distance >= 10) rival = Math.max(rival, table.scores[i]);
  }
  if (near < 0.12 || near < rival * 1.5) return [];
  const votes: number[] = [];
  const size = Math.floor(x.length / 2);
  const margin = Math.round(0.05 * FINE_SR);
  for (const at of [0, size]) {
    const a = x.subarray(at, at + size);
    const b = y.subarray(pad + at - margin, pad + at + size + margin);
    const g = gccPhat(a, b, FINE_SR, margin, margin, margin, 0.75);
    if (g && g.confidence >= 4 && Math.abs(g.lag) <= 0.01 * FINE_SR) votes.push(g.lag / FINE_SR);
  }
  return votes;
}

export function consistentVotes(votes: number[]): boolean {
  return votes.some(lag => votes.filter(v => Math.abs(v - lag) <= 0.0015).length >= 3);
}
