// Уточнение каждого клипа по звуку — после сборки по кускам.
//
// Сборка ставит записи целиком: внутри куска клипы стоят по тайм-коду или встык и двигаются только вместе.
// Это надёжно, но не точно: тайм-код через паузу бывает сбит на доли секунды (камеру выключали — при включении
// она пересчитывает его по часам с точностью до секунды), BWF-время рекордеров записано целыми секундами,
// «встык» по часам, точным до секунды, бывает ошибочным, а часы звуковых устройств идут со своей скоростью.
// По часам такие сбои не увидеть — часы сами точны лишь до секунды. Их видно только по звуку.
//
// Поэтому каждый клип сверяется по звуку со всеми, кто звучит одновременно с ним, и места всех клипов
// решаются вместе — взвешенным методом наименьших квадратов:
//   • неизвестные — начало каждого клипа и скорость часов каждого звукового устройства (видео — шкала времени);
//   • измерения — сдвиги в окнах звука между парами клипов: сначала по отпечатку (±3 с, потом ±0,25 с,
//     с долями кадра), затем точно по волне на 48 кГц;
//   • связи внутри устройства — с той погрешностью, какой они заслуживают: файлы одной непрерывной записи —
//     жёстко, тайм-код через паузу — ±0,4 с, BWF-время — ±0,6 с, «встык» по часам — ±1 с;
//   • выбросы — ложные совпадения в повторяющейся музыке — гасятся итерациями с весами Хьюбера.
// Ход часов решается здесь же: без выравнивания запись ставится по середине, с выравниванием копия звука
// растягивается на найденный коэффициент.
//
// Модель: момент u внутри клипа (секунды файла) звучит на таймлинии в момент S + u·(1 + p·10⁻⁶), где S — начало
// клипа, p — ход часов его устройства в миллионных. Окно, где момент uc клипа c совпал с моментом ud клипа d, —
// уравнение Sd − Sc + pd·ud·10⁻⁶ − pc·uc·10⁻⁶ = uc − ud, линейное по неизвестным.
import { roughClock } from './clipMeta.ts';
import { defaultTimelineRate } from './fcp7.ts';
import { frameDuration } from './timecode.ts';
import { isTrackTwin } from './sync.ts';
import { recheckWave } from './wideWave.ts';
import type { Camera, ClipMeta, Issue, SyncResult } from './types.ts';
import { FEAT_RATE, FINE_SR, gccPhat, hasAttacks, poolFeatures, sliceFeatures } from './audioFeatures.ts';
import type { Features } from './audioFeatures.ts';
import { SILENCE_DB } from './audioSync.ts';
import { clockLinks, DRIFT_EFFECT, type ClockLink, type ClockPoint } from './driftPairs.ts';
import type { AudioFetch, AudioPiece, DriftEstimate } from './audioSync.ts';
import { formatDurationHuman, pluralRu } from './format.ts';

const PASSES = [
  // Первый проход ловит большие сбои (скачок тайм-кода — до секунды, ложное «встык» — до 2,5 с), второй — точнее.
  // В первом окна принимаются чуть легче: от ложного пика защищает согласие окон пары между собой.
  { pool: 2, search: 3, win: 30, maxWindows: 6, sigma: 0.015, consistency: 0.12, score: 0.08, ratio: 1.25 },
  { pool: 1, search: 0.25, win: 20, maxWindows: 10, sigma: 0.006, consistency: 0.03, score: 0.1, ratio: 1.35 },
];
const STEP = 30; // секунд между окнами сверки
const KEEP_AGREE = 0.03; // окна грубого замера, который остаётся после узкого прохода, согласны в этих пределах
const MIN_OVERLAP = 12; // секунд общего звука, меньше — пару не сравниваем
const NEIGHBOUR = 0.15; // пик в пределах 150 мс от лучшего не считается соперником
const FINE_LEN = 8; // секунд волны в точной сверке: в гулком зале нужно больше звука
// Точная сверка уточняет место в пределах ±20 мс. Шире нельзя: у записи, где отражение громче прямого звука,
// в широком окне самым сильным становится пик эха (проверено: ±60 мс — точка встаёт на эхо 35 мс). Клип, который
// грубая поставила дальше, находится через решение со свободными связями и порог разрыва связи.
const FINE_RANGE = 0.02;
const FINE_CONFIDENCE = 6; // пик GCC-PHAT во столько раз выше фона; согласие точек проверяет общий расчёт
// Точек точной сверки на клип — вдоль всего клипа: по ним виден ход часов и сбой тайм-кода. Сколько — по размеру
// съёмки: на малой (12 клипов) по три точки не хватало, чтобы отличить сбой тайм-кода камеры от хода рекордера.
const CLOCK_CONFIDENCE = 8; // для запрета поправки по связи с другим устройством нужен более ясный пик
const FINE_PER_CLIP = { min: 3, max: 12 };
const FINE_TOTAL = 900; // и не больше 900 на всю съёмку — каждая точка читает звук с диска
const SIGMA_FINE = 0.001;
// Эхо: второй пик в 20–120 мс от лучшего почти той же высоты — неясно, где прямой звук. Точка по отпечатку
// с таким эхо весит вчетверо меньше, точка по волне не берётся: она могла встать на отражение.
const ECHO_SPAN = 0.12;
const ECHO_COARSE = 0.85;
const ECHO_FINE = 0.7;
// Отражение ближе 10 мс (от пола и стен у самого микрофона — 4–6 мс) — не эхо зала: точка берётся. У камеры
// на штативе такое отражение почти в каждой точке, ошибиться на нём можно лишь на доли кадра.
const NEAR_ECHO = 0.01;
const HUBER = 2.5;
const OUTLIER = 6; // измерение дальше шести своих погрешностей от общего решения — ложное
// Слабая привязка клипа к месту после сборки: держит клипы без общего звука, а общий сдвиг всей съёмки
// ложится на менее надёжные часы — тайм-код по часам точнее видео без него, видео — звука с дат файлов.
const PRIOR_START = { exact: 0.2, video: 1, audio: 5 };
const PRIOR_PPM = 300; // ход часов звуковых устройств — обычно десятки миллионных, редко сотни
const MAX_PPM = 600;
// Погрешность связи соседних клипов одного устройства — насколько их взаимному месту можно верить без звука.
const LINK = { rigid: 0.0005, tc: 0.4, bwf: 0.6, chain: 1, clock: 2 } as const;
// Связь держится жёстко, пока звук не покажет явный сбой: отклонение больше 25 мс (меньше кадра) и больше четырёх
// погрешностей — с поправкой на фактический разбор замеров, чтобы запись не рвалась от шума гулкого зала. Порог
// был 60 мс, пока точек по волне было мало; с точками вдоль всего клипа он прятал настоящие сбои тайм-кода после
// выключения камеры: на съёмке тестера — 37 мс у CAM 01, клип вставал то по звуку, то по тайм-коду.
const HOLD = LINK.rigid;
const TWIN_SIGMA = 0.00002; // дорожки одного дубля — сэмпл в сэмпл (1 сэмпл при 48 кГц)
const BREAK = 0.025;
const SPLIT_SIZES = [2 ** 31, 2 ** 32]; // рекордеры режут длинную запись на файлы по 2 и 4 ГБ
// Файл, на котором рекордер разрезал длинную запись по размеру: следующий файл продолжает её без паузы.
export const cutBySize = (c: ClipMeta) => !c.hasVideo && SPLIT_SIZES.some((s) => c.sizeBytes <= s && c.sizeBytes >= s * 0.995);

type LinkKind = keyof typeof LINK;
type Log = (line: string) => void;

interface Item {
  id: string;
  clip: ClipMeta;
  device: string;
  start0: number; // начало клипа после сборки
  length: number;
  free: boolean;
  feat: Features | null;
  coarse: Features | null;
  channel: number;
  // Второй канал записи, если он местами несёт другой звук: пара пробует его, если по основному окна не сошлись.
  alt: { feat: Features; coarse: Features; channel: number } | null;
  segment: number | undefined;
  lane: number;
}

interface Row {
  windowSec?: number;
  terms: { key: string; c: number }[];
  rhs: number;
  sigma: number;
  kind: 'meas' | 'fine' | 'link' | 'prior';
  pair?: [Item, Item];
  at?: [number, number]; // моменты внутри клипов пары, где звук совпал
  score?: number;
  link?: { kind: LinkKind; a: Item; b: Item };
  out?: boolean;
}

export interface RefineInput {
  onFineProgress?: (done: number, total: number) => void;
  roughPairs?: [string, string][];
  spectral?: AudioFetch['spectral'];
  shouldAbort?: () => boolean;
  cameras: Camera[];
  coarse: SyncResult;
  corrections: Record<string, number>;
  feats: Map<string, AudioPiece | null>;
  samples: AudioFetch['samples'];
  fineCache?: {
    key: NonNullable<AudioFetch['sampleKey']>;
    peaks: Map<string, NonNullable<ReturnType<typeof gccPhat>>>;
  };
  isEnabled: (cameraId: string) => boolean;
  fixedClips: Set<string>; // клипы с жёсткой опорой: тайм-код, отмеченный точным, общий тайм-код
  softClips?: Map<string, number>; // клипы с опорой по экрану синхронизации: место держится с этой погрешностью, секунды
  exactClips: Set<string>; // клипы с тайм-кодом по часам устройства — время суток по ним точнее
  log: Log;
  tick?: () => void;
}

