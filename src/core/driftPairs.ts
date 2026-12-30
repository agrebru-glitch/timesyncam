// Допуск проверки WAV и минимальный заметный уход к краю, в секундах.
export const CHECK_SPREAD = 0.008;
export const DRIFT_EFFECT = 0.015;

// Защита уже совпавшей пары. Время события внутри двух исходников, в секундах.
// Повторные и встречные измерения одного и того же звука считаются один раз.
export interface ClockPoint {
  a: string;
  b: string;
  x: number;
  y: number;
}

export interface ClockLink {
  a: string;
  b: string;
  count: number;
  from: number;
  to: number;
  offset: number;
  slope: number;
  noise: number;
  // При неустойчивой оценке темпа сохраняем сами совпадения. В этом случае
  // slope и offset служат только для диагностики и не участвуют в решении.
  events?: [number, number][];
}

function median(xs: number[]) {
  xs.sort((a, b) => a - b);
  const i = xs.length >> 1;
  return xs.length % 2 ? xs[i] : (xs[i - 1] + xs[i]) / 2;
}

export function clockLinks(points: ClockPoint[], windowSec: number): ClockLink[] {
  const byPair = new Map<string, ClockPoint[]>();
  for (const point of points) {
    const { a, b, x, y } = point;
    if (a === b || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    const p = a < b ? point : { a: b, b: a, x: y, y: x };
    const id = JSON.stringify([p.a, p.b]);
    const list = byPair.get(id) ?? [];
    list.push(p);
    byPair.set(id, list);
  }
  const links: ClockLink[] = [];
  for (const list of byPair.values()) {
    const samples: ClockPoint[] = [];
    for (const p of list.sort((l, r) => l.x - r.x || l.y - r.y)) {
      const prev = samples.at(-1);
      if (!prev || Math.min(p.x - prev.x, p.y - prev.y) >= windowSec) samples.push(p);
    }
    if (samples.length < 4) continue;
    // Наклон разности времён. Постоянная акустическая задержка в него не входит.
    const span = samples.at(-1)!.x - samples[0].x;
    const slopes: number[] = [];
    for (const u of samples) for (const v of samples) {
      if (v.x - u.x >= span / 3) slopes.push(((v.y - v.x) - (u.y - u.x)) / (v.x - u.x));
    }
    const slope = median(slopes);
    const offset = median(samples.map(p => p.y - p.x - slope * p.x));
    const error = (p: ClockPoint) => Math.abs(p.y - p.x - slope * p.x - offset);
    const noise = median(samples.map(error));
    const stable = samples.filter(p => error(p) <= 0.001);
    const distributed = (ps: ClockPoint[]) => {
      const from = ps[0].x, to = ps.at(-1)!.x, mid = from + (to - from) / 2;
      return to - from >= span * 0.7 && ps[1].x <= mid && ps.at(-2)!.x >= mid;
    };
    const { a, b } = samples[0];
    if (noise <= 0.0005 && stable.length >= Math.max(4, samples.length * 0.8) && distributed(stable)) {
      links.push({ a, b, from: stable[0].x, to: stable.at(-1)!.x, count: stable.length, slope, offset, noise });
    } else if (distributed(samples)) {
      // Смена говорящего может менять задержку на несколько мс. При большем
      // разбросе никакая расстановка не уместит все события в ±CHECK_SPREAD.
      const delays = samples.map(p => p.y - p.x);
      if (Math.max(...delays) - Math.min(...delays) > 2 * CHECK_SPREAD) continue;
      links.push({ a, b, from: samples[0].x, to: samples.at(-1)!.x, count: samples.length,
        slope, offset, noise, events: samples.map(p => [p.x, p.y]) });
    }
  }
  return links;
}

export interface ClockConflict {
  peer: string;
  beforePpm?: number;
  afterPpm?: number;
  worsenedEvents?: number;
  beforeMs: number;
  afterMs: number;
}

export interface ClockTrack { start: number; duration: number; ratio: number }

export function compareClocks(link: ClockLink, a: ClockTrack, b: ClockTrack) {
  const { from, to, offset, slope } = link;
  // Каждую запись растягивают вокруг её собственной середины. Даже одинаковая
  // поправка скорости способна сдвинуть пару с разными моментами старта.
  const delta = (x: number, ra: number, rb: number, y = x * (1 + slope) + offset) => {
    return b.start - a.start + (y - x) + (y - b.duration / 2) * (rb - 1) - (x - a.duration / 2) * (ra - 1);
  };
  if (link.events) {
    // Только запрет. До поправки все события должны совпадать. После неё
    // хотя бы два разных участка должны стать заметно хуже худшего исходного.
    const before = Math.max(...link.events.map(([x, y]) => Math.abs(delta(x, 1, 1, y))));
    const after = link.events.map(([x, y]) => Math.abs(delta(x, a.ratio, b.ratio, y)));
    const worsenedEvents = after.filter(d => d > before + DRIFT_EFFECT).length;
    return { conflict: before <= CHECK_SPREAD && worsenedEvents >= 2, worsenedEvents,
      beforeMs: before * 1000, afterMs: Math.max(...after) * 1000 };
  }
  const before = [delta(from, 1, 1), delta(to, 1, 1)];
  const after = [delta(from, a.ratio, b.ratio), delta(to, a.ratio, b.ratio)];
  const change = (v: number[]) => v[1] - v[0];
  const worst = (v: number[]) => Math.max(Math.abs(v[0]), Math.abs(v[1]));
  // Как при проверке WAV, учитываем погрешность корреляции в полмиллисекунды.
  // Абсолютная задержка зависит от двух привязок клипов и акустики.
  const margin = Math.max(0.0005, 4 * link.noise);
  const conflict = Math.abs(change(after)) > Math.abs(change(before)) + margin ||
    worst(after) > worst(before) + Math.max(0.001, margin);
  const span = to - from;
  return { conflict, beforePpm: change(before) * 1e6 / span, afterPpm: change(after) * 1e6 / span,
    beforeMs: worst(before) * 1000, afterMs: worst(after) * 1000 };
}

// Одновременная проверка всех принятых поправок. Если один WAV не прошёл проверку,
// его темп остаётся исходным. Из-за этого может стать небезопасным и соседний WAV.
export function conflictingCopies(
  links: ClockLink[], positions: { clipId: string; start: number; end: number }[],
  copies: { clipId: string; ratio: number }[],
) {
  const blocked = new Map<string, ClockConflict>();
  if (!links.length || !copies.length) return blocked;
  const rates = new Map(copies.map(c => [c.clipId, c.ratio]));
  const tracks = new Map(positions.map(p => [p.clipId, {
    start: p.start, duration: p.end - p.start, ratio: rates.get(p.clipId) ?? 1,
  }]));
  // Снимаем конфликтующие поправки целыми проходами, чтобы порядок обхода не влиял на решение.
  for (;;) {
    const remove = new Set<string>();
    for (const link of links) {
      const a = tracks.get(link.a), b = tracks.get(link.b);
      if (!a || !b || (a.ratio === 1 && b.ratio === 1)) continue;
      const { conflict, ...result } = compareClocks(link, a, b);
      if (!conflict) continue;
      const keepA = a.ratio !== 1 && !compareClocks(link, a, { ...b, ratio: 1 }).conflict;
      const keepB = b.ratio !== 1 && !compareClocks(link, { ...a, ratio: 1 }, b).conflict;
      if (a.ratio !== 1 && (!keepA || keepB)) {
        remove.add(link.a);
        blocked.set(link.a, { peer: link.b, ...result });
      }
      if (b.ratio !== 1 && (!keepB || keepA)) {
        remove.add(link.b);
        blocked.set(link.b, { peer: link.a, ...result });
      }
    }
    if (!remove.size) break;
    for (const id of remove) tracks.get(id)!.ratio = 1;
  }
  return blocked;
}
