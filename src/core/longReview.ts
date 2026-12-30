import { FEAT_RATE, FINE_SR, gccPhatBands, type Features } from './audioFeatures.ts';
import type { AudioFetch, AudioPiece } from './audioSync.ts';
import type { Proposal, ReviewClip, WaveVote } from './spectralReview.ts';

const WIDTH = 4 * FEAT_RATE;
const RANGE = 1.5 * FEAT_RATE;
const GROUPS = 3;
type Vote = Proposal['votes'][number];
export type LongSource = ReviewClip & { audio: AudioPiece };

// Три группы по четыре полосы. Местное среднее убирает фон тихих и громких
// частей файла, который иначе создаёт высокий балл даже между разными сценами.
function profile(f: Features) {
  const a = new Float32Array(f.frames * GROUPS);
  for (let i = 0; i < a.length; i++) {
    const k = i * 4;
    a[i] = Math.max(-2, Math.min(7, f.data[k] + f.data[k + 1] + f.data[k + 2] + f.data[k + 3]));
  }
  const high = new Float32Array(a.length);
  for (let c = 0; c < GROUPS; c++) {
    let sum = 0;
    for (let i = c; i < a.length; i += GROUPS) {
      sum += a[i];
      if (i >= 11 * GROUPS) sum -= a[i - 11 * GROUPS];
      if (i >= 10 * GROUPS) high[i - 5 * GROUPS] = a[i - 5 * GROUPS] - sum / 11;
    }
  }
  return high;
}

// Первые 4 с идут на поиск. Следующие 4 с оставляем для независимой проверки.
function scan(x: Float32Array, y: Float32Array, delta: number, abort: () => boolean) {
  const result: Vote[] = [];
  const offset = Math.round(delta * FEAT_RATE);
  const first = Math.max(0, RANGE - offset) + 10;
  const end = Math.min(x.length / GROUPS, y.length / GROUPS - offset - RANGE) - 10;
  const scores = new Float64Array(2 * RANGE + 1);
  const step = Math.max(2 * WIDTH, Math.ceil((end - first) / 240));
  const size = WIDTH * GROUPS;
  for (let pos = first; pos + 2 * WIDTH <= end; pos += step) {
    if (abort()) return [];
    const i = pos * GROUPS, k = (pos + offset - RANGE) * GROUPS;
    let xx = 0, yy = 0;
    for (let j = 0; j < size; j++) {
      xx += x[i + j] ** 2;
      yy += y[k + j] ** 2;
    }
    if (xx < 1) continue;
    for (let z = 0; z < scores.length; z++) {
      const b = k + z * GROUPS;
      let dot = 0;
      for (let j = 0; j < size; j++) dot += x[i + j] * y[b + j];
      scores[z] = yy > 1 ? dot / Math.sqrt(xx * yy) : 0;
      for (let j = b; j < b + GROUPS; j++) yy += y[j + size] ** 2 - y[j] ** 2;
    }
    let best = 0;
    for (let z = 1; z < scores.length; z++) if (scores[z] > scores[best]) best = z;
    let rival = 0;
    for (let z = 0; z < scores.length; z++) if (Math.abs(z - best) > 6) rival = Math.max(rival, scores[z]);
    if (scores[best] >= .16 && scores[best] >= 1.3 * rival) {
      result.push({ at: pos / FEAT_RATE, lag: best - RANGE + offset - delta * FEAT_RATE,
        score: scores[best], ratio: scores[best] / Math.max(.001, rival) });
    }
  }
  return result;
}