export interface RefinePoint {
  cameraId: string;
  clipId: string;
  refCameraId: string;
  refClipId: string;
  at: number; // время на итоговой таймлинии, секунды
  score: number;
  fine: boolean;
}

export interface RefineResult {
  clockLinks?: ClockLink[];
  corrections: Record<string, number>;
  drift: DriftEstimate[];
  issues: Issue[];
  measured: Set<string>; // клипы, для которых есть использованные звуковые измерения
  confirmed: Set<string>; // измерения согласны с итоговым местом клипа, а не только участвовали в расчёте
  points: RefinePoint[]; // согласные звуковые точки уточнения для отображения прицеливания
  accuracy: Record<string, number>; // погрешность места клипа, секунды (без расстояния до сцены)
  rough: Set<string>; // спорная опора или погрешность не меньше кадра таймлинии
  deviceAccuracy: Map<string, number>; // типичная погрешность клипов устройства
}

let issueSeq = 0;
function issue(partial: Omit<Issue, 'id'>): Issue {
  issueSeq += 1;
  return { id: `r${issueSeq}`, ...partial };
}

const hasAudio = (c: ClipMeta) => c.audioChannels > 0 && c.captureFps === null;
const yKey = (it: Item) => `y:${it.id}`;
const pKey = (device: string) => `p:${device}`;

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function pool<T>(items: T[], limit: number, fn: (x: T) => Promise<void>, progress?: RefineInput['onFineProgress']): Promise<void> {
  let next = 0;
  let done = 0;
  progress?.(0, items.length);
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      await fn(items[next++]);
      progress?.(++done, items.length);
    }
  }));
}

// Сравнение отпечатков в узком диапазоне сдвигов: t[i] при нулевом сдвиге соответствует r[i + off].
// Балл — как у широкого поиска (косинус между отпечатками на общей части), сдвиг — с долями кадра.
// echo — высота самого сильного отдельного пика в 20–120 мс от лучшего относительно лучшего: так выглядит эхо зала.
export function narrowCorr(t: Features, r: Features, off: number, maxLag: number, rate: number): { lag: number; score: number; ratio: number; echo: number } | null {
  const n = t.frames;
  const B = t.bands;
  const et = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let b = 0; b < B; b++) s += t.data[i * B + b] ** 2;
    et[i + 1] = et[i] + s;
  }
  const er = new Float64Array(r.frames + 1);
  for (let j = 0; j < r.frames; j++) {
    let s = 0;
    for (let b = 0; b < B; b++) s += r.data[j * B + b] ** 2;
    er[j + 1] = er[j] + s;
  }
  const scores = new Float64Array(2 * maxLag + 1).fill(-1);
  for (let k = -maxLag; k <= maxLag; k++) {
    const j0 = off + k;
    const i0 = Math.max(0, -j0);
    const i1 = Math.min(n, r.frames - j0);
    if (i1 - i0 < n * 0.6) continue;
    let dot = 0;
    for (let i = i0; i < i1; i++) {
      const ti = i * B;
      const rj = (i + j0) * B;
      for (let b = 0; b < B; b++) dot += t.data[ti + b] * r.data[rj + b];
    }
    const st = et[i1] - et[i0];
    const sr = er[i1 + j0] - er[i0 + j0];
    if (st > 0 && sr > 0) scores[k + maxLag] = dot / Math.sqrt(st * sr);
  }
  let bi = 0;
  for (let i = 1; i < scores.length; i++) if (scores[i] > scores[bi]) bi = i;
  const best = scores[bi];
  if (best <= 0) return null;
  const guard = Math.max(1, Math.round(NEIGHBOUR * rate));
  let rival = 1e-6;
  for (let i = 0; i < scores.length; i++) if (Math.abs(i - bi) > guard && scores[i] > rival) rival = scores[i];
  let frac = 0;
  if (bi > 0 && bi < scores.length - 1 && scores[bi - 1] > -1 && scores[bi + 1] > -1) {
    const d = scores[bi - 1] - 2 * best + scores[bi + 1];
    if (d < 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (scores[bi - 1] - scores[bi + 1])) / d));
  }
  const near = Math.max(2, Math.round(0.02 * rate));
  const far = Math.round(ECHO_SPAN * rate);
  let echo = 0;
  for (let i = Math.max(1, bi - far); i <= Math.min(scores.length - 2, bi + far); i++) {
    if (Math.abs(i - bi) < near) continue;
    if (scores[i] > echo && scores[i] >= scores[i - 1] && scores[i] >= scores[i + 1]) echo = scores[i];
  }
  return { lag: bi - maxLag + frac, score: best, ratio: best / rival, echo: echo / best };
}

// Разложение Холецкого симметричной положительно определённой матрицы (на месте, нижний треугольник).
function cholesky(A: Float64Array, n: number): boolean {
  for (let j = 0; j < n; j++) {
    let d = A[j * n + j];
    for (let k = 0; k < j; k++) d -= A[j * n + k] ** 2;
    if (!(d > 0)) return false;
    d = Math.sqrt(d);
    A[j * n + j] = d;
    for (let i = j + 1; i < n; i++) {
      let s = A[i * n + j];
      for (let k = 0; k < j; k++) s -= A[i * n + k] * A[j * n + k];
      A[i * n + j] = s / d;
    }
  }
  return true;
}

function cholSolve(L: Float64Array, n: number, b: Float64Array): Float64Array {
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = 0; k < i; k++) s -= L[i * n + k] * y[k];
    y[i] = s / L[i * n + i];
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i];
    for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k];
    x[i] = s / L[i * n + i];
  }
  return x;
}

// Взвешенный МНК по строкам с итерациями Хьюбера. Неизвестные — free, остальные ключи известны (val).
// Возвращает решение и дисперсию линейной комбинации неизвестных (из обратной матрицы): у разности двух клипов
// она мала, даже когда вся съёмка как целое привязана к месту лишь слабо.
type Variance = (terms: { key: string; c: number }[]) => number;
function solve(free: Set<string>, rows: Row[], val: Map<string, number>): { x: Map<string, number>; variance: Variance } {
  const keys = [...free];
  const idx = new Map(keys.map((k, i) => [k, i]));
  const n = keys.length;
  const x = new Map<string, number>(keys.map((k) => [k, val.get(k) ?? 0]));
  const active = rows.filter((r) => r.terms.some((t) => idx.has(t.key)));
  const rhsOf = (r: Row) => r.rhs - r.terms.reduce((s, t) => s + (idx.has(t.key) ? 0 : t.c * (val.get(t.key) ?? 0)), 0);
  const residual = (r: Row) => r.terms.reduce((s, t) => s + (idx.has(t.key) ? t.c * x.get(t.key)! : 0), 0) - rhsOf(r);
  let L = new Float64Array(0);
  const run = (robustPass: boolean) => {
    for (let it = 0; it < 8; it++) {
      const A = new Float64Array(n * n);
      const b = new Float64Array(n);
      for (const r of active) {
        if (r.out) continue;
        let w = 1 / (r.sigma * r.sigma);
        if ((it > 0 || robustPass) && (r.kind === 'meas' || r.kind === 'fine')) {
          const z = Math.abs(residual(r)) / r.sigma;
          if (z > HUBER) w *= HUBER / z;
        }
        const rhs = rhsOf(r);
        for (const ti of r.terms) {
          const i = idx.get(ti.key);
          if (i === undefined) continue;
          b[i] += w * ti.c * rhs;
          for (const tj of r.terms) {
            const j = idx.get(tj.key);
            if (j !== undefined) A[i * n + j] += w * ti.c * tj.c;
          }
        }
      }
      if (!cholesky(A, n)) break;
      L = A;
      const sol = cholSolve(A, n, b);
      let moved = 0;
      keys.forEach((k, i) => {
        moved = Math.max(moved, Math.abs(sol[i] - x.get(k)!));
        x.set(k, sol[i]);
      });
      if (moved < 1e-7) break;
    }
  };
  if (n === 0) return { x, variance: () => 0 };
  run(false);
  // Явные выбросы — совсем мимо общего решения — убираем и решаем ещё раз.
  let dropped = 0;
  for (const r of active) {
    if (r.out || (r.kind !== 'meas' && r.kind !== 'fine')) continue;
    if (Math.abs(residual(r)) / r.sigma > OUTLIER) {
      r.out = true;
      dropped++;
    }
  }
  if (dropped) run(true);
  return {
    x,
    variance: (terms) => {
      if (L.length !== n * n) return 0;
      const v = new Float64Array(n);
      for (const tm of terms) {
        const i = idx.get(tm.key);
        if (i !== undefined) v[i] += tm.c;
      }
      const z = cholSolve(L, n, v);
      return v.reduce((s, vi, i) => s + vi * z[i], 0);
    },
  };
}