// Сравнение с остальной записью, включая далёкие копии с другой громкостью.
// Предварительный отбор по сильным атакам, затем проверка всей формы окна.
function repeated(p: Float32Array, at: number, abort: () => boolean) {
  const start = Math.round(at * FEAT_RATE) * GROUPS, n = WIDTH * GROUPS;
  if (start < 0 || start + n > p.length) return true;
  const peaks: number[] = [];
  let xx = 0;
  for (let j = 0; j < n; j += 20 * GROUPS) {
    let peak = j;
    for (let i = j; i < j + 20 * GROUPS; i++) {
      if (p[start + i] > p[start + peak]) peak = i;
      xx += p[start + i] ** 2;
    }
    if (p[start + peak] > 0) peaks.push(peak);
  }
  if (peaks.length < 8 || xx < 1) return true;
  for (let k = 0; k + n <= p.length; k += GROUPS) {
    if ((k & 4095) === 0 && abort()) return true;
    if (Math.abs(k - start) < 10 * GROUPS) continue;
    let yes = 0;
    for (const i of peaks) if (p[k + i] > .3 * p[start + i]) yes++;
    if (yes * 2 < peaks.length) continue;
    let xy = 0, yy = 0;
    for (let i = 0; i < n; i++) {
      xy += p[start + i] * p[k + i];
      yy += p[k + i] ** 2;
    }
    if (xy > .48 * Math.sqrt(xx * yy)) return true;
  }
  return false;
}

function channels(s: LongSource) {
  return s.audio.alt ? [s.audio, s.audio.alt] : [s.audio];
}