export async function refineClips(input: RefineInput): Promise<RefineResult> {
  const { cameras, coarse, corrections, log } = input;
  const clipById = new Map<string, ClipMeta>();
  for (const cam of cameras) for (const c of cam.clips) clipById.set(c.id, c);

  // Клипы с их местами после сборки.
  const items: Item[] = [];
  for (const p of coarse.placements) {
    const clip = clipById.get(p.clipId);
    if (!clip) continue;
    const device = p.timeCameraId ?? p.cameraId;
    const a = input.feats.get(clip.id);
    const feat = a && a.peakDb >= SILENCE_DB && hasAudio(clip) ? a.feat : null;
    items.push({
      id: clip.id,
      clip,
      device,
      start0: p.start + (corrections[clip.id] ?? 0),
      length: clip.durationSec,
      free: input.isEnabled(device) && !input.fixedClips.has(clip.id),
      feat,
      coarse: feat ? poolFeatures(feat, PASSES[0].pool) : null,
      channel: a?.channel ?? 0,
      alt: feat && a?.alt ? { feat: a.alt.feat, coarse: poolFeatures(a.alt.feat, PASSES[0].pool), channel: a.alt.channel } : null,
      segment: p.segment,
      lane: p.lane,
    });
  }
  // Порядок — по времени, а не по порядку дорожек: от него зависит, какая сторона пары меряется по волне и в каком
  // месте. Иначе ответ зависел бы от того, в каком порядке добавили дорожки (на съёмке тестера — до 37 мс).
  items.sort((a, b) => a.start0 - b.start0 || a.length - b.length || (a.clip.path < b.clip.path ? -1 : a.clip.path > b.clip.path ? 1 : 0));
  const devices = new Map<string, Item[]>();
  for (const it of items) devices.set(it.device, [...(devices.get(it.device) ?? []), it]);
  const nameOf = (id: string) => cameras.find((c) => c.id === id)?.name ?? id;

  // Ход часов — неизвестное у звуковых устройств. Шкала времени — видео; если видео нет, — самое длинное звуковое.
  const rated = new Set<string>();
  for (const [id, list] of devices) {
    if (list.every((it) => !it.clip.hasVideo) && list.some((it) => it.feat && it.free)) rated.add(id);
  }
  const timebase = [...devices.entries()].filter(([id, list]) => !rated.has(id) && list.some((it) => it.feat));
  if (!timebase.length && rated.size) {
    const longest = [...rated].sort((a, b) => devices.get(b)!.reduce((s, it) => s + it.length, 0) - devices.get(a)!.reduce((s, it) => s + it.length, 0))[0];
    rated.delete(longest);
  }

  // Связи соседних клипов одного устройства.
  const splitFile = (a: Item, gap: number) => Math.abs(gap) <= 1.5 && cutBySize(a.clip);
  const links: Row[] = [];
  const continued = new Set<string>(); // продолжения разрезанной записи: их место задаёт конец предыдущего файла
  for (const [device, list] of devices) {
    const groups = new Map<string, Item[]>();
    for (const it of list) {
      // Дорожки у файлов с датами копирования случайны (по датам они лежат стопкой) — их связи ищутся по всему устройству.
      const k = it.segment !== undefined ? `s${it.segment}` : roughClock(it.clip.clock) ? 'file' : `l${it.lane}`;
      groups.set(k, [...(groups.get(k) ?? []), it]);
    }
    for (const g of groups.values()) {
      g.sort((x, y) => x.start0 - y.start0);
      for (let i = 1; i < g.length; i++) {
        const a = g[i - 1];
        const b = g[i];
        const gap = b.start0 - (a.start0 + a.length);
        if (gap < -0.5) continue; // накладываются — разные записи на одной дорожке
        let kind: LinkKind;
        if (a.segment !== undefined && a.segment === b.segment) {
          kind = Math.abs(gap) <= 0.05 || splitFile(a, gap) ? 'rigid' : a.clip.tc?.source === 'bwf' ? 'bwf' : 'tc';
        } else if (Math.abs(gap) <= 1.5) {
          kind = splitFile(a, gap) ? 'rigid' : 'chain';
        } else {
          // Даты файлов при копировании меняются — взаимному месту таких клипов без звука верить нельзя.
          if (roughClock(a.clip.clock) || roughClock(b.clip.clock)) continue;
          kind = 'clock';
        }
        const d0 = b.start0 - a.start0;
        const terms = [{ key: yKey(b), c: 1 }, { key: yKey(a), c: -1 }];
        if (rated.has(device)) terms.push({ key: pKey(device), c: -d0 * 1e-6 });
        // Файл, разрезанный рекордером по 2 или 4 ГБ, продолжается ровно с конца предыдущего: зазор по времени
        // в BWF (целые секунды) ложный — на съёмке тестера из-за него вторая часть записи опаздывала на 0,9 с.
        const rhs = splitFile(a, gap) ? -gap : 0;
        if (rhs) continued.add(b.id);
        links.push({ terms, rhs, sigma: LINK[kind], kind: 'link', link: { kind, a, b } });
      }
    }
    // Дорожки одного дубля многоканального рекордера (…_Tr1, …_Tr2) рекордер пишет синхронно до сэмпла: начало
    // у них одно. По звуку каждая встала бы сама по себе — с разницей в миллисекунды от разных микрофонов.
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (!isTrackTwin(a.clip, b.clip)) continue;
        const d0 = b.start0 - a.start0;
        const terms = [{ key: yKey(b), c: 1 }, { key: yKey(a), c: -1 }];
        if (rated.has(device)) terms.push({ key: pKey(device), c: -d0 * 1e-6 });
        links.push({ terms, rhs: -d0, sigma: TWIN_SIGMA, kind: 'link', link: { kind: 'rigid', a, b } });
      }
    }
  }
  const priors: Row[] = [
    // У продолжения разрезанной записи своё время в BWF округлено до секунды — точным оно быть не может: с точной
    // опорой связь «с конца предыдущего» тянула бы на доли секунды всю съёмку.
    ...items.filter((it) => it.free).map((it): Row => ({ terms: [{ key: yKey(it), c: 1 }], rhs: 0, sigma: input.softClips?.get(it.id) ?? PRIOR_START[input.exactClips.has(it.id) && !continued.has(it.id) ? 'exact' : it.clip.hasVideo ? 'video' : 'audio'], kind: 'prior' })),
    ...[...rated].map((d): Row => ({ terms: [{ key: pKey(d), c: 1 }], rhs: 0, sigma: PRIOR_PPM, kind: 'prior' })),
  ];

  const val = new Map<string, number>();
  const startOf = (it: Item) => it.start0 + (val.get(yKey(it)) ?? 0);
  const rateOf = (it: Item) => 1 + (val.get(pKey(it.device)) ?? 0) * 1e-6;
  const freeKeys = new Set([...items.filter((it) => it.free).map(yKey), ...[...rated].map(pKey)]);
  let lastVariance: Variance | null = null;
  const varianceOf = (terms: { key: string; c: number }[]) => lastVariance?.(terms) ?? 0;
  const linkDev = (l: Row) => l.terms.reduce((s, t) => s + t.c * (val.get(t.key) ?? 0), 0) - l.rhs;
  const holdable = (l: Row) => l.link!.kind === 'tc' || l.link!.kind === 'bwf' || l.link!.kind === 'chain';
  const solveStages = (rows: Row[]) => {
    const r = solve(freeKeys, [...rows, ...links, ...priors], val);
    for (const [k, v] of r.x) val.set(k, v);
    lastVariance = r.variance;
  };
  // Сначала связи свободны — видно, где клипы по звуку отходят от тайм-кода и «встык»; где отход мал, связь
  // становится жёсткой, и всё решается ещё раз.
  let valFree = new Map<string, number>(); // решение со свободными связями — вокруг него ищет точная сверка
  const inferredBreaks = new Set<Row>();
  // Малый разброс между устройствами не исключает общего смещения. Считаем
  // каждое устройство один раз, даже если у рекордера есть резервный файл.
  type WindowVote = { at: number; delta: number; ref: Item; fine: boolean };
  const ambiguous = new Map<Item, number>();
  const conflicts = (rows: Row[], checkPairs = false) => {
    const held = new Set<Item>();
    if (checkPairs) {
      ambiguous.clear();
      for (const l of links) {
        if (l.sigma !== HOLD || l.link!.kind !== 'tc') continue;
        held.add(l.link!.a);
        held.add(l.link!.b);
      }
    }
    const votes = new Map<Item, Map<string, WindowVote[]>>();
    for (const r of rows) {
      if (!r.pair || !r.at) continue;
      const residual = linkDev(r);
      for (const i of [0, 1]) {
        const it = r.pair[i];
        const ref = r.pair[1 - i];
        if (!it.free || !it.clip.hasVideo || !it.clip.tc || it.device === ref.device) continue;
        const byDevice = votes.get(it) ?? new Map<string, WindowVote[]>();
        const windows = byDevice.get(ref.device) ?? [];
        windows.push({ ref, fine: r.kind === 'fine', at: r.at[i], delta: i === 0 ? residual : -residual });
        byDevice.set(ref.device, windows);
        votes.set(it, byDevice);
      }
    }
    const result = new Map<Item, number>();
    for (const [it, partners] of votes) {
      // Если после паузы две камеры слышат только друг друга, проверяем
      // взаимное положение. Общий сдвиг такой пары остаётся неопределённым.
      if (partners.size === 1 && held.has(it)) {
        const [windows] = partners.values();
        const other = windows[0].ref;
        const back = votes.get(other);
        if (!held.has(other) || back?.size !== 1 || !back.get(it.device)?.every((w) => w.ref === it)) continue;
        if (windows.some((w) => w.ref !== other)) continue;
        const points = windows.filter((w) => w.fine).sort((a, b) => a.at - b.at);
        if (points.length < 3) continue;
        const delta = median(points.map((w) => w.delta));
        if (Math.abs(delta) <= BREAK || Math.abs(delta) > 0.1) continue;
        let end = -Infinity;
        let count = 0;
        for (const w of points) {
          if (w.at < end || Math.abs(w.delta - delta) > OUTLIER * SIGMA_FINE) continue;
          count++;
          end = w.at + FINE_LEN;
        }
        if (count >= 3) {
          ambiguous.set(it, Math.abs(delta));
          ambiguous.set(other, Math.abs(delta));
        }
      }
      if (partners.size < 2) continue;
      const shifts: number[] = [];
      for (const windows of partners.values()) {
        if (!windows.some((w) => Math.abs(w.at - windows[0].at) >= 1)) continue;
        shifts.push(median(windows.map((w) => w.delta)));
      }
      if (shifts.length < 2) continue;
      const delta = median(shifts);
      const agree = shifts.filter((v) => Math.abs(v - delta) <= KEEP_AGREE / 2 && Math.abs(v) > BREAK);
      if (agree.length >= 2 && agree.length * 3 >= shifts.length * 2) result.set(it, delta);
    }
    return result;
  };
  let unresolved = new Map<Item, number>();
  const solveAll = (rows: Row[]) => {
    for (const l of links) if (holdable(l)) l.sigma = LINK[l.link!.kind];
    solveStages(rows);
    valFree = new Map(val);
    // Погрешность — в масштабе фактического разброса замеров: в гулком зале точки расходятся сильнее номинальной.
    const live = rows.filter((r) => !r.out);
    const chi = live.reduce((s, r) => s + ((r.terms.reduce((a, t) => a + t.c * (val.get(t.key) ?? 0), 0) - r.rhs) / r.sigma) ** 2, 0);
    const unknowns = items.filter((it) => it.free).length + rated.size;
    const scale = Math.sqrt(Math.max(1, chi / Math.max(1, live.length - unknowns)));
    // Один промежуточный клип без замера делит скачок на две малые
    // поправки. Через несколько непроверенных стыков границу не угадываем.
    inferredBreaks.clear();
    const refs = new Map<Item, Set<string>>();
    const strong = new Set<Item>();
    for (const r of live) {
      const [x, y] = r.pair!;
      for (const [it, ref] of [[x, y], [y, x]]) {
        const devices = refs.get(it) ?? new Set<string>();
        devices.add(ref.device);
        refs.set(it, devices);
        if (devices.size >= 2 || (r.score ?? 0) >= (r.kind === 'fine' ? 2 * FINE_CONFIDENCE : 0.25)) strong.add(it);
      }
    }
    const pause = (r: Row) => r.link!.b.start0 - r.link!.a.start0 - r.link!.a.length;
    for (let i = 1; i < links.length; i++) {
      const left = links[i - 1];
      const right = links[i];
      const { a, b: middle, kind } = left.link!;
      const { b } = right.link!;
      if (kind !== 'tc' || right.link!.kind !== 'tc' || middle !== right.link!.a || refs.has(middle)) continue;
      if (!a.clip.hasVideo || !b.clip.hasVideo || !strong.has(a) || !strong.has(b)) continue;
      const dev = Math.abs(linkDev(left) + linkDev(right));
      if (dev <= BREAK || dev > 0.1) continue;
      const sd = scale * Math.sqrt(Math.max(0, varianceOf([...left.terms, ...right.terms])));
      if (dev > 4 * sd) inferredBreaks.add(pause(left) > pause(right) ? left : right);
    }
    let held = 0;
    for (const l of links) {
      if (!holdable(l) || inferredBreaks.has(l)) continue;
      const sd = scale * Math.sqrt(Math.max(0, varianceOf(l.terms)));
      if (Math.abs(linkDev(l)) < Math.max(BREAK, 4 * sd)) {
        l.sigma = HOLD;
        held++;
      }
    }
    if (held) solveStages(rows);
    // Проверяем также замеры, отброшенные только после фиксации. Если несколько
    // устройств против, возвращаем мягкую связь и заново решаем по тем же данным.
    unresolved = conflicts(live, true);
    const disputed = (it: Item) => unresolved.has(it) || ambiguous.has(it);
    let retry = false;
    for (const l of links) {
      const { kind, a, b } = l.link!;
      if (kind !== 'tc' || l.sigma !== HOLD || (!disputed(a) && !disputed(b))) continue;
      l.sigma = LINK.tc;
      retry = true;
    }
    if (retry) {
      for (const r of live) r.out = false;
      for (const [k, v] of valFree) val.set(k, v);
      solveStages(rows);
      unresolved = conflicts(live);
    }
  };

  // Измерения: окна звука между парами клипов, звучащих одновременно.
  const measureRow = (c: Item, d: Item, uc: number, ud: number, sigma: number, kind: 'meas' | 'fine', score: number): Row => {
    const terms = [{ key: yKey(d), c: 1 }, { key: yKey(c), c: -1 }];
    if (rated.has(d.device)) terms.push({ key: pKey(d.device), c: ud * 1e-6 });
    if (rated.has(c.device)) terms.push({ key: pKey(c.device), c: -uc * 1e-6 });
    return { terms, rhs: uc - ud - (d.start0 - c.start0), sigma, kind, pair: [c, d], at: [uc, ud], score };
  };
  const pairs: [Item, Item][] = [];
  const audible = items.filter((it) => it.feat);
  for (let i = 0; i < audible.length; i++) {
    for (let j = i + 1; j < audible.length; j++) {
      const c = audible[i];
      const d = audible[j];
      if (c.device === d.device || (!c.free && !d.free)) continue;
      pairs.push([c, d]);
    }
  }
  const pairKey = (a: Item, b: Item) => (a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`);
  const pairChannel = new Map<string, Map<string, number>>(); // пары, сошедшиеся по запасному каналу: канал каждого клипа
  const measure = (pass: (typeof PASSES)[number]): Row[] => {
    const out: Row[] = [];
    const R = FEAT_RATE / pass.pool;
    const M = Math.round(pass.search * R);
    let tried = 0;
    // Окна одной пары по заданным отпечаткам: согласные замеры или пусто.
    const measureOne = (c: Item, d: Item, fc: Features, fd: Features): Row[] => {
      const sc = startOf(c);
      const sd = startOf(d);
      const rc = rateOf(c);
      const rd = rateOf(d);
      const t0 = Math.max(sc, sd);
      const t1 = Math.min(sc + c.length * rc, sd + d.length * rd);
      const W = Math.min(pass.win, t1 - t0);
      const n = Math.max(1, Math.min(pass.maxWindows, Math.floor((t1 - t0 - W) / STEP) + 1));
      const step = n > 1 ? (t1 - t0 - W) / (n - 1) : 0;
      const got: { row: Row; T: number; dev: number }[] = [];
      for (let k = 0; k < n; k++) {
        const T = t0 + k * step;
        const i0 = Math.round(((T - sc) / rc) * R);
        const q = ((sc + (i0 / R) * rc - sd) / rd) * R; // где в d при нынешних местах звучит кадр i0 клипа c
        const j0 = Math.round(q) - M;
        const target = sliceFeatures(fc, i0, Math.round(W * R));
        const ref = sliceFeatures(fd, j0, Math.round(W * R) + 2 * M);
        if (!hasAttacks(target) || !hasAttacks(ref)) continue;
        const m = narrowCorr(target, ref, M, M, R);
        // Пик у края окна поиска — не замер: настоящий может быть за краем, а этот — его склон.
        if (!m || m.score < pass.score || m.ratio < pass.ratio || Math.abs(m.lag) > M - 1.5) continue;
        const ud = (j0 + M + m.lag) / R;
        got.push({ row: { windowSec: W, ...measureRow(c, d, i0 / R, ud, m.echo >= ECHO_COARSE ? 4 * pass.sigma : pass.sigma, 'meas', m.score) }, T, dev: ud - q / R });
      }
      if (!got.length) return [];
      // Согласие окон пары: ложный пик далёк от остальных. Ход часов даёт наклон — сравниваем с прямой.
      let line = (_T: number) => median(got.map((g) => g.dev));
      if (got.length >= 3) {
        const slopes: number[] = [];
        for (let a = 0; a < got.length; a++) for (let b = a + 1; b < got.length; b++) if (got[b].T - got[a].T > 1) slopes.push((got[b].dev - got[a].dev) / (got[b].T - got[a].T));
        const s = slopes.length ? Math.max(-MAX_PPM * 1e-6, Math.min(MAX_PPM * 1e-6, median(slopes))) : 0;
        const b0 = median(got.map((g) => g.dev - s * g.T));
        line = (T: number) => b0 + s * T;
      }
      const kept = got.filter((g) => Math.abs(g.dev - line(g.T)) <= pass.consistency);
      const short = n <= 2 && kept.length === n && kept.some((g) => g.row.score! >= 0.25);
      return kept.length >= 2 || short ? kept.map((g) => g.row) : [];
    };
    const view = (it: Item, alt: boolean) => (alt && it.alt ? (pass.pool > 1 ? it.alt.coarse : it.alt.feat) : pass.pool > 1 ? it.coarse! : it.feat!);
    for (const [c, d] of pairs) {
      const t0 = Math.max(startOf(c), startOf(d));
      const t1 = Math.min(startOf(c) + c.length * rateOf(c), startOf(d) + d.length * rateOf(d));
      if (t1 - t0 < MIN_OVERLAP) continue;
      tried++;
      let got = measureOne(c, d, view(c, false), view(d, false));
      // Канал пары меняется, только если проход что-то нашёл: несошедшийся проход оставляет замер прошлого — и его канал.
      if (got.length) pairChannel.delete(pairKey(c, d));
      // По основным каналам окна не сошлись — по запасному второму каналу (см. Item.alt); канал пары запоминается
      // для точной сверки по волне. Попыток несколько, поэтому нужно не меньше трёх согласных окон.
      if (!got.length && (c.alt || d.alt)) {
        for (const [x, y] of ([[true, false], [false, true], [true, true]] as const).filter(([x, y]) => (!x || c.alt) && (!y || d.alt))) {
          const alt = measureOne(c, d, view(c, x), view(d, y));
          if (alt.length >= 3) {
            got = alt;
            pairChannel.set(pairKey(c, d), new Map([[c.id, x ? c.alt!.channel : c.channel], [d.id, y ? d.alt!.channel : d.channel]]));
            log(`уточнение по запасному каналу: ${c.clip.name}${x ? ' (второй канал)' : ''} — ${d.clip.name}${y ? ' (второй канал)' : ''}, окон ${alt.length}, проход ±${pass.search} с`);
            break;
          }
        }
      }
      out.push(...got);
    }
    log(`уточнение, проход ±${pass.search} с: пар ${tried}, окон ${out.length}`);
    return out;
  };

  let rows: Row[] = [];
  // Узкий проход не находит того, что слабо звучит: замер первого прохода для такой пары остаётся. Иначе клип, у которого
  // есть только грубый замер, возвращается к соседу: пауза 0,64 с в Rec Run сначала находилась, а потом забывалась.
  const pairOf = (r: Row) => (r.pair![0].id < r.pair![1].id ? `${r.pair![0].id}|${r.pair![1].id}` : `${r.pair![1].id}|${r.pair![0].id}`);
  for (const pass of PASSES) {
    const found = measure(pass);
    const covered = new Set(found.map(pairOf));
    // Остаётся только согласный замер: хотя бы два окна пары в пределах 30 мс. При поиске в ±3 с случайно так не сходится,
    // а одиночный ложный пик в слабом звуке унёс бы запись на секунды.
    const left = new Map<string, Row[]>();
    for (const r of rows) if (!covered.has(pairOf(r))) left.set(pairOf(r), [...(left.get(pairOf(r)) ?? []), r]);
    const kept = [...left.values()].flatMap((list) => {
      const m = median(list.map((r) => r.rhs));
      const near = list.filter((r) => Math.abs(r.rhs - m) <= KEEP_AGREE);
      const ok = near.length >= 2 && near.length * 2 >= list.length;
      log(`грубый замер ${ok ? 'остаётся' : 'отброшен'}: ${list[0].pair![0].clip.name} — ${list[0].pair![1].clip.name}, окон ${near.length} из ${list.length}, поправка ${m.toFixed(3)} с, балл ${Math.max(...list.map((r) => r.score!)).toFixed(2)}`);
      return ok ? near : [];
    });
    rows = [...found, ...kept];
    solveAll(rows);
  }

  // Точная сверка по волне: точки ровно вдоль каждого клипа, а не только там, где прошла грубая, — волна совпадает
  // и там, где отпечаток громкости слишком гладок. Партнёры — одна-две записи, общий звук с которыми подтвердила
  // грубая сверка. Место ищется вокруг решения со свободными связями: в общем решении связь тайм-кода может быть
  // удержана вопреки звуку, и сбой в 60–100 мс оказался бы за краем поиска.
  const freeStart = (it: Item) => it.start0 + (valFree.get(yKey(it)) ?? 0);
  const freeRate = (it: Item) => 1 + (valFree.get(pKey(it.device)) ?? 0) * 1e-6;
  const pairScore = new Map<string, number>(); // лучший балл грубой сверки пары
  for (const r of rows) if (!r.out && r.pair) pairScore.set(pairKey(r.pair[0], r.pair[1]), Math.max(pairScore.get(pairKey(r.pair[0], r.pair[1])) ?? 0, r.score!));
  const jobs: { c: Item; d: Item; u: number; score: number }[] = [];
  const fineClips = audible.filter((x) => x.free);
  const perClip = Math.max(FINE_PER_CLIP.min, Math.min(FINE_PER_CLIP.max, Math.floor(FINE_TOTAL / Math.max(1, fineClips.length))));
  const seen = new Set<string>();
  // Места вдоль клипа — в порядке «каждое следующее дальше всех от уже взятых»: середина, края, четверти…
  // Отбор равномерный: сначала у каждого клипа по первой точке, потом по второй — иначе на большой съёмке лимит
  // FINE_TOTAL съедали сильные пары, и клипы со слабыми не получали ни одной точки.
  const spread: number[] = [Math.floor(perClip / 2)];
  while (spread.length < perClip) {
    let best = -1;
    let far = -1;
    for (let s = 0; s < perClip; s++) {
      if (spread.includes(s)) continue;
      const d = Math.min(...spread.map((x) => Math.abs(x - s)));
      if (d > far) [best, far] = [s, d];
    }
    spread.push(best);
  }
  const rankOf = new Map<{ c: Item; d: Item; u: number; score: number }, number>();
  for (const it of fineClips) {
    for (const [order, s] of spread.entries()) {
      const u = ((s + 0.5) / perClip) * it.length;
      const T = freeStart(it) + u * freeRate(it);
      const partners = audible
        .filter((d) => pairScore.has(pairKey(it, d)) && T - FINE_LEN > freeStart(d) && T + FINE_LEN < freeStart(d) + d.length * freeRate(d))
        .sort((a, b) => pairScore.get(pairKey(it, b))! - pairScore.get(pairKey(it, a))!)
        .slice(0, 2);
      for (const [pi, d] of partners.entries()) {
        // Пара в том же месте с другой стороны уже есть — второй такой же замер ничего не добавит.
        const key = `${pairKey(it, d)}|${Math.round(T / STEP)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const job = { c: it, d, u, score: pairScore.get(pairKey(it, d))! };
        rankOf.set(job, pi * perClip + order);
        jobs.push(job);
      }
    }
  }
  jobs.sort((a, b) => rankOf.get(a)! - rankOf.get(b)! || b.score - a.score);
  const fine: Row[] = [];
  const echoOf = new Map<string, number[]>(); // точки по волне, отброшенные из-за эха: на сколько отстоит отражение
  const echoWith = new Map<string, Set<string>>(); // с какими устройствами у клипа было эхо
  const fineOk = new Map<string, number>();
  const off = Math.round(FINE_RANGE * FINE_SR);
  const echoOff = Math.round(ECHO_SPAN * FINE_SR);
  const failed = { edge: 0, weak: 0, echo: 0, bounds: 0 };
  // Выбор участка по готовым отпечаткам. Положение пары уже установлено в
  // другом окне. Здесь можно заменить слабый фрагмент, но нельзя искать
  // новую позицию клипа или добавить второе измерение того же звука.
  const span = new Map<string, { first: number; last: number }>();
  for (const r of rows) {
    if (r.out || !r.pair || !r.at) continue;
    const key = pairKey(...r.pair);
    const t = freeStart(r.pair[0]) + r.at[0] * freeRate(r.pair[0]);
    const s = span.get(key);
    span.set(key, { first: Math.min(s?.first ?? t, t), last: Math.max(s?.last ?? t, t) });
  }
  const scheduled = jobs.slice(0, FINE_TOTAL);
  const occupied = new Map<string, number>();
  const cell = (key: string, t: number) => key + '|' + Math.round(t / STEP);
  for (const { c, d, u } of scheduled) {
    const t = freeStart(c) + u * freeRate(c);
    occupied.set(cell(pairKey(c, d), t), t);
  }
  let switched = 0;
  let moved = 0;
  const select = (c: Item, d: Item, u: number) => {
    const key = pairKey(c, d);
    const chosen = pairChannel.get(key);
    const main = (it: Item) => it.alt && chosen?.get(it.id) === it.alt.channel ? it.alt : { feat: it.feat!, channel: it.channel };
    const x = main(c);
    const y = main(d);
    const t = freeStart(c) + u * freeRate(c);
    const at = (time: number) => (time - freeStart(d)) / freeRate(d);
    const initial = { u, ud: at(t), x, y };
    const support = span.get(key);
    if (!support || support.last - support.first < FINE_LEN) return initial;
    const options = (it: Item, selected: typeof x) => it.alt ? [selected, selected === it.alt ? { feat: it.feat!, channel: it.channel } : it.alt] : [selected];
    const pad = Math.round(FEAT_RATE * PASSES[1].search);
    const len = FINE_LEN * FEAT_RATE;
    for (const shift of [0, -FINE_LEN, FINE_LEN]) {
      const time = t + shift;
      const uc = u + shift / freeRate(c);
      const ud = at(time);
      if (uc < FINE_LEN / 2 || uc + FINE_LEN / 2 > c.length || ud < FINE_LEN / 2 + ECHO_SPAN || ud + FINE_LEN / 2 + ECHO_SPAN > d.length) continue;
      if (shift && (cell(key, time) !== cell(key, t) || [-STEP, STEP].some((dt) => Math.abs((occupied.get(cell(key, time + dt)) ?? Infinity) - time) < FINE_LEN + 0.01))) continue;
      let best = 0;
      let pick = initial;
      for (const a of options(c, x)) {
        const target = sliceFeatures(a.feat, Math.round(uc * FEAT_RATE) - len / 2, len);
        if (!hasAttacks(target)) continue;
        for (const b of options(d, y)) {
          const ref = sliceFeatures(b.feat, Math.round(ud * FEAT_RATE) - len / 2 - pad, len + 2 * pad);
          if (!hasAttacks(ref)) continue;
          const m = narrowCorr(target, ref, pad, pad, FEAT_RATE);
          if (!m || Math.abs(m.lag) > FINE_RANGE * FEAT_RATE) continue;
          if (!shift && a === x && b === y && m.score >= PASSES[1].score) return initial;
          if (m.score < 0.25 || m.ratio < PASSES[1].ratio || m.echo >= ECHO_COARSE || m.score <= best) continue;
          if (support.first + PASSES[0].win > time - FINE_LEN / 2 && support.last < time + FINE_LEN / 2) continue;
          best = m.score;
          pick = { u: uc, ud, x: a, y: b };
        }
      }
      if (best) {
        if (shift) moved++;
        if (pick.x !== x || pick.y !== y) switched++;
        occupied.set(cell(key, t), time);
        return pick;
      }
    }
    return initial;
  };
  await pool(scheduled, 4, async ({ c, d, u: original }) => {
    const { u, ud, x: cx, y: cy } = select(c, d, original);
    const from = u - FINE_LEN / 2;
    const dFrom = ud - FINE_LEN / 2 - ECHO_SPAN;
    if (from < 0 || dFrom < 0 || from + FINE_LEN > c.length || dFrom + FINE_LEN + 2 * ECHO_SPAN > d.length) {
      failed.bounds++;
      return;
    }
    if (input.shouldAbort?.()) return;
    const left = [c.clip, from, FINE_LEN, cx.channel] as const;
    const right = [d.clip, dFrom, FINE_LEN + 2 * ECHO_SPAN, cy.channel] as const;
    const cache = input.fineCache;
    let key: string | undefined;
    if (cache) {
      const [a, b] = await Promise.all([cache.key(...left), cache.key(...right)]);
      if (input.shouldAbort?.()) return;
      if (a && b) key = JSON.stringify([a, b]);
    }
    let g = key ? cache?.peaks.get(key) : undefined;
    if (!g) {
      const [x, y] = await Promise.all([input.samples(...left), input.samples(...right)]);
      if (!x || !y || x.length < FINE_SR * FINE_LEN * 0.9 || y.length < FINE_SR * FINE_LEN * 0.9) return;
      // Сдвиг ищется в ±20 мс от уточнённого места, соперник-отражение — в ±120 мс.
      g = gccPhat(x, y, FINE_SR, echoOff, off, echoOff) ?? undefined;
      if (g && key && cache && cache.peaks.size < FINE_TOTAL &&
          x.length === FINE_SR * left[2] && y.length === Math.round(FINE_SR * right[2])) cache.peaks.set(key, g);
    }
    if (process.env?.TSC_REFINE_DEBUG) log(`  по волне ${c.clip.name}@${u.toFixed(0)} — ${d.clip.name}@${ud.toFixed(0)}: ${g ? `сдвиг ${(g.lag / FINE_SR * 1000).toFixed(1)} мс, уверенность ${g.confidence.toFixed(1)}, соперник ${g.rival.toFixed(2)} через ${((g.rivalLag - g.lag) / FINE_SR * 1000).toFixed(0)} мс` : 'нет'}`);
    // x[0] — момент from клипа c, совпадает с y[off + lag] — моментом dFrom + (off + lag)/sr клипа d.
    if (!g || g.confidence < FINE_CONFIDENCE) {
      failed.weak++;
      return;
    }
    if (Math.abs(g.lag) >= off) {
      failed.edge++;
      return;
    }
    const near = Math.abs(g.lag - g.rivalLag) / FINE_SR <= NEAR_ECHO;
    if (g.rival >= ECHO_FINE && !near) {
      failed.echo++;
      for (const [it, other] of [[c, d], [d, c]]) {
        echoOf.set(it.id, [...(echoOf.get(it.id) ?? []), Math.abs(g.lag - g.rivalLag) / FINE_SR]);
        echoWith.set(it.id, new Set([...(echoWith.get(it.id) ?? []), other.device]));
      }
      return;
    }
    for (const it of [c, d]) fineOk.set(it.id, (fineOk.get(it.id) ?? 0) + 1);
    // x[0] — момент from клипа c, совпадает с y[echoOff + lag] — моментом dFrom + (echoOff + lag)/sr клипа d.
    fine.push(measureRow(c, d, from, dFrom + (echoOff + g.lag) / FINE_SR, SIGMA_FINE, 'fine', g.confidence));
  }, input.onFineProgress);
  if (switched || moved) log(`локальный выбор: смен канала ${switched}, замен окон ${moved}`);
  audible.forEach(() => input.tick?.());
  log(`уточнение по волне: точек ${fine.length} из ${Math.min(jobs.length, FINE_TOTAL)}; не прошли: пик у края ±${FINE_RANGE * 1000} мс — ${failed.edge}, слабый пик — ${failed.weak}, эхо — ${failed.echo}, у края записи — ${failed.bounds}`);
  // Обычные замеры имеют приоритет. Запасной поиск разрешён только
  // для свободной пары без других клипов на тех же часах и без связей.
  const rough = new Set<string>();
  if (input.roughPairs?.length && input.spectral) {
    const byId = new Map(audible.map(it => [it.id, it]));
    const engaged = new Set<Item>();
    for (const list of [rows, fine]) for (const r of list) {
      if (r.pair) for (const it of r.pair) engaged.add(it);
    }
    for (const l of links) if (l.link) {
      engaged.add(l.link.a);
      engaged.add(l.link.b);
    }
    const abort = input.shouldAbort ?? (() => false);
    for (const [a, b] of input.roughPairs) {
      if (abort()) break;
      const first = byId.get(a), second = byId.get(b);
      if (!first || !second || [first, second].some(it =>
        !it.free || input.softClips?.has(it.id) || input.exactClips.has(it.id) ||
        engaged.has(it) || devices.get(it.device)?.length !== 1)) continue;
      // Одинаковое направление при перестановке дорожек.
      const [c, d] = [first, second].sort((x, y) => y.length - x.length || y.start0 - x.start0 ||
        (x.clip.path < y.clip.path ? -1 : x.clip.path > y.clip.path ? 1 : 0));
      const hit = await recheckWave(c, d, input.spectral, abort);
      if (!hit || Math.abs(hit.mid) <= FINE_RANGE || abort()) continue;
      log(`Повторная сверка по волне ${c.clip.name} — ${d.clip.name}: ${hit.agree.length} из ${hit.count}, поправка ${(-1000 * hit.mid).toFixed(2)} мс`);
      // Измерения участвуют в общем решении. При большой поправке
      // оставляем просьбу проверить стык даже при малом разбросе пиков.
      if (Math.abs(hit.mid) > ECHO_SPAN) {
        rough.add(c.id);
        rough.add(d.id);
      }
      for (const p of hit.agree) {
        const uc = hit.start - c.start0 + p.at;
        const ud = hit.start - d.start0 + p.at + p.lag;
        fine.push({ windowSec: hit.windowSec, ...measureRow(c, d, uc, ud, .003, 'fine', p.score) });
      }
    }
  }
  rows = [...rows, ...fine];
  solveAll(rows);

  // Ход часов. Двигать клипы может только надёжно измеренный: точек достаточно, они охватывают запись,
  // сходятся на одной прямой и погрешность на краях записи — в пределах 4 мс. Иначе шум измерений в гулком
  // зале выдал бы себя за ход часов и выстроил бы файлы по наклонной. Такие устройства решаются с ходом ноль.
  const driftStats = () => [...rated].map((device) => {
    const list = devices.get(device)!;
    const ppm = val.get(pKey(device)) ?? 0;
    const sigmaPpm = Math.sqrt(Math.max(0, varianceOf([{ key: pKey(device), c: 1 }])));
    const mine = rows.filter((r) => !r.out && r.pair!.some((it) => it.device === device));
    const longest = Math.max(...list.filter((it) => it.feat).map((it) => it.length));
    // Охват — по всей записи устройства: ход у него один на все файлы (петличка пишет по 30 минут, и точки одного
    // файла охватывают лишь его часть, хотя ход виден по нескольким файлам точно).
    const ts = mine.flatMap((r) => r.pair!.map((q, i) => (q.device === device ? q.start0 + r.at![i] : null))).filter((t): t is number => t !== null);
    const span = ts.length ? Math.max(...ts) - Math.min(...ts) : 0;
    const res = mine.filter((r) => r.kind === 'fine').map((r) => r.terms.reduce((s, tm) => s + tm.c * (val.get(tm.key) ?? 0), 0) - r.rhs);
    const residualMs = res.length ? Math.sqrt(res.reduce((s, e) => s + e * e, 0) / res.length) * 1000 : Infinity;
    const edge = (Math.abs(ppm) * 1e-6 * longest) / 2;
    const reliable = mine.length >= 8 && span >= 0.4 * longest && residualMs <= 8 && (3 * sigmaPpm * 1e-6 * longest) / 2 <= Math.max(0.004, edge / 2);
    return { device, ppm, sigmaPpm, points: mine.length, longest, span, residualMs, edge, reliable };
  });
  const firstStats = driftStats();
  const shaky = firstStats.filter((d) => !d.reliable);
  // Ход ненадёжных — ноль, надёжные остаются как измерены: ход двух записей друг относительно друга часто виден
  // точнее, чем каждой относительно камер, и ноль у петлички переписал бы ход рекордера (на съёмке тестера — с −8
  // на +4 ppm, вторая половина концерта уходила на 40–80 мс).
  for (const d of firstStats) if (shaky.length) priors.push({ terms: [{ key: pKey(d.device), c: 1 }], rhs: d.reliable ? d.ppm : 0, sigma: 0.01, kind: 'prior' });
  if (shaky.length) solveAll(rows);
  const finalStats = driftStats();

  // Итог по клипам.
  const used = rows.filter((r) => !r.out);
  const measuredCount = new Map<string, number>();
  for (const r of used) for (const it of r.pair!) measuredCount.set(it.id, (measuredCount.get(it.id) ?? 0) + 1);
  const measured = new Set([...measuredCount.keys()]);

  // Погрешность места каждого клипа — из трёх частей. Случайная — из общего решения, с поправкой на то, как
  // на деле разбросаны измерения (точки с эхом в нём уже весят меньше). Расхождение партнёров — если клип
  // по-разному встаёт относительно разных записей: эхо, разное расстояние микрофонов до сцены. До проверки копии
  // учитываем расхождение к краям оригинала. Само расстояние до сцены по звуку не видно: звук идёт
  // около 3 мс на метр, и камера вдали встаёт по звуку раньше своей картинки — это сюда не входит.
  const residualOf = (r: Row) => r.terms.reduce((s, tm) => s + tm.c * (val.get(tm.key) ?? 0), 0) - r.rhs;
  // Само участие строки в решении ещё не подтверждает место: противоположные грубые замеры могут удержать
  // клип на прежней догадке. Подтверждают его только строки, которые согласны с итогом в пределах своей точности.
  const confirmed = new Set(measured);
  for (const it of unresolved.keys()) confirmed.delete(it.id);
  for (const it of ambiguous.keys()) confirmed.delete(it.id);
  for (const r of used) {
    if (Math.abs(residualOf(r)) <= Math.max(KEEP_AGREE, 4 * r.sigma)) continue;
    for (const it of r.pair!) confirmed.delete(it.id);
  }
  const points: RefinePoint[] = [];
  for (const r of used) {
    if (!r.pair || !r.at || Math.abs(residualOf(r)) > Math.max(KEEP_AGREE, 4 * r.sigma)) continue;
    const [c, d] = r.pair;
    const [uc, ud] = r.at;
    const fine = r.kind === 'fine';
    const score = r.score ?? 1;
    points.push({
      cameraId: c.device,
      clipId: c.clip.id,
      refCameraId: d.device,
      refClipId: d.clip.id,
      at: c.start0 + (val.get(yKey(c)) ?? 0) + uc * rateOf(c),
      score,
      fine,
    });
    points.push({
      cameraId: d.device,
      clipId: d.clip.id,
      refCameraId: c.device,
      refClipId: c.clip.id,
      at: d.start0 + (val.get(yKey(d)) ?? 0) + ud * rateOf(d),
      score,
      fine,
    });
  }
  const freeCount = items.filter((it) => it.free).length + rated.size;
  const chi = used.reduce((s, r) => s + (residualOf(r) / r.sigma) ** 2, 0);
  const scale = Math.sqrt(Math.max(1, chi / Math.max(1, used.length - freeCount)));
  const accuracy: Record<string, number> = {};
  const frame = frameDuration(defaultTimelineRate(cameras));
  const VAR_LIMIT = 600; // точная дисперсия — решение системы на клип; на больших съёмках — для первых 600
  let counted = 0;
  const group = items.filter((it) => it.free && measured.has(it.id));
  // С кем клип совпал по звуку: точность места — относительно этих записей, с ними его и монтируют встык.
  // Против среднего по всей съёмке она тонула в клипах, которые сами стоят нетвёрдо: на концерте тестера все
  // клипы получали ±128 мс при ошибке по волне 1–40 мс.
  const partnersOf = new Map<Item, Map<Item, number>>();
  for (const r of used) {
    const [a, b] = r.pair!;
    for (const [x, y] of [[a, b], [b, a]] as const) {
      const m = partnersOf.get(x) ?? new Map<Item, number>();
      m.set(y, (m.get(y) ?? 0) + 1);
      partnersOf.set(x, m);
    }
  }
  for (const it of items.filter((x) => x.free)) {
    let stat = NaN;
    if (counted++ < VAR_LIMIT) {
      const best = [...(partnersOf.get(it) ?? new Map<Item, number>()).entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([p]) => p);
      if (best.length) {
        // Относительно самого надёжного из трёх главных партнёров (у неподвижного партнёра своей погрешности нет).
        stat = scale * Math.sqrt(Math.max(0, Math.min(...best.map((p) => varianceOf([{ key: yKey(it), c: 1 }, ...(p.free ? [{ key: yKey(p), c: -1 }] : [])])))));
      } else {
        const terms = [{ key: yKey(it), c: 1 }, ...group.filter((g) => g !== it).map((g) => ({ key: yKey(g), c: -1 / Math.max(1, group.length - 1) }))];
        stat = scale * Math.sqrt(Math.max(0, varianceOf(terms)));
      }
    }
    // Куда клипу пришлось бы сдвинуться ради каждого партнёра-устройства.
    const byPartner = new Map<string, { s: number; n: number }>();
    for (const r of used) {
      if (!r.pair!.includes(it)) continue;
      const partner = r.pair![0] === it ? r.pair![1] : r.pair![0];
      const move = (r.pair![0] === it ? 1 : -1) * residualOf(r);
      const acc = byPartner.get(partner.device) ?? { s: 0, n: 0 };
      acc.s += move;
      acc.n += 1;
      byPartner.set(partner.device, acc);
    }
    let partner = 0;
    if (byPartner.size >= 2) {
      const means = [...byPartner.values()].map((a) => ({ m: a.s / a.n, n: a.n }));
      const total = means.reduce((s, x) => s + x.n, 0);
      const avg = means.reduce((s, x) => s + x.m * x.n, 0) / total;
      partner = Math.sqrt(means.reduce((s, x) => s + x.n * (x.m - avg) ** 2, 0) / total);
    }
    const edge = rated.has(it.device) ? Math.abs(rateOf(it) - 1) * it.length / 2 : 0;
    // Эхо: если точка по волне чаще упиралась в отражение, чем находила прямой звук, место может стоять где угодно
    // между ними — погрешность в половину задержки отражения. По одной паре не скажешь, у кого из двух эхо:
    // виноват клип, у которого эхо с двумя и больше устройствами, или партнёр всего один, или чистых точек
    // по волне нет ни одной, а у партнёров они с другими записями есть.
    const echoes = echoOf.get(it.id) ?? [];
    const partners = [...(echoWith.get(it.id) ?? [])];
    const cleanElsewhere = partners.every((dev) => items.some((x) => x.device === dev && (fineOk.get(x.id) ?? 0) > 0));
    const blamed = partners.length >= 2 || byPartner.size <= 1 || ((fineOk.get(it.id) ?? 0) === 0 && cleanElsewhere);
    const echo = echoes.length > (fineOk.get(it.id) ?? 0) && blamed ? median(echoes) / 2 : 0;
    if (echo) log(`эхо ${nameOf(it.device)} / ${it.clip.name}: точек по волне с отражением ${echoes.length}, чистых ${fineOk.get(it.id) ?? 0}, отражение через ${(median(echoes) * 1000).toFixed(0)} мс`);
    accuracy[it.id] = Math.sqrt((Number.isFinite(stat) ? stat : 0) ** 2 + partner ** 2 + edge ** 2 + echo ** 2);
    accuracy[it.id] = Math.max(accuracy[it.id], Math.abs(unresolved.get(it) ?? 0), ambiguous.get(it) ?? 0);
    if (accuracy[it.id] >= frame || ambiguous.has(it) || unresolved.has(it)) rough.add(it.id);
    if (ambiguous.has(it) || unresolved.has(it)) log(`расхождение с тайм-кодом ${it.clip.name}: ${Math.round(accuracy[it.id] * 1000)} мс${ambiguous.has(it) ? ' (нет независимой опоры пары)' : ''}`);
    else if (accuracy[it.id] >= frame) log(`точность ${nameOf(it.device)} / ${it.clip.name}: ±${(accuracy[it.id] * 1000).toFixed(0)} мс — случайная ${(stat * 1000).toFixed(0)} (разброс ×${scale.toFixed(1)}), партнёры ${(partner * 1000).toFixed(0)}, ход ${(edge * 1000).toFixed(0)}, эхо ${(echo * 1000).toFixed(0)}`);
  }
  const deviceAccuracy = new Map<string, number>();
  for (const [device, list] of devices) {
    const own = list.filter((it) => it.free && measured.has(it.id)).map((it) => accuracy[it.id]).filter(Number.isFinite);
    if (own.length) deviceAccuracy.set(device, median(own));
  }
  for (const [device, acc] of deviceAccuracy) log(`точность ${nameOf(device)}: ±${(acc * 1000).toFixed(1)} мс`);
  const out: Record<string, number> = { ...corrections };
  let movedMax = 0;
  for (const it of items) {
    if (!it.free) continue;
    // Без растяжения клип ставится по середине: ход часов поровну уходит к началу и к концу.
    const y = val.get(yKey(it)) ?? 0;
    const shift = y + (rateOf(it) - 1) * it.length / 2;
    out[it.id] = (corrections[it.id] ?? 0) + shift;
    movedMax = Math.max(movedMax, Math.abs(shift));
    if (Math.abs(shift) > 0.02) log(`уточнено ${nameOf(it.device)} / ${it.clip.name}: ${(shift * 1000).toFixed(1)} мс${measured.has(it.id) ? '' : ' (без своего звука — по соседям)'}`);
  }
  const resid = used.filter((r) => r.kind === 'fine').map((r) => r.terms.reduce((s, t) => s + t.c * (val.get(t.key) ?? 0), 0) - r.rhs);
  log(`уточнение: наибольшая поправка ${(movedMax * 1000).toFixed(0)} мс, расхождение точек по волне — ${resid.length ? `${(Math.sqrt(resid.reduce((s, e) => s + e * e, 0) / resid.length) * 1000).toFixed(1)} мс` : 'нет точек'}`);

  const issues: Issue[] = [];
  // Сбои структуры, найденные по звуку: тайм-код через паузу, секунды BWF, ложное «встык».
  const nudges = new Map<string, { kind: LinkKind; a: Item; b: Item; dev: number }[]>();
  for (const r of links) {
    const { kind, a, b } = r.link!;
    if (!holdable(r) || r.sigma === HOLD || (!inferredBreaks.has(r) && (!measured.has(a.id) || !measured.has(b.id)))) continue;
    const dev = linkDev(r);
    if (Math.abs(dev) <= BREAK) continue;
    const key = `${a.device}|${kind}`;
    nudges.set(key, [...(nudges.get(key) ?? []), { kind, a, b, dev }]);
  }
  for (const list of nudges.values()) {
    const { kind, a } = list[0];
    const most = Math.max(...list.map((x) => Math.abs(x.dev)));
    // Сбои меньше секунды — в миллисекундах: «0,0 с» вместо 37 мс ничего не говорит.
    const small = (s: number) => (s < 1 ? `${Math.round(s * 1000)} мс` : formatDurationHuman(s));
    const where = list.slice(0, 5).map((x) => `${x.b.clip.name} — ${small(Math.abs(x.dev))}`).join(', ') + (list.length > 5 ? '…' : '');
    const title = kind === 'tc'
      ? `«${nameOf(a.device)}»: тайм-код сбивался после пауз — до ${small(most)} (${pluralRu(list.length, 'место', 'места', 'мест')})`
      : kind === 'bwf'
        ? `«${nameOf(a.device)}»: время в файлах рекордера записано целыми секундами`
        : list.length === 1
          ? `«${nameOf(a.device)}»: ${list[0].a.clip.name} и ${list[0].b.clip.name} — не одна запись`
          : `«${nameOf(a.device)}»: ${pluralRu(list.length, 'стык', 'стыка', 'стыков')} «встык» оказались паузами`;
    const why = kind === 'tc'
      ? 'Так бывает, когда камеру выключали: при включении она пересчитывает тайм-код по часам, а они точны лишь до секунды.'
      : kind === 'bwf'
        ? 'Рекордер пишет время начала по своим часам с точностью до секунды, поэтому по нему записи встают с ошибкой до секунды.'
        : 'По часам камеры, точным до секунды, клипы выглядели одной записью, разрезанной на файлы, но между ними была пауза.';
    issues.push(issue({
      severity: 'info',
      cameraId: a.device,
      clipId: list[0].b.id,
      title,
      details: `${where}. ${why} ${kind === 'tc' ? 'Проверьте стыки. Если у промежуточных клипов нет общего звука, граница оценена по самой длинной паузе.' : 'Клипы поставлены по звуку — он совпал с другими записями.'}`,
      actions: [{ kind: 'show-clip', clipId: list[0].b.id }],
    }));
  }

  // Клипы без общего звука в устройстве, остальные клипы которого сверены.
  for (const [device, list] of devices) {
    if (!list.some((it) => it.free && measured.has(it.id))) continue;
    const lone = list.filter((it) => it.free && it.feat && !measured.has(it.id));
    if (!lone.length) continue;
    const names = lone.slice(0, 5).map((it) => it.clip.name).join(', ') + (lone.length > 5 ? '…' : '');
    // Стоит проверить, только если у этой же камеры звук уже нашёл сбой тайм-кода после паузы: тогда и клипы без
    // звука могли встать на десятые доли секунды мимо. Иначе тайм-код у камеры непрерывный — это для сведения.
    const slipped = lone.some((it) => it.clip.hasVideo) && nudges.has(`${device}|tc`);
    issues.push(issue({
      severity: slipped ? 'warning' : 'info',
      cameraId: device,
      clipId: lone[0].id,
      title: `«${nameOf(device)}»: ${lone.length === 1 ? 'у клипа нет' : `у ${pluralRu(lone.length, 'клипа', 'клипов', 'клипов')} нет`} общего звука с другими записями`,
      details: `${names}. ${lone.length === 1 ? 'Он стоит' : 'Они стоят'} по тайм-коду и часам соседних клипов этого устройства. ${slipped ? 'У этой камеры тайм-код уже сбивался после пауз — место может быть неточным, проверьте по хлопку.' : 'Если между ними камеру выключали, место может быть неточным — проверьте по хлопку.'}`,
      actions: [{ kind: 'show-clip', clipId: lone[0].id }, { kind: 'open-faq', anchor: 'manual-sync' }],
    }));
  }

  // Камеры и рекордеры, чья точность по звуку хуже кадра.
  for (const [device, acc] of deviceAccuracy) {
    if (acc < frame) continue;
    issues.push(issue({
      severity: 'warning',
      cameraId: device,
      title: `«${nameOf(device)}»: точность по звуку ±${acc < 1 ? `${Math.round(acc * 1000)} мс` : formatDurationHuman(acc)}`,
      details: 'Звук этой записи по-разному совпадает с разными записями или в нём сильное эхо — так бывает в гулком зале и у микрофонов далеко от сцены. Место найдено по лучшему совпадению, но проверьте стыковку по картинке.',
      actions: [{ kind: 'open-faq', anchor: 'manual-sync' }],
    }));
  }

  // Ход часов звуковых устройств.
  const drift: DriftEstimate[] = [];
  for (const first of firstStats) {
    const { device, points: count, longest, span, residualMs } = first;
    const fin = finalStats.find((d) => d.device === device)!;
    // Погрешность — из первого решения: во втором надёжный ход закреплён и своей погрешности уже не показывает.
    const { ppm, edge } = first.reliable ? fin : { ppm: 0, edge: 0 };
    const sigmaPpm = first.sigmaPpm;
    const apply = first.reliable && edge > DRIFT_EFFECT;
    const fitWindows: Record<string, [number, number][]> = Object.create(null);
    if (apply) {
      for (const r of rows) {
        if (!r.pair || !r.at) continue;
        for (const [i, it] of r.pair.entries()) {
          if (it.device !== device) continue;
          (fitWindows[it.id] ??= []).push([r.at[i], r.at[i] + (r.windowSec ?? FINE_LEN)]);
        }
      }
    }
    drift.push({ cameraId: device, ...(apply ? { fitWindows } : {}), ppm, sigmaPpm, points: count, longestSec: longest, edgeErrorSec: edge, apply });
    log(`ход часов ${nameOf(device)}: ${first.ppm.toFixed(1)} ± ${first.sigmaPpm.toFixed(1)} ppm, точек ${count}, между первой и последней точкой устройства ${span.toFixed(0)} с, самый длинный файл ${longest.toFixed(0)} с, расхождение по волне ${Number.isFinite(residualMs) ? residualMs.toFixed(1) + ' мс' : '—'}, к краям ±${(first.edge * 1000).toFixed(0)} мс — ${!first.reliable ? 'ненадёжно, решено с ходом ноль' : apply ? 'выравнивать' : 'в пределах кадра'}`);
    if (apply) {
      issues.push(issue({
        severity: 'info',
        cameraId: device,
        title: `«${nameOf(device)}»: часы ${ppm > 0 ? 'отстают' : 'спешат'} на ${Math.abs(ppm).toFixed(0)} ppm — обнаружено расхождение скорости`,
        details: `Ход часов измерен по звуку в ${pluralRu(count, 'точке', 'точках', 'точках')}, погрешность ±${Math.max(1, sigmaPpm).toFixed(0)} ppm. За ${formatDurationHuman(longest)} записи это ${formatDurationHuman(2 * edge)}. При включённой коррекции программа проверяет каждую запись по звуку. Оригинал сохраняется. Без коррекции середина записи остаётся на месте, по краям возможно расхождение до ±${formatDurationHuman(edge)}.`,
        actions: [],
      }));
    } else if (!first.reliable && first.edge > DRIFT_EFFECT) {
      issues.push(issue({
        severity: 'warning',
        cameraId: device,
        title: `«${nameOf(device)}»: ход часов не удалось измерить надёжно`,
        details: `По звуку похоже на расхождение до ±${formatDurationHuman(first.edge)} к краям записи, но точек сверки мало или они не сходятся на одной прямой — выравнивать звук по такой оценке нельзя. Записи стоят без поправки хода; проверьте начало и конец по хлопку.`,
        actions: [{ kind: 'open-faq', anchor: 'manual-sync' }],
      }));
    }
  }
  // Повторно используем точные совпадения до прореживания ромбов на экране.
  // Они могут запретить поправку, но не подтверждают её вместо независимых окон.
  const candidates = new Set(drift.filter(d => d.apply).map(d => d.cameraId));
  const mutual: ClockPoint[] = [];
  if (candidates.size) for (const r of used) {
    if (r.kind !== 'fine' || r.windowSec || !r.at || !r.pair || (r.score ?? 0) < CLOCK_CONFIDENCE) continue;
    const [a, b] = r.pair;
    // У видео темп неизменен. Его звук тоже защищаем, даже если проверка WAV
    // выбрала в качестве опоры другую камеру.
    if (a.device === b.device) continue;
    if (!candidates.has(a.device) && !candidates.has(b.device)) continue;
    mutual.push({ a: a.id, b: b.id, x: r.at[0] + FINE_LEN / 2, y: r.at[1] + FINE_LEN / 2 });
  }
  return { corrections: out, drift, clockLinks: clockLinks(mutual, FINE_LEN), issues, measured, confirmed, points, accuracy, rough, deviceAccuracy };
}