export async function reviewLong(target: LongSource, refs: LongSource[], audio: AudioFetch,
  abort: () => boolean, log: (msg: string) => void, verifyCurrent = false): Promise<Proposal | null> {
  const duration = target.clip.durationSec;
  if (duration <= 120 || abort()) return null;
  const options = refs.filter(r => r.cameraId !== target.cameraId &&
    Math.min(target.start + duration, r.start + r.clip.durationSec) - Math.max(target.start, r.start) >= 24);
  if (!options.length) return null;
  const skip = (reason: string) => {
    log(`Частотная сверка ${target.clip.name}: ${reason}`);
    return null;
  };
  if (options.length > 12 || [target, ...options].some(s => s.clip.audioChannels > 2 ||
      channels(s).some(c => c.feat.bands !== 12 || c.feat.frames > 4 * 3600 * FEAT_RATE))) {
    return skip('превышен объём проверки');
  }
  type Channel = ReturnType<typeof channels>[number];
  const candidates: {ref: LongSource; a: Channel; b: Channel; lag: number; group: Vote[]}[] = [];
  const rivals: Vote[] = [];
  for (const a of channels(target)) {
    const x = profile(a.feat);
    for (const ref of options) for (const b of channels(ref)) {
      if (abort()) return null;
      const votes = scan(x, profile(b.feat), target.start - ref.start, abort);
      // Даже один сильный альтернативный пик может опровергнуть общий сдвиг.
      // Для выбора нового места по-прежнему нужны три независимых участка.
      for (const v of votes) {
        if (v.score >= .3 && v.ratio >= 1.6) rivals.push(v);
      }
      const groups: Vote[][] = [];
      for (const lag of new Set(votes.map(v => v.lag))) {
        const group = votes.filter(v => Math.abs(v.lag - lag) <= 1.5);
        if (group.length < 3) continue;
        groups.push(group);
      }
      if (groups.length) {
        const group = groups.sort((x, y) => y.length - x.length)[0];
        const center = (g: Vote[]) => g.map(v => v.lag).sort((x, y) => x - y)[Math.floor(g.length / 2)];
        const lag = center(group);
        if (groups.some(g => Math.abs(center(g) - lag) > 3.5)) return skip('несколько задержек в одной паре');
        candidates.push({ ref, a, b, lag, group });
      }
    }
  }
  if (!candidates.length) return skip('нет трёх согласованных участков');
  const shifts = candidates.map(c => c.lag / FEAT_RATE);
  if (Math.max(...shifts) - Math.min(...shifts) > .035) {
    return skip(`разные сдвиги ${Math.min(...shifts).toFixed(3)} и ${Math.max(...shifts).toFixed(3)} с`);
  }
  if (rivals.some(v => shifts.some(s => Math.abs(v.lag / FEAT_RATE - s) > .035))) {
    return skip('противоречие между разными участками записи');
  }
  // Для уже измеренной поправки требуем подтверждения у обоих краёв
  // и в середине. Сам сдвиг на основании этих окон не пересчитываем.
  const current = verifyCurrent && shifts.every(s => Math.abs(s) <= .015);
  if (!current && shifts.some(s => Math.abs(s) < .12 || Math.abs(s) >= 1.5)) return skip('малая поправка или край поиска');
  const regions = [
    (t: number) => t <= .2 * duration,
    (t: number) => t >= .35 * duration && t <= .65 * duration,
    (t: number) => t >= .8 * duration,
  ];
  // Каналы и дубли не складывают голоса. Если одна опора плохо слышна,
  // вторая должна заново пройти всю проверку на своих окнах.
  candidates.sort((u, v) => v.group.length - u.group.length || u.ref.clip.id.localeCompare(v.ref.clip.id));
  for (const candidate of candidates.slice(0, 2)) {
    const { ref, a, b, group, lag } = candidate;
    const shift = lag / FEAT_RATE;
    const ranked = group.slice().sort((a, b) => b.score * b.ratio - a.score * a.ratio);
    let top = ranked.slice(0, 8);
    if (current) {
      // Громкий эпизод в одной части не должен занять все восемь проверок.
      const groups = regions.map(inside => ranked.filter(v => inside(v.at + 5.5)));
      if (groups.some(g => g.length === 0)) continue;
      top = [...new Set([...groups.map(g => g[0]), ...ranked])].slice(0, 8);
    }
    const offset = target.start - ref.start + shift;
    const x = profile(a.feat), y = profile(b.feat);
    const wave: WaveVote[] = [];
    for (const v of top) {
      if (abort()) return null;
      const at = v.at + 4.5;
      const [left, right] = await Promise.all([
        audio.samples(target.clip, at, 2, a.channel),
        abort() ? null : audio.samples(ref.clip, at + offset - .15, 2.3, b.channel),
      ]);
      if (abort() || !left || !right) return null;
      if (left.length !== FINE_SR * 2 || right.length !== Math.round(FINE_SR * 2.3)) continue;
      const radius = Math.round(.15 * FINE_SR);
      const pair = gccPhatBands(left, right, FINE_SR, radius, [200, 3600], [4300, 9600]);
      if (!pair) continue;
      const [lo, hi] = pair;
      if (lo.confidence < 8 || lo.rival > .82 || hi.confidence < 8 || hi.rival > .82 ||
          Math.abs(lo.lag - hi.lag) > .002 * FINE_SR) continue;
      if (Math.abs(lo.lag) > .02 * FINE_SR) return skip('волна указывает на другой сдвиг');
      if (repeated(x, v.at, abort) || repeated(y, v.at + offset, abort)) return skip('возможный повтор фрагмента');
      wave.push({ at: at + 1, lagMs: 1000 * (shift + (lo.lag + hi.lag) / (2 * FINE_SR)),
        confidence: Math.min(lo.confidence, hi.confidence), rival: Math.max(lo.rival, hi.rival) });
    }
    if (wave.length < 3) {
      log(`Частотная сверка ${target.clip.name} и ${ref.clip.name}: окон ${group.length}, подтверждений в двух полосах ${wave.length}`);
      continue;
    }
    const lags = wave.map(w => w.lagMs).sort((a, b) => a - b);
    if (current && (regions.some(inside => !wave.some(w => inside(w.at))) || lags.some(v => Math.abs(v) > 4))) continue;
    if (lags[lags.length - 1] - lags[0] > 4) return skip('разные задержки по волне');
    log(`Частотная сверка ${target.clip.name} и ${ref.clip.name}: каналы ${a.channel + 1}/${b.channel + 1}, окон ${group.length}, подтверждений 200–3600 и 4300–9600 Гц ${wave.length}`);
    const votes = group.map(v => ({ ...v, at: v.at + WIDTH / 2 / FEAT_RATE })).sort((x, y) => x.at - y.at);
    return { target, ref, shift: current ? 0 : lags[Math.floor(lags.length / 2)] / 1000, votes, wave };
  }
  return null;
}
