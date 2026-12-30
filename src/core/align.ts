// Сверка по звуку: все дорожки со всеми.
//
// Единица сверки — «кусок»: клипы, которые стоят друг относительно друга точно и сдвигаются только вместе.
//   • отрезок непрерывного тайм-кода камеры (Free Run или точный тайм-код) — промежутки точны до кадра;
//   • запись, разбитая на файлы встык (петличка кусками по 30 минут, рекордер, главы GoPro);
//   • отдельный клип камеры без тайм-кода — у каждого такого клипа часы ошибаются по-своему.
//
// 1. Каждая пара кусков сравнивается по всей длине записи, без опоры на часы: часы могут врать на минуты
//    и годы. Берутся несколько лучших сдвигов-кандидатов.
// 2. Каждый кандидат проверяется по всей общей части — окна по 20 секунд. Настоящий сдвиг совпадает почти
//    во всех окнах; случайный (в музыке, которая повторяется) — только в части. Это главная защита.
// 3. Сдвиги всех пар сводятся вместе и должны сходиться по кругу: камера 1 → 2 → рекордер → 1.
//    Противоречия разрешаются в пользу более подтверждённых совпадений.
// 4. Где сборка стоит во времени, решают часы устройств, согласных о дате; контрольный кадр и тайм-код,
//    который оператор отметил точным или звук подтвердил общим, держат своё место жёстко.
// 5. Сдвиг каждой пары уточняется по самой волне на 48 кГц — до долей миллисекунды.
import type { Camera, ClipMeta, Issue, IssueAction, Placement, SyncResult } from './types.ts';
import { createXcorrCache, FEAT_RATE, FINE_SR, gccPhat, hasAttacks as active, poolFeatures, sliceFeatures as slice, xcorrFeatures } from './audioFeatures.ts';
import type { Features, XcorrCache } from './audioFeatures.ts';
import { conflicts, FULL_REVIEW_SECONDS, reviewClip, type Proposal, type ReviewClip } from './spectralReview.ts';
import { reviewLong, type LongSource } from './longReview.ts';
import { firstLinks, competingEdge } from './firstLink.ts';
import { BAND_MARGIN, bandEvidence, consistentVotes } from './bandRecovery.ts';
import { correlate, SILENCE_DB } from './audioSync.ts';
import type { AudioAnchor, AudioCameraResult, AudioFetch, AudioOptions, AudioPiece, AudioSyncResult, UnsureReason } from './audioSync.ts';
import { continuesByName, roughClock } from './clipMeta.ts';
import { isTrackTwin, runSync, withChannelPairs } from './sync.ts';
import { numericChannels } from './recorderChannels.ts';
import { formatDurationHuman, pluralRu } from './format.ts';
import { cutBySize, refineClips, type RefineInput } from './refine.ts';

const RATE = FEAT_RATE; // кадров отпечатка в секунду
const POOL = 4; // грубый поиск — 25 кадров в секунду
const MIN_OVERLAP = 12; // минимум общего звука для основного поиска
const CANDIDATES = 6; // сколько лучших сдвигов пары проверять
const PEAK_GUARD = 1.5; // кандидаты ближе 1,5 с друг к другу — один и тот же
const WIN = 20; // секунд звука в окне проверки
const STEP = 30; // шаг окон проверки
const MAX_WINDOWS = 40;
const SEARCH = 1; // окно проверки ищет совпадение в пределах ±1 с от кандидата
const AGREE = 0.25; // окно согласно с кандидатом, если нашло его в пределах ±0,25 с
const CLEAR_SCORE = 0.1;
const CLEAR_RATIO = 1.35;
const PROBABLE_MIN = 5; // столько окон хотя бы — если совпадение принимается по вероятности
const SECOND_MIN = 5; // второй проход: поле поиска вокруг места по часам устройства, не меньше
const SECOND_MAX = 30; // и не больше
const SECOND_WIN = 60; // секунд в окне: длинное окно копит слабый общий звук
const SECOND_AGREE = 0.03; // окна согласны, если их сдвиги уложились в ±30 мс
const SECOND_MIN_VOTES = 3;
const SECOND_CHANCE = 1e-3; // риск принять случайное совпадение за настоящее — на один кусок
// Мост группы через короткие перекрытия (см. bridge): часы камер точны до секунды — поле ±3 с; окна по 6 с, чтобы и
// перекрытие в 15 с дало окна; не больше 12 окон на пару кусков.
const BRIDGE_S = 3;
const BRIDGE_WIN = 6;
const BRIDGE_MAX = 12;
// Голосует окно хотя бы со слабым ясным пиком: в шуме лучший пик поля бывает и с баллом 0,005 — такие не считаются.
const BRIDGE_SCORE = 0.05;
const BRIDGE_RATIO = 1.15;
// Короткая общая часть со слабым звуком: окон по 20 с в ней слишком мало для решения по вероятности, а каждое
// по отдельности не ясное (камера далеко, ветер, другое помещение). Тогда — голосование коротких окон в узком
// поле вокруг кандидата, как во втором проходе: лучший пик каждого окна без порога ясности; настоящий сдвиг —
// когда много окон сошлись в ±30 мс. Случайно в такую ячейку окно попадает с вероятностью 0,03 с / 1 с.
const FIELD_WIN = 10;
const FIELD_STEP = 5;
const FIELD_S = 1;
const FIELD_CELL = 0.03;
const FIELD_MAX = 40;
const FIELD_BORDERLINE_RATIO = 1.25; // ниже 1.25 короткие окна несут шумные совпадения; реальные короткие пары заметно выше
const FIELD_BORDERLINE_RISK = 1e-4; // верхний предел риска для пограничных коротких связей (уточняются по часам камеры)
const PROBABLE_BORDERLINE_RISK = 1e-5; // верхний предел риска для пограничных связей по вероятности окон
const PAIR_RISK_BUDGET = 0.01; // не больше одного процента случайных слабых связей на всю съёмку

// Бонферрони по парам: каждая пара может принять не больше одной слабой связи — по вероятности, клипам или полю.
// Поправка на кандидатов и запасные каналы уже входит в p-value; сильные и короткие совпадения здесь не меняются.
export function pairRiskLimit(comparisons: number): number {
  return PAIR_RISK_BUDGET / Math.max(1, comparisons);
}
const RIVAL = 0.6; // второй кандидат с поддержкой больше 60% от лучшего — неоднозначно
const TOLERANCE = 0.12; // сдвиги пар сходятся по кругу с точностью ±3 кадра
const DRIFT_PER_SEC = 60e-6; // штатный ход часов рекордера: до 0,2 с за час
const CHAIN_GAP = 1.5; // файлы одного устройства встык: промежуток по часам не больше 1,5 с
// Записи рекордера с ошибкой часов, отличной больше чем на 2 с (даты файлов петличек ошибаются на ±0,75 с), — другая
// компания; без подтверждения звуком хотя бы двух устройств она встаёт по часам рекордера (см. предохранитель).
const CLOCK_COMPANY = 2;
const SUPPORT_DEVICES = 2;
const FINE_LEN = 8; // секунд волны: в гулком зале точной сверке нужно больше звука
const FINE_RANGE = 0.03;
const FINE_CONFIDENCE = 10;
// Погрешность экрана синхронизации: сам он оценивает её в четверть кадра, но телефон показывает код с задержкой
// экрана, и на съёмке тестера камеры по нему расходились на 30–50 мс, а прогоны — на 80 мс. Звук уточняет место
// в пределах этой погрешности; больше трёх кадров — предупреждаем.
const CONTROL_SIGMA = 0.04;
const CONTROL_LIMIT = 0.12;
const FINE_WINDOWS = 5;
const SHARED_TC = 0.1; // тайм-коды двух устройств общие, если звук совпал с ними до 0,1 с
const LOOSE_CLOCKS = 600; // часы, выставленные вручную, расходятся на минуты; на часы и сутки — уже сбиты
const ALONE_MARGIN = 30; // клип не с чем сверить, если ближе 30 с (и поля поиска) никто больше не писал

type Trust = 'anchor' | 'clock' | 'weak' | 'none';

// Журнал решений: какие сдвиги проверялись, сколько окон совпало, что выбрано и почему. Уходит в отчёт
// для разработчика; с переменной окружения TSC_ALIGN_DEBUG=1 ещё и печатается.
const DEBUG = typeof process !== 'undefined' && !!process.env?.TSC_ALIGN_DEBUG;
type Log = (line: string) => void;

interface Member {
  p: Placement;
  clip: ClipMeta;
  at: number; // начало клипа внутри куска, секунды
}

interface Piece {
  id: number;
  cameraId: string;
  members: Member[];
  prior: number; // начало куска по часам (после согласия дат)
  length: number;
  trust: Trust;
  // Тайм-код совпадает с часами устройства: место по часам точно до кадра, но сами часы могли быть
  // выставлены неточно — звук его поправляет.
  exact: boolean;
  fileClock: boolean; // время только из даты файла: при копировании она меняется
  // Опора — экран синхронизации (не тайм-код, отмеченный точным): общее время держит он, а взаимное место
  // камер с общим звуком уточняет звук — экран ошибается на 1–2 кадра, звук — на доли миллисекунды.
  control: boolean;
  clockOnly: boolean;
  recorder: boolean;
  feat: Features | null;
  coarse: Features | null;
  channel: Map<string, number>; // канал каждого клипа для точной сверки
  // Запасной отпечаток: у клипов, чей второй канал местами несёт другой звук, — второй канал, у остальных — тот же.
  // Пара пробует его, только если по основному не нашлась (см. measureWithAlt).
  alt: { feat: Features; coarse: Features; channel: Map<string, number> } | null;
  peakDb: number;
}

interface Check {
  at: number; // начало окна внутри куска a
  local: number; // сдвиг, который нашло окно
  score: number;
  ratio: number;
  agree: boolean;
}

interface Edge {
  a: number;
  b: number;
  d: number; // начало b минус начало a, секунды
  weight: number;
  support: number;
  tested: number;
  strong?: boolean; // основной сильный путь: согласные окна по всей общей части, не короткая/вероятностная связь
  checks: Check[];
  fine: boolean;
  fineConfidence: number;
  slope: number; // ход часов: на сколько секунд в секунду меняется сдвиг по ходу записи (у рекордера)
  mid: number; // момент куска a, к которому отнесён сдвиг d, — середина общей части
  span: number; // сколько секунд общей записи между крайними согласными окнами
  hard?: boolean; // связь по контрольным кадрам и точному тайм-коду, не по звуку
  sound?: number; // общий тайм-код: сдвиг, который показал звук (d — по тайм-коду)
  slips?: Map<string, number>; // сбои тайм-кода внутри куска, найденные по клипам: клип → на сколько перенести
  alt?: [boolean, boolean]; // связь найдена по запасному отпечатку куска a / b: точная сверка берёт его каналы
}

let issueSeq = 0;
function issue(partial: Omit<Issue, 'id'>): Issue {
  issueSeq += 1;
  return { id: `g${issueSeq}`, ...partial };
}

const hasAudio = (c: ClipMeta) => c.audioChannels > 0 && c.captureFps === null;

async function pool<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function weightedMedian(items: { v: number; w: number }[]): number {
  const s = [...items].sort((a, b) => a.v - b.v);
  const total = s.reduce((n, x) => n + x.w, 0);
  let acc = 0;
  for (let i = 0; i < s.length; i++) {
    acc += s[i].w;
    if (Math.abs(acc - total / 2) < 1e-9 && i + 1 < s.length) return (s[i].v + s[i + 1].v) / 2;
    if (acc > total / 2) return s[i].v;
  }
  return s[s.length - 1].v;
}

// Ошибка часов устройства в момент at по известным местам его кусков: между двумя — по прямой,
// с края — как у ближайшего.
function clockErrorAt(known: { at: number; c: number }[], at: number): number {
  const s = [...known].sort((a, b) => a.at - b.at);
  const before = [...s].reverse().find((k) => k.at <= at);
  const after = s.find((k) => k.at > at);
  if (before && after) return before.c + ((at - before.at) / (after.at - before.at)) * (after.c - before.c);
  return (before ?? after)!.c;
}

// Поправка куска по звуку (c) — насколько часы устройства ошиблись в начале записи. len — длина записи для
// одиночного клипа без тайм-кода (только по таким видно, что значат часы).
interface ClockError {
  at: number;
  c: number;
  len: number | null;
}

const soloLength = (p: Piece) => (p.clockOnly && !p.fileClock && p.members.length === 1 ? p.members[0].clip.recordedSec : null);

// Часы устройства отмечают конец записи, а не начало: так пишет стоковый Android (время — при остановке), и по имени
// файла это видно не всегда. Тогда у клипов разной длины, вставших по звуку, одинакова не поправка c, а c + длина.
// Решается только с большим запасом, чтобы ответ не скакал у порога: ≥ 3 клипа, длины расходятся хотя бы на 10 с,
// разброс «конца» ≤ 1 с и в 5 раз меньше разброса «начала». Ответ — общая ошибка часов (c + длина), иначе null.
function endOfRecording(errors: ClockError[]): number | null {
  const solo = errors.filter((e) => e.len !== null) as (ClockError & { len: number })[];
  if (solo.length < 3) return null;
  const lens = solo.map((e) => e.len);
  if (Math.max(...lens) - Math.min(...lens) < 10) return null;
  const spread = (v: number[]) => {
    const m = median(v);
    return Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / v.length);
  };
  const ends = solo.map((e) => e.c + e.len);
  const asEnd = spread(ends);
  return asEnd <= 1 && spread(solo.map((e) => e.c)) >= 5 * Math.max(asEnd, 0.3) ? median(ends) : null;
}

// Поправка куска по ошибке часов его устройства: по соседям во времени, а если часы отмечают конец записи —
// общая ошибка минус длина самого клипа.
function expectedCorrection(errors: ClockError[], p: Piece): number {
  const end = endOfRecording(errors);
  const len = soloLength(p);
  return end !== null && len !== null ? end - len : clockErrorAt(errors, p.prior);
}

// Лучшие сдвиги по таблице сравнения: локальные пики, не ближе guard друг к другу. На краю, где записи
// перекрываются на считанные секунды, случайная похожесть всегда высокая — поэтому похожесть взвешивается
// длиной общей части: полный вес — от двух минут общего звука (или всей длины короткой записи).
function peaks(table: { lo: number; scores: Float64Array }, n: number, m: number, k: number, guard: number): number[] {
  const full = Math.min(n, m, (120 * RATE) / POOL);
  const weighted = table.scores.map((s, i) => {
    const lag = i + table.lo;
    const overlap = Math.min(n, m - lag) - Math.max(0, -lag);
    return s * Math.min(1, overlap / full);
  });
  const order = Array.from(weighted.keys()).sort((x, y) => weighted[y] - weighted[x]);
  const out: number[] = [];
  for (const i of order) {
    if (weighted[i] <= 0.03 || out.length >= k) break;
    if (out.some((j) => Math.abs(j - i) < guard)) continue;
    out.push(i);
  }
  return out.map((i) => i + table.lo);
}

// Файл, на котором рекордер разрезал запись по длине. Подтверждено на настоящих файлах только у петличек DJI: 30 минут
// (1800,2 с). Другие «круглые» длины не берём: запись, остановленная вручную на пятой минуте, — не разрез.
const SPLIT_MINUTES = [30];
const cutByLength = (c: ClipMeta) => !c.hasVideo && SPLIT_MINUTES.some((m) => c.durationSec >= m * 60 - 0.05 && c.durationSec <= m * 60 + 1);

// Рекордер, чьё время — его собственные часы: только звук и нет настоящего тайм-кода (BWF целыми секундами — те же
// часы рекордера, округлённые до секунды). Тайм-код, отмеченный оператором точным, — опора, его не трогаем.
function looseRecorder(cam: Camera): boolean {
  if (!cam.clips.length || cam.timecodeTrust === 'absolute' || cam.clips.some((c) => c.hasVideo)) return false;
  return !cam.clips.some((c) => c.tc && !(c.tc.source === 'bwf' && Math.abs(c.tc.seconds - Math.round(c.tc.seconds)) < 1e-6));
}

// Куски каждой камеры.
function buildPieces(cameras: Camera[], coarse: SyncResult, opts: AudioOptions): Piece[] {
  const clipById = new Map<string, ClipMeta>();
  for (const cam of cameras) for (const c of cam.clips) clipById.set(c.id, c);
  const sync = new Map(coarse.cameras.map((c) => [c.cameraId, c]));
  const pieces: Piece[] = [];
  for (const cam of cameras) {
    // Клип другой камеры на этой дорожке сверяется со своей камерой — время ему задаёт она.
    const pls = coarse.placements.filter((p) => (p.timeCameraId ?? p.cameraId) === cam.id).sort((a, b) => a.start - b.start);
    if (!pls.length) continue;
    const cs = sync.get(cam.id);
    const groups: Placement[][] = [];
    const bySegment = new Map<number, Placement[]>();
    let chain: Placement[] = [];
    // Рекордер без настоящего тайм-кода: каждая запись — свой кусок. Время его файлов — часы рекордера (дата файла,
    // BWF целыми секундами), и взаимному месту файлов верить нельзя. Петлички на съёмке тестера писали отдельными
    // записями с паузами 0,3–1 с, а даты файлов ошибались на ±0,5 с: склеенные встык (паузы до 1,5 с пропадали)
    // к концу расходились с камерами на секунду, и ни одна пара не проходила проверку окнами. У Zoom H5 звук файлов
    // после первого стоял на 74,5 с раньше их меток BWF — жёсткий кусок уводил всю вторую половину.
    // Вместе остаются только одна запись в нескольких файлах: каналы дубля (_Tr1/_Tr2, резерв _BU) и продолжение
    // записи, разрезанной рекордером — по размеру файла (2/4 ГБ) или по длине (петлички DJI режут на 30 минут: файл ровно
    // 1800,2 с, следующий — через −0,15 с по датам); место следующего файла — встык по датам или по имени со временем до
    // минуты (когда дате файла не верим).
    // Перезапуск записи идёт после файла любой длины, с паузой в доли секунды или секунды, — это отдельная запись.
    if (looseRecorder(cam)) {
      let take: Placement[] = [];
      for (const p of pls) {
        const clip = clipById.get(p.clipId)!;
        const prev = take[take.length - 1];
        const prevClip = prev ? clipById.get(prev.clipId)! : null;
        const twin = take.some((q) => isTrackTwin(clipById.get(q.clipId)!, clip));
        // Перезапуск — всегда отдельная запись, как бы ни было известно время: по имени со временем до минуты продолжение
        // от перезапуска не отличить (стресс «все даты на 400 суток назад»: петлички склеились по именам, как у тестера).
        const goesOn = !!prevClip && !twin && (cutBySize(prevClip) || cutByLength(prevClip)) && (Math.abs(p.start - (prev.start + prevClip.recordedSec)) <= CHAIN_GAP || continuesByName(prevClip, clip));
        if (prev && (twin || goesOn)) {
          take.push(p);
        } else {
          take = [p];
          groups.push(take);
        }
      }
    }
    for (const p of looseRecorder(cam) ? [] : pls) {
      if (p.segment !== undefined && !p.timeCameraId) {
        const g = bySegment.get(p.segment) ?? [];
        if (!g.length) groups.push(g);
        g.push(p);
        bySegment.set(p.segment, g);
        continue;
      }
      // Без тайм-кода: файлы встык — одна запись, иначе каждый клип отдельно.
      const prev = chain[chain.length - 1];
      if (prev && (Math.abs(p.start - (prev.start + clipById.get(prev.clipId)!.recordedSec)) <= CHAIN_GAP || continuesByName(clipById.get(prev.clipId)!, clipById.get(p.clipId)!))) {
        chain.push(p);
      } else {
        chain = [p];
        groups.push(chain);
      }
    }
    // Поправки по контрольным кадрам применяются до сверки по звуку: такие клипы уже стоят точно.
    const pre = (p: Placement) => p.start + (opts.pre?.[p.clipId] ?? 0);
    for (const g of groups) {
      const first = g[0];
      const isChain = first.segment === undefined || !!first.timeCameraId;
      const members: Member[] = [];
      let at = 0;
      for (const p of g) {
        const clip = clipById.get(p.clipId)!;
        // Канал того же дубля звучит с того же места, что и его пара.
        const twin = members.find((m) => isTrackTwin(m.clip, clip));
        if (twin) {
          members.push({ p, clip, at: twin.at });
          continue;
        }
        // В записи встык клип начинается ровно там, где кончился предыдущий; по тайм-коду — где показывает тайм-код.
        members.push({ p, clip, at: isChain || looseRecorder(cam) ? at : pre(p) - pre(first) });
        at += clip.recordedSec;
      }
      const minAt = Math.min(...members.map((m) => m.at));
      if (minAt < 0) for (const m of members) m.at -= minAt;
      const length = Math.max(0, ...members.map((m) => m.at + m.clip.durationSec));
      const fileOnly = members.every((m) => roughClock(m.clip.clock));
      const outlier = cs?.dateOutlierSec !== null && cs?.dateOutlierSec !== undefined;
      // Жёстко стоят: камера с контрольным кадром (её тайм-код держит все клипы), клип с экраном у камеры
      // без тайм-кода и камера, чей тайм-код оператор отметил точным. Тайм-код, который просто совпадает
      // с часами камеры, — это те же часы: две камеры с неточно выставленными часами так разошлись бы на секунды.
      const absolute = cam.timecodeTrust === 'absolute' && cs?.timeSource === 'timecode';
      const control = !absolute && (!!opts.fixed?.has(cam.id) || members.some((m) => opts.controlClips?.has(m.clip.id)));
      const trust: Trust = control || absolute ? 'anchor' : outlier ? 'none' : fileOnly ? 'weak' : 'clock';
      pieces.push({
        id: pieces.length,
        cameraId: cam.id,
        members,
        prior: pre(first) + (minAt < 0 ? minAt : 0),
        length,
        trust,
        // BWF-время целыми секундами у всех файлов — это часы рекордера, округлённые до секунды (Zoom H-серии),
        // а не тайм-код генератора: точным оно не бывает и общим тайм-кодом с камерой может совпасть лишь случайно.
        exact: trust === 'clock' && cs?.timeSource === 'timecode' && !members.every((m) => m.clip.tc?.source === 'bwf' && Math.abs(m.clip.tc.seconds - Math.round(m.clip.tc.seconds)) < 1e-6),
        fileClock: fileOnly,
        control,
        clockOnly: cs?.timeSource === 'clock',
        recorder: members.every((m) => !m.clip.hasVideo),
        feat: null,
        coarse: null,
        channel: new Map(),
        alt: null,
        peakDb: -200,
      });
    }
  }
  return pieces;
}

// Проверка сдвига d (начало b минус начало a) по всей общей части окнами.
function verify(a: Piece, b: Piece, d: number): Check[] {
  const fa = a.feat!;
  const fb = b.feat!;
  const from = Math.max(0, d);
  const to = Math.min(a.length, d + b.length);
  const span = to - from;
  if (span < MIN_OVERLAP) return [];
  const count = Math.max(1, Math.min(MAX_WINDOWS, Math.floor((span - WIN) / STEP) + 1));
  const step = count > 1 ? (span - Math.min(WIN, span)) / (count - 1) : 0;
  const win = Math.min(WIN, span);
  const checks: Check[] = [];
  for (let k = 0; k < count; k++) {
    const u = from + k * step;
    const t = slice(fa, Math.round(u * RATE), Math.round(win * RATE));
    const r = slice(fb, Math.round((u - d - SEARCH) * RATE), Math.round((win + 2 * SEARCH) * RATE));
    if (!active(t) || !active(r)) continue;
    const m = correlate(t, r, Math.round(SEARCH * RATE), Math.round(SEARCH * RATE));
    if (!m) {
      checks.push({ at: u, local: d, score: 0, ratio: 0, agree: false });
      continue;
    }
    // t[i] совпадает с r[i + SEARCH + lag]: момент u куска a — это момент u − d + lag куска b, то есть сдвиг d − lag.
    const local = d - m.lag / RATE;
    const clear = m.score >= CLEAR_SCORE && m.ratio >= CLEAR_RATIO;
    checks.push({ at: u, local, score: m.score, ratio: m.ratio, agree: clear && Math.abs(m.lag / RATE) <= AGREE });
  }
  return checks;
}

type HeadResult = { winner: 0 | 1 | 2; t: number; clear1: number; clear2: number };

function headResult(diffs: number[]): HeadResult {
  const n = diffs.length;
  const clear1 = diffs.filter((x) => x > 0.03).length;
  const clear2 = diffs.filter((x) => x < -0.03).length;
  if (n < 4) return { winner: 0, t: 0, clear1, clear2 };
  const mean = diffs.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(diffs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) || 1e-9;
  const tt = mean / (sd / Math.sqrt(n));
  const winner = tt >= 3 && clear1 >= 2 && clear2 * 3 <= clear1 ? 1 : tt <= -3 && clear2 >= 2 && clear1 * 3 <= clear2 ? 2 : 0;
  return { winner, t: tt, clear1, clear2 };
}

// Для отдельной короткой записи длинных окон может не хватить. Ищем только
// около прогноза своих часов. Два участка предлагают сдвиг, два других
// независимо проверяют его. Каналы и камеры не умножают число голосов.
const MIN_RECOVERY = 3; // четыре независимых участка от 750 мс
interface ShortMatch {
  wholeProposal?: boolean;
  conflictingPeak?: boolean;
  window: number;
  a: Piece;
  b: Piece;
  lag: number;
  wins: { q: Piece; at: number; score: number }[];
}

function shortRecovery(p: Piece, refs: Piece[], placed: Map<number, number>, guess: number, radius: number): ShortMatch | null {
  const H = Math.min(5, Math.floor(p.length * RATE / 4) / RATE);
  if (p.members.length !== 1 || p.length < MIN_RECOVERY || p.length > SECOND_WIN || p.exact || p.control) return null;
  const variants = (q: Piece) => q.alt ? [q, { ...q, feat: q.alt.feat, channel: q.alt.channel }] : [q];
  const range = Math.round(radius * RATE);
  const matches: ShortMatch[] = [];
  const fallback: ShortMatch[] = [];
  const proposals: number[] = [];
  for (const q of refs) {
    const start = placed.get(q.id)!;
    const from = Math.max(0, start + radius - guess);
    const to = Math.min(p.length, start + q.length - radius - guess);
    if (to - from < 4 * H) continue;
    const step = (to - from - H) / 3;
    const frames = Math.round(H * RATE);
    for (const a of variants(p)) for (const b of variants(q)) {
      // Для клипа короче обычного окна ищем также по всей длине.
      // Это только предложение, даже очень высокий пик требует сверки по полосам.
      if (p.length < MIN_OVERLAP && from === 0 && to === p.length) {
        const offset = (guess - start) * RATE;
        const t = slice(a.feat!, 0, Math.round(p.length * RATE));
        const r = slice(b.feat!, Math.round(offset) - range, t.frames + 2 * range);
        const m = correlate(t, r, range, range);
        if (m && m.score >= 0.12 && m.ratio >= 1.5 && Math.abs(m.lag) < range - RATE / 2) {
          const lag = (m.lag + Math.round(offset) - offset) / RATE;
          fallback.push({ a, b, lag, window: H, wholeProposal: true, wins: [{ q, at: guess + p.length / 2, score: m.score }] });
        }
      }
      const probe = (index: number) => {
        const u = from + step * index;
        const t = slice(a.feat!, Math.round(u * RATE), frames);
        if (!active(t)) return null;
        const offset = (guess + u - start) * RATE;
        const r = slice(b.feat!, Math.round(offset) - range, frames + 2 * range);
        if (!active(r)) return null;
        const m = correlate(t, r, range, range);
        if (!m || m.score < CLEAR_SCORE || m.ratio < CLEAR_RATIO || Math.abs(m.lag) >= range - RATE / 2) return null;
        return { lag: (m.lag + Math.round(offset) - offset) / RATE, at: guess + u + H / 2, score: m.score, q };
      };
      const first = probe(0);
      if (!first) continue;
      const last = probe(3);
      if (!last || Math.abs(first.lag - last.lag) > SECOND_AGREE) continue;
      const lag = (first.lag + last.lag) / 2;
      proposals.push(lag);
      const left = probe(1);
      const right = probe(2);
      if (!left || !right || Math.abs(left.lag - lag) > SECOND_AGREE || Math.abs(right.lag - lag) > SECOND_AGREE) continue;
      matches.push({ a, b, lag, window: H, wins: [first, left, right, last] });
    }
  }
  if (!matches.length && fallback.length) {
    matches.push(...fallback);
    proposals.push(...fallback.map(m => m.lag));
  }
  if (!matches.length || Math.max(...proposals) - Math.min(...proposals) > SECOND_AGREE) return null;
  const weakest = (m: ShortMatch) => Math.min(...m.wins.map(w => w.score));
  const best = matches.sort((x, y) => weakest(y) - weakest(x))[0];
  // Не расширяем допуск, если целые записи дают разные места на разных каналах.
  best.conflictingPeak = fallback.some(m => Math.abs(m.lag - best.lag) > SECOND_AGREE);
  return best;
}

// Повтор за пределами прогноза часов тоже может идеально совпасть по волне.
// Сравниваем целый клип с выбранным каналом опоры. Блоки перекрываются на
// длину клипа, чтобы не потерять копию на стыке и не выделять БПФ на часы звука.
function hasShortRival(match: ShortMatch, offset: number, shouldAbort?: () => boolean): boolean {
  const ref = match.b.feat!;
  const target = slice(match.a.feat!, 0, Math.round(match.a.length * RATE));
  const step = 120 * RATE;
  let local = 0;
  let rival = 0;
  for (let from = 0; from + target.frames <= ref.frames; from += step) {
    if (shouldAbort?.()) return true;
    const frames = Math.min(ref.frames - from, step + target.frames - 1);
    const data = ref.data.subarray(from * ref.bands, (from + frames) * ref.bands);
    const table = xcorrFeatures(target, { frames, bands: ref.bands, data }, target.frames);
    if (!table) continue;
    for (let i = 0; i < table.scores.length; i++) {
      const distance = Math.abs((from + table.lo + i) / RATE - offset);
      if (distance <= AGREE) local = Math.max(local, table.scores[i]);
      else rival = Math.max(rival, table.scores[i]);
    }
  }
  return local <= 0 || rival >= 0.8 * local;
}

async function confirmBands(match: ShortMatch, start: number, corrections: Record<string, number>, audio: AudioFetch, abort?: () => boolean): Promise<boolean> {
  const { a, b } = match;
  const target = a.members[0].clip;
  const len = Math.floor(a.length * FINE_SR / 2) / FINE_SR;
  const votes: number[] = [];
  for (const u of [0, len]) {
    if (abort?.()) return false;
    const absolute = start + u - BAND_MARGIN;
    const m = b.members.find(({ clip, p }) => {
      const t = p.start + corrections[clip.id];
      return hasAudio(clip) && t <= absolute && absolute + len + 2 * BAND_MARGIN <= t + clip.durationSec;
    });
    if (!m) return false;
    const [x, y] = await Promise.all([
      audio.samples(target, u, len, a.channel.get(target.id) ?? 0),
      audio.samples(m.clip, absolute - (m.p.start + corrections[m.clip.id]), len + 2 * BAND_MARGIN, b.channel.get(m.clip.id) ?? 0),
    ]);
    if (!x || !y || x.length < len * FINE_SR - 1 || abort?.()) return false;
    votes.push(...bandEvidence(x, y));
    if (!votes.length) return false;
  }
  return consistentVotes(votes);
}

// Сверяем предложенное место по двум половинам относительно уточнённой опоры.
// При недостатке данных или несогласии голосов исходную позицию сохраняем.
async function confirmShortWave(match: ShortMatch, start: number, corrections: Record<string, number>, audio: AudioFetch): Promise<boolean> {
  const { a, b } = match;
  const target = a.members[0].clip;
  const len = Math.min(2, a.length / 3);
  const off = Math.round(FINE_RANGE * FINE_SR);
  const lags: number[] = [];
  for (const u of [0, a.length - len]) {
    const absolute = start + u - FINE_RANGE;
    const m = b.members.find(({ clip, p }) => {
      const t = p.start + corrections[clip.id];
      return hasAudio(clip) && t <= absolute && absolute + len + 2 * FINE_RANGE <= t + clip.durationSec;
    });
    if (!m) return false;
    const [x, y] = await Promise.all([
      audio.samples(target, u, len, a.channel.get(target.id) ?? 0),
      audio.samples(m.clip, absolute - (m.p.start + corrections[m.clip.id]), len + 2 * FINE_RANGE, b.channel.get(m.clip.id) ?? 0),
    ]);
    if (!x || !y || x.length < len * FINE_SR * 0.9 || y.length < x.length + off) return false;
    const g = gccPhat(x, y, FINE_SR, off, off);
    if (!g || g.confidence < FINE_CONFIDENCE || g.rival > 0.8 || Math.abs(g.lag) > 0.01 * FINE_SR) return false;
    lags.push(g.lag);
  }
  return Math.abs(lags[0] - lags[1]) <= 0.005 * FINE_SR;
}

// Очная проверка двух сдвигов-кандидатов на одних и тех же местах записи. Когда музыка повторяется,
// окна совпадают при обоих сдвигах — отличают только неповторяющиеся звуки (кашель зала, другая часть пьесы).
// Короткие окна по всей части, где оба сдвига дают общий звук: в каждом сравнивается, при каком сдвиге
// звук совпадает лучше. Там, где музыка одинаковая, разница — просто шум, поэтому решает устойчивость
// перевеса по всем окнам (t-критерий парных разностей) и явные победы — с перевесом больше шума.
// winner: 1 — первый сдвиг лучше, 2 — второй, 0 — не различить.
function headToHead(a: Piece, b: Piece, d1: number, d2: number, H = 5): HeadResult {
  const from = Math.max(0, d1, d2);
  const to = Math.min(a.length, d1 + b.length, d2 + b.length);
  const diffs: number[] = [];
  for (let u = from; u + H <= to + 1e-8; u += H) {
    const t = slice(a.feat!, Math.round(u * RATE), Math.round(H * RATE));
    if (!active(t)) continue;
    const at = (d: number) => {
      const r = slice(b.feat!, Math.round((u - d) * RATE) - 3, Math.round(H * RATE) + 6);
      return correlate(t, r, 3, 3)?.score ?? 0;
    };
    diffs.push(at(d1) - at(d2));
  }
  return headResult(diffs);
}

// То же сравнение после независимого уточнения раскладки без кандидатов второго прохода. У каждого файла опоры
// своё итоговое место: у длинного рекордера оно меняется на сотни миллисекунд от начала к концу. Нельзя заменять
// эти места одним положением куска до уточнения: на TDV9013 временная опора давала ложные 7:0, итоговая — 1:1.
function headToHeadRefined(a: Piece, b: Piece, shift: number, corrections: Record<string, number>, H = 5): HeadResult {
  // Пик у края ±30 мс ещё не означает равенство мест: на TDV6338 истинный пик был в 42 мс от кандидата.
  // Здесь сравниваем лучшие локальные совпадения в ±60 мс, а не сырые отпечатки ровно в предложенных точках.
  const marginFrames = 6;
  const margin = marginFrames / RATE;
  const diffs: number[] = [];
  for (let u = 0; u + H <= a.length + 1e-8; u += H) {
    const ma = memberAt(a, u, H);
    if (!ma || corrections[ma.clip.id] === undefined) continue;
    const t = slice(a.feat!, Math.round(u * RATE), Math.round(H * RATE));
    if (!active(t)) continue;
    const at = (s: number): number | null => {
      const absolute = ma.p.start + corrections[ma.clip.id] + (u - ma.at) + s;
      const mb = b.members.find((m) => {
        const c = corrections[m.clip.id];
        if (c === undefined || !hasAudio(m.clip)) return false;
        const start = m.p.start + c;
        return absolute - margin >= start && absolute + H + margin <= start + m.clip.durationSec;
      });
      if (!mb) return null;
      const v = mb.at + absolute - (mb.p.start + corrections[mb.clip.id]);
      const r = slice(b.feat!, Math.round(v * RATE) - marginFrames, Math.round(H * RATE) + 2 * marginFrames);
      return correlate(t, r, marginFrames, marginFrames)?.score ?? 0;
    };
    const candidate = at(shift);
    const clock = at(0);
    if (candidate !== null && clock !== null) diffs.push(candidate - clock);
  }
  return headResult(diffs);
}

// Второй проход ищет среди слабых пиков. Самосогласие таких пиков ещё не доказывает, что их поправка лучше
// исходного места по часам: на TDV9013 три окна систематически предложили +101 мс, а независимая волна показала,
// что исходное место ближе. Ненулевую поправку принимаем только при явном очном выигрыше и без проигрыша другим опорам.
// На короткой записи t-критерию может не хватить окон, поэтому его заменяет не менее четырёх явных побед с тройным
// перевесом над поражениями: у TDV6338 это 5:1, а волна подтвердила уменьшение ошибки с 459 до 43 мс.
export function secondShiftConfirmed(lag: number, checks: { winner: 0 | 1 | 2; clear1: number; clear2: number }[]): boolean {
  if (Math.abs(lag) <= SECOND_AGREE) return true;
  if (checks.some((x) => x.winner === 2)) return false;
  return checks.some((x) => x.winner === 1 || (x.clear1 >= 4 && x.clear2 * 3 <= x.clear1));
}

// headToHeadRefined прибавляет shift к месту после независимого уточнения. Поэтому и shift должен отсчитываться
// от того же места: иначе уточнение самого кандидата применяется дважды, а проверяется не предложенный вторым проходом сдвиг.
export function secondCandidateShift(
  start: number,
  clipStart: number,
  clipAt: number,
  before: number | undefined,
  after: number | undefined,
): number | null {
  const base = after ?? before;
  return base === undefined ? null : start + clipAt - (clipStart + base);
}

// Совпавший с независимой раскладкой кандидат не должен заново становиться опорой: иначе сам факт прохождения
// второго прохода меняет догадки соседей, хотя звук не дал нового положения (регрессия TDV6314 через TDV6313).
export function secondCandidateNeedsPlacement(shift: number): boolean {
  return Math.abs(shift) > SECOND_AGREE;
}

// Ход часов. У длинной записи рекордера сдвиг меняется по ходу записи: его кварц спешит или отстаёт
// на десятки миллионных. Прямая через согласные окна; сдвиг берётся в середине общей части —
// тогда к началу и к концу расхождение одинаковое и наименьшее. Наклон — не больше штатного хода часов.
function centered(a: Piece, b: Piece, checks: Check[], d: number): { d: number; slope: number; mid: number; span: number } {
  const from = Math.max(0, d);
  const to = Math.min(a.length, d + b.length);
  const mid = (from + to) / 2;
  const ok = checks.filter((c) => c.agree);
  const xs = ok.map((c) => c.at + WIN / 2);
  const span = xs.length ? Math.max(...xs) - Math.min(...xs) : 0;
  if (!(a.recorder || b.recorder) || ok.length < 3 || span < 600) return { d, slope: 0, mid, span };
  const mx = xs.reduce((s, x) => s + x, 0) / xs.length;
  const my = ok.reduce((s, c) => s + c.local, 0) / ok.length;
  let sxx = 0;
  let sxy = 0;
  ok.forEach((c, i) => {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (c.local - my);
  });
  const limit = DRIFT_PER_SEC * 1.5;
  const slope = Math.max(-limit, Math.min(limit, sxx > 0 ? sxy / sxx : 0));
  return { d: my + slope * (mid - mx), slope, mid, span };
}

// Проверка сдвига по клипам. Слабое, но настоящее совпадение — трансляция с голосами комментаторов против
// микрофона камеры на трибуне — окна по 20 с почти не проходят порог, а у камеры из сотни коротких клипов
// большинство окон попадает в паузы и на стыки. Зато каждый клип в отдельности находится на своём месте:
// клип ищется в ±60 с вокруг места по кандидату, и попадание засчитывается в ±20 с (это законный разброс сбоев тайм-кода).
// Пять и больше попаданий, которые случайно не набрать (на матче пользователя — 14 из 19), — не случайность.
const MEMBER_SEARCH = 60;
const MEMBER_AGREE = 1;
// Попадание клипа на своё место — в ±20 с: внутри одного отрезка тайм-кода клипы законно расходятся на сбои после
// выключения камеры (тайм-код пересчитывается по часам — от долей секунды до десятков секунд), и проверка не должна
// требовать одного сдвига на весь кусок. Поиск — в ±60 с, поэтому случайно клип попадает с вероятностью 1/3, и
// проверка на случайность требует соответственно больше согласных клипов. Сами сбои потом разбирает memberSlips.
const MEMBER_SLIP = 20;
const MEMBER_PROBES = 20;
// Вероятность хотя бы k успехов из n при вероятности успеха p (хвост биномиального распределения).
function chance(k: number, n: number, p: number): number {
  let term = Math.pow(1 - p, n);
  let sum = k === 0 ? term : 0;
  for (let i = 1; i <= n; i++) {
    term *= ((n - i + 1) / i) * (p / (1 - p));
    if (i >= k) sum += term;
  }
  return Math.min(1, sum);
}

// Вероятность случайно набрать столько совпавших окон. Как часто окно соглашается случайно, видно по соперникам.
export function chanceOfWindows(best: { support: number; tested: number }, rivals: { support: number; tested: number }[]): number {
  const rate = (rivals.reduce((n, x) => n + x.support, 0) + 1) / (rivals.reduce((n, x) => n + x.tested, 0) + 2);
  return chance(best.support, best.tested, rate);
}

function memberAgreement(a: Piece, b: Piece, d: number): { hits: number; tested: number; d: number } {
  const locals: number[] = [];
  let tested = 0;
  // Клипы куска p ищутся в куске q; sign — как найденное отклонение переводится в сдвиг «начало b минус начало a».
  const probe = (p: Piece, q: Piece, toQ: (u: number) => number, sign: number) => {
    const longest = [...p.members].sort((x, y) => y.clip.durationSec - x.clip.durationSec).slice(0, MEMBER_PROBES);
    for (const m of longest) {
      const L = Math.min(m.clip.durationSec, 60);
      if (L < 10) continue;
      const pos = toQ(m.at);
      if (pos - MEMBER_SEARCH < 0 || pos + L + MEMBER_SEARCH > q.length) continue;
      const t = slice(p.feat!, Math.round(m.at * RATE), Math.round(L * RATE));
      const r = slice(q.feat!, Math.round((pos - MEMBER_SEARCH) * RATE), Math.round((L + 2 * MEMBER_SEARCH) * RATE));
      if (!active(t) || !active(r)) continue;
      const mm = correlate(t, r, MEMBER_SEARCH * RATE, MEMBER_SEARCH * RATE);
      if (!mm) continue;
      tested++;
      if (Math.abs(mm.lag / RATE) <= MEMBER_SLIP) locals.push(d + (sign * mm.lag) / RATE);
    }
  };
  if (a.members.length >= b.members.length) probe(a, b, (u) => u - d, -1);
  else probe(b, a, (u) => u + d, 1);
  return { hits: locals.length, tested, d: locals.length ? median(locals) : d };
}

// Важна разность поправок по сторонам стыка. Ненулевая поправка с первого
// клипа сама по себе не означает, что во время съёмки случился скачок.
export function timecodeSteps(offsets: number[]): { index: number; delta: number }[] {
  const steps: { index: number; delta: number }[] = [];
  for (let i = 1; i < offsets.length; i++) {
    const delta = offsets[i] - offsets[i - 1];
    if (Math.abs(delta) > 0.1) steps.push({ index: i, delta });
  }
  return steps;
}

// Сбои тайм-кода внутри куска по клипам. Камера держит тайм-код между клипами, но после выключения (смена
// аккумулятора) пересчитывает его по часам — и дальше все клипы сдвинуты на доли или целые секунды. Обычно это
// находит уточнение, но при слабом общем звуке (трансляция с комментаторами) короткие клипы его порог не проходят.
// Здесь каждый клип ищется сам в ±60 с, и ряд их сдвигов делится на участки — сбой виден как ступенька,
// подтверждённая несколькими клипами подряд. Одиночное несогласие — шум, его не слушаем.
// На матче пользователя: до 78-й минуты 0, потом +0,38 с, со 101-й — +2,3 с.
function memberSlips(a: Piece, b: Piece, d: number): Map<string, number> {
  const multi = a.members.length >= b.members.length ? a : b;
  const other = multi === a ? b : a;
  const toOther = (u: number) => (multi === a ? u - d : u + d);
  const found: { i: number; lag: number }[] = [];
  multi.members.forEach((m, i) => {
    const L = Math.min(m.clip.durationSec, 60);
    if (L < 8) return;
    const pos = toOther(m.at);
    if (pos - MEMBER_SEARCH < 0 || pos + L + MEMBER_SEARCH > other.length) return;
    const t = slice(multi.feat!, Math.round(m.at * RATE), Math.round(L * RATE));
    const r = slice(other.feat!, Math.round((pos - MEMBER_SEARCH) * RATE), Math.round((L + 2 * MEMBER_SEARCH) * RATE));
    if (!active(t) || !active(r)) return;
    const mm = correlate(t, r, MEMBER_SEARCH * RATE, MEMBER_SEARCH * RATE);
    if (!mm || mm.score < 0.035 || Math.abs(mm.lag / RATE) > MEMBER_SEARCH - 1.5) return;
    found.push({ i, lag: mm.lag / RATE });
  });
  // Ряд сдвигов по порядку клипов делится на участки с постоянным сдвигом (динамическое программирование):
  // каждый лишний участок стоит штраф, отклонение точки от медианы участка учитывается не больше 0,3 с. Так
  // новый участок появляется, только если его подтверждают несколько клипов подряд (каждый сберегает до 0,3, а штраф — 0,5: хватает двух),
  // а одиночные ложные пики остаются выбросами внутри своего участка.
  const n = found.length;
  const shifts = new Map<string, number>();
  if (n < 4) return shifts;
  const CAP = 0.3;
  const PENALTY = 0.5; // два согласных клипа подряд (до 0,3 каждый) уже оправдывают участок: случайно два соседних
  // клипа сходятся в 0,3 с при поиске в ±60 с реже чем в 0,5% случаев, а однородный ряд от низкого штрафа не дробится
  const segCost = (j: number, k: number) => {
    const med = median(found.slice(j, k + 1).map((f) => f.lag));
    let c = 0;
    for (let x = j; x <= k; x++) c += Math.min(Math.abs(found[x].lag - med), CAP);
    return { c, med };
  };
  const best = new Array<number>(n + 1).fill(Infinity);
  const from = new Array<number>(n + 1).fill(0);
  best[0] = 0;
  for (let k = 1; k <= n; k++) {
    for (let j = 0; j < k; j++) {
      const v = best[j] + segCost(j, k - 1).c + (j > 0 ? PENALTY : 0);
      if (v < best[k]) [best[k], from[k]] = [v, j];
    }
  }
  const segs: { j: number; k: number; med: number }[] = [];
  for (let k = n; k > 0; k = from[k]) segs.unshift({ j: from[k], k: k - 1, med: segCost(from[k], k - 1).med });
  // Граница между участками — на самой длинной паузе между их крайними клипами: там камеру и выключали.
  const cut: number[] = [];
  for (let s2 = 1; s2 < segs.length; s2++) {
    const lo = found[segs[s2 - 1].k].i;
    const hi = found[segs[s2].j].i;
    let at = hi;
    let gap = -1;
    for (let i = lo + 1; i <= hi; i++) {
      const g = multi.members[i].at - (multi.members[i - 1].at + multi.members[i - 1].clip.durationSec);
      if (g > gap) [gap, at] = [g, i];
    }
    cut.push(at);
  }
  const assigned = multi.members.map((_, i) => {
    let s2 = 0;
    while (s2 < cut.length && i >= cut[s2]) s2++;
    return segs[s2].med;
  });
  // Клипы между двумя долгими паузами (камеру выключали — тайм-код между ними непрерывен) ищутся вместе одним
  // длинным окном: так совпадение сильнее, чем у каждого клипа в отдельности. Если весь такой участок ясно стоит
  // в другом месте, чем ему досталось по разбиению, — он переносится. На матче: последние клипы после паузы 83 с,
  // где трансляция почти кончилась и поодиночке клипы совпадали слабо, — 2 с мимо.
  const LONG_PAUSE = 60;
  let runStart = 0;
  for (let i = 1; i <= multi.members.length; i++) {
    const m = multi.members[i];
    const prev = multi.members[i - 1];
    if (i < multi.members.length && m.at - (prev.at + prev.clip.durationSec) <= LONG_PAUSE) continue;
    const first = multi.members[runStart];
    const last = prev;
    const from = first.at;
    const pos = toOther(from);
    const L = Math.min(last.at + last.clip.durationSec - from, other.length - pos - MEMBER_SEARCH);
    if (L >= 30 && pos - MEMBER_SEARCH >= 0) {
      const t = slice(multi.feat!, Math.round(from * RATE), Math.round(L * RATE));
      const r = slice(other.feat!, Math.round((pos - MEMBER_SEARCH) * RATE), Math.round((L + 2 * MEMBER_SEARCH) * RATE));
      const mm = active(t) && active(r) ? correlate(t, r, MEMBER_SEARCH * RATE, MEMBER_SEARCH * RATE) : null;
      const here = assigned[runStart];
      const joint = mm ? mm.lag / RATE : NaN;
      // Свои клипы участка: если ни один не подтверждает доставшийся сдвиг, а совместный поиск согласен с ними,
      // хватает и слабого совпадения — оно подтверждено дважды (на матче: клип +0,09 с, участок целиком +0,19 с).
      const own = found.filter((f) => f.i >= runStart && f.i < i).map((f) => f.lag);
      // Ложный пик среди своих (при поиске в ±60 с они бывают) не должен ничего решать: достаточно, чтобы хоть один
      // свой клип совпал с совместным поиском и ни один не подтвердил доставшийся сдвиг.
      const ownSays = own.some((v) => Math.abs(v - joint) <= 0.3) && !own.some((v) => Math.abs(v - here) <= 0.3);
      // Только если разбиение не разделило участок само: иначе совместный поиск усреднил бы разные сдвиги и стёр
      // найденный сбой на короткой паузе внутри.
      const uniform = assigned.slice(runStart, i).every((v) => Math.abs(v - here) < 0.05);
      // Короткий участок между паузами может не окупить два разреза даже при двух
      // верных совпадениях. Для сдвига до полусекунды требуем сильный общий пик
      // и согласие как минимум двух клипов с общим пиком в пределах 50 мс.
      const distance = Math.abs(joint - here);
      const strongJoint = mm && mm.score >= 0.04 && mm.ratio >= 1.3;
      const supported = multi.trust !== 'anchor' && !multi.recorder && first.clip.tc && distance > 0.1 && distance <= 0.5 && strongJoint &&
        own.length >= 2 && own.every((v) => Math.abs(v - joint) <= 0.05);
      const large = distance > 0.5 && mm && (strongJoint || (ownSays && mm.score >= 0.02 && mm.ratio >= 1.25));
      if (uniform && (large || supported)) {
        for (let k = runStart; k < i; k++) assigned[k] = joint;
      }
    }
    runStart = i;
  }
  multi.members.forEach((m, i) => {
    if (Math.abs(assigned[i]) > 0.1) shifts.set(m.clip.id, assigned[i]);
  });
  return shifts;
}

// Кандидаты голосованием клипов. Сравнение кусков целиком тонет, когда у одной записи поверх общего звука громкий
// посторонний (голоса комментаторов в трансляции), а у другой — клипы с паузами: верный пик не попадает и в шесть
// лучших. Каждый из двадцати самых длинных клипов ищется по всей другой записи (пять лучших мест у каждого); сдвиг, на который независимо
// указали три и больше клипа, — кандидат (случайно три клипа в одной секунде из часов записи не сходятся).
const MEMBER_VOTERS = 20;
function memberVotes(a: Piece, b: Piece, cache?: XcorrCache): number[] {
  const multi = a.members.length >= b.members.length ? a : b;
  const other = multi === a ? b : a;
  if (multi.members.length < 4) return [];
  const votes: { d: number; clip: string }[] = [];
  for (const m of [...multi.members].sort((x, y) => y.clip.durationSec - x.clip.durationSec).slice(0, MEMBER_VOTERS)) {
    const L = Math.min(m.clip.durationSec, 60);
    if (L < 15) continue;
    const t = slice(multi.coarse!, Math.round((m.at * RATE) / POOL), Math.round((L * RATE) / POOL));
    if (!active(t)) continue;
    const table = xcorrFeatures(t, other.coarse!, Math.round((L * 0.6 * RATE) / POOL), cache);
    if (!table) continue;
    // t[0] — момент m.at куска multi, совпадает с кадром k другого куска (момент k·POOL/RATE).
    for (const k of peaks(table, t.frames, other.coarse!.frames, 5, (PEAK_GUARD * RATE) / POOL)) {
      const atOther = (k * POOL) / RATE;
      votes.push({ d: multi === a ? m.at - atOther : atOther - m.at, clip: m.clip.id });
    }
  }
  votes.sort((x, y) => x.d - y.d);
  const out: number[] = [];
  for (let i = 0; i < votes.length; ) {
    let j = i;
    while (j + 1 < votes.length && votes[j + 1].d - votes[i].d <= MEMBER_AGREE) j++;
    const group = votes.slice(i, j + 1);
    if (new Set(group.map((v) => v.clip)).size >= 3) out.push(median(group.map((v) => v.d)));
    i = j + 1;
  }
  return out;
}

type PairMeasure = { edge: Edge | null; borderline?: { edge: Edge; risk: number }; ambiguous: boolean };

type VoteHit = { d: number; votes: number; windows: number; risk: number; checks: Check[] };
type FieldHit = VoteHit & { status: 'edge' | 'borderline' };

function reverseVote<T extends VoteHit>(r: T): T {
  return { ...r, d: -r.d, checks: r.checks.map((c) => ({ ...c, at: c.at - c.local, local: -c.local })) };
}

// Голосование коротких окон вокруг кандидатов (см. FIELD_WIN). Возвращает лучший сдвиг, если он не случаен,
// пограничный кандидат (который позже проверят часы камеры) или признак неоднозначности.
function fieldVote(a: Piece, b: Piece, cands: number[], log: Log, trials: number, riskLimit: number, retry?: VoteHit[]): FieldHit | 'ambiguous' | null {
  const passed: VoteHit[] = [];
  const borderline: VoteHit[] = [];
  const borderLimit = Math.max(riskLimit, FIELD_BORDERLINE_RISK);
  for (const d of cands) {
    const from = Math.max(0, d);
    const to = Math.min(a.length, d + b.length);
    if (to - from < FIELD_WIN) continue;
    const count = Math.min(FIELD_MAX, Math.floor((to - from - FIELD_WIN) / FIELD_STEP) + 1);
    // Даже при полном согласии всех окон риск может быть слишком большим.
    // Пропуск тихих окон лишь уменьшает число голосов. Учитываем и проверку половин.
    if (count < 3) continue;
    const floor = chance(count, count, FIELD_CELL / FIELD_S) * (FIELD_S / FIELD_CELL) * cands.length * trials;
    if (floor >= borderLimit && (!retry || floor / 2 >= riskLimit)) continue;
    const step = count > 1 ? (to - from - FIELD_WIN) / (count - 1) : 0;
    const found: { u: number; local: number; score: number; ratio: number }[] = [];
    for (let k = 0; k < count; k++) {
      const u = from + k * step;
      const t = slice(a.feat!, Math.round(u * RATE), FIELD_WIN * RATE);
      const r = slice(b.feat!, Math.round((u - d - FIELD_S) * RATE), (FIELD_WIN + 2 * FIELD_S) * RATE);
      if (!active(t) || !active(r)) continue;
      const m = correlate(t, r, FIELD_S * RATE, FIELD_S * RATE);
      // Пик у края поля — не пик: настоящий сдвиг дальше, чем видно.
      if (!m || Math.abs(m.lag / RATE) >= FIELD_S - 0.05) {
        found.push({ u, local: NaN, score: 0, ratio: 0 });
        continue;
      }
      found.push({ u, local: d - m.lag / RATE, score: m.score, ratio: m.ratio });
    }
    const n = found.length;
    const locals = found.map((f) => f.local).filter(Number.isFinite).sort((x, y) => x - y);
    let votes = 0;
    let center = d;
    for (let i = 0, j = 0; i < locals.length; i++) {
      while (locals[i] - locals[j] > 2 * FIELD_CELL) j++;
      if (i - j + 1 > votes) {
        votes = i - j + 1;
        center = median(locals.slice(j, i + 1));
      }
    }
    if (votes < 3) continue;
    const cells = FIELD_S / FIELD_CELL;
    const risk = chance(votes, n, FIELD_CELL / FIELD_S) * cells * cands.length * trials;
    log(`    поле ±${FIELD_S} с вокруг ${d.toFixed(2)}: окон по ${FIELD_WIN} с ${n}, сошлись ${votes} на ${center.toFixed(3)}, риск случайности ${risk.toExponential(1)}`);
    // Для повторной проверки сохраняем только большинство в пределах бюджета одного
    // направления. Для обычного решения по окнам по-прежнему учитываются обе попытки.
    const candidate = retry && votes * 2 > n && risk / 2 < riskLimit;
    if (!candidate && risk >= borderLimit) continue;
    // Точки сверки — окна, сошедшиеся в ячейке; at сдвинут так, чтобы середина окна считалась как у 20-секундных.
    const checks: Check[] = found.map((f) => ({ at: f.u - (WIN - FIELD_WIN) / 2, local: Number.isFinite(f.local) ? f.local : d, score: f.score, ratio: f.ratio, agree: Number.isFinite(f.local) && Math.abs(f.local - center) <= FIELD_CELL }));
    const agreed = found.filter((f) => Number.isFinite(f.local) && Math.abs(f.local - center) <= FIELD_CELL);
    const meanRatio = agreed.length ? agreed.reduce((s, f) => s + f.ratio, 0) / agreed.length : 0;
    const hit: VoteHit = { d: center, votes, windows: n, risk, checks };
    if (candidate) retry.push(hit);
    if (risk >= borderLimit) continue;
    if (risk < riskLimit) passed.push(hit);
    else if (meanRatio >= FIELD_BORDERLINE_RATIO) borderline.push(hit);
  }
  if (passed.length) {
    passed.sort((x, y) => x.risk - y.risk);
    if (passed.some((x) => Math.abs(x.d - passed[0].d) > PEAK_GUARD)) return 'ambiguous';
    return { status: 'edge', ...passed[0] };
  }
  if (!borderline.length) return null;
  borderline.sort((x, y) => x.risk - y.risk);
  if (borderline.some((x) => Math.abs(x.d - borderline[0].d) > PEAK_GUARD)) return null;
  return { status: 'borderline', ...borderline[0] };
}

// Окна перекрываются. Проверяем спорный сдвиг на всём отпечатке с полным разрешением,
// затем на двух непересекающихся половинах общей записи. Новых голосов не добавляем.
function confirmHalves(a: Piece, b: Piece, left: VoteHit[], right: VoteHit[], log: Log): FieldHit | null {
  if (!left.length && !right.length) return null;
  const candidates = [...left, ...right.map(reverseVote)].sort((x, y) => x.risk - y.risk);
  const best = candidates[0];
  if (candidates.some((x) => Math.abs(x.d - best.d) > FIELD_CELL)) return null;

  const x = a.feat!;
  const y = b.feat!;
  // correlate требует пересечения хотя бы 60% шаблона. Выбираем длинный
  // шаблон в обоих порядках камер и ищем по всему диапазону, без подсказки часов.
  const longer = x.frames >= y.frames;
  const peak = longer ? correlate(x, y, 0, x.frames) : correlate(y, x, 0, y.frames);
  if (!peak || peak.ratio < CLEAR_RATIO) return null;
  const lag = longer ? -peak.lag : peak.lag;
  const d = lag / RATE;
  if (Math.abs(d - best.d) > FIELD_CELL) return null;
  const ax = Math.max(0, Math.round(lag));
  const by = Math.max(0, Math.round(-lag));
  const half = Math.floor(Math.min(x.frames - ax, y.frames - by) / 2);
  if (half < FIELD_WIN * RATE) return null;
  for (const i of [0, half]) {
    const m = correlate(slice(x, ax + i, half), slice(y, by + i, half), 0, FIELD_S * RATE);
    // Срезы начинаются с целых отсчётов. Сравниваем с дробной оценкой общего
    // пика, чтобы округление на границе отсчётов не отбрасывало верную пару.
    if (!m || Math.abs(ax - by - m.lag - lag) >= 0.5) return null;
  }
  log(`    сверка двух половин: ${d.toFixed(3)} с, преимущество общего пика ×${peak.ratio.toFixed(2)}`);
  return { ...best, d, status: 'edge' };
}

// В коротком окне шаблон и область поиска разной длины. Меняем их местами,
// учитывая обе попытки в риске. Одни и те же окна нельзя засчитывать дважды.
function verifyDirections(a: Piece, b: Piece, cands: number[], log: Log, trials: number, riskLimit: number): ReturnType<typeof fieldVote> {
  // Обратный поиск нужен, когда ни в один клип не помещаются три обычных окна.
  if (a.members.length !== 1 || b.members.length !== 1 || Math.max(a.length, b.length) >= WIN + 2 * STEP) return fieldVote(a, b, cands, log, trials, riskLimit);
  const left: VoteHit[] = [];
  const right: VoteHit[] = [];
  const forward = fieldVote(a, b, cands, log, trials * 2, riskLimit, left);
  if (forward === 'ambiguous') return forward;
  log('    короткие окна в обратном направлении');
  const reverse = fieldVote(b, a, cands.map((d) => -d), log, trials * 2, riskLimit, right);
  if (reverse === 'ambiguous') return reverse;
  // На маленькой съёмке порог пары мягче. Односторонняя связь требует
  // большинства окон и того же ограничения риска, что проверка по часам.
  if (!forward || !reverse) {
    const single = forward ?? reverse;
    if (!single || single.votes * 2 <= single.windows || single.risk >= FIELD_BORDERLINE_RISK) {
      return confirmHalves(a, b, left, right, log);
    }
    return forward ?? reverseVote(single);
  }
  if (Math.abs(forward.d + reverse.d) > FIELD_CELL) return 'ambiguous';
  // В обоих направлениях видны те же события. Если большинства нет ни в одном,
  // требуем подтверждение на обеих половинах, сохраняя исходную оценку сдвига.
  if (forward.votes * 2 <= forward.windows && reverse.votes * 2 <= reverse.windows
    && !confirmHalves(a, b, [forward], [reverse], log)) return null;
  if (forward.risk === reverse.risk) {
    // При равной поддержке середина двух близких оценок не зависит от порядка.
    return { ...forward, d: (forward.d - reverse.d) / 2 };
  }
  return forward.risk < reverse.risk ? forward : reverseVote(reverse);
}

// Сравнение пары кусков: лучший проверенный сдвиг или null. trials — сколько раз эта пара уже сравнивалась другими
// отпечатками (запасные каналы): каждая попытка — лишний шанс случайного совпадения, его порог строже во столько же раз.
function measurePair(a: Piece, b: Piece, log: Log, trials: number, riskLimit: number, cache?: XcorrCache): PairMeasure {
  const table = xcorrFeatures(a.coarse!, b.coarse!, Math.round((MIN_OVERLAP * RATE) / POOL), cache);
  if (!table) return { edge: null, ambiguous: false };
  // table: a[0] совпадает с b[k] — значит, начало b на k кадров раньше начала a.
  const cands = peaks(table, a.coarse!.frames, b.coarse!.frames, CANDIDATES, (PEAK_GUARD * RATE) / POOL).map((k) => (-k * POOL) / RATE);
  for (const d of memberVotes(a, b, cache)) if (!cands.some((c) => Math.abs(c - d) <= PEAK_GUARD)) cands.push(d);
  const tried = cands.map((d) => {
    const checks = verify(a, b, d);
    const ok = checks.filter((c) => c.agree);
    const refined = ok.length ? median(ok.map((c) => c.local)) : d;
    return { d: refined, checks, support: ok.length, tested: checks.length, score: ok.length ? ok.reduce((n, c) => n + c.score, 0) / ok.length : 0 };
  }).sort((x, y) => y.support - x.support || y.score - x.score);
  const best = tried[0];
  const second = tried.find((x) => x !== best && Math.abs(x.d - best.d) > PEAK_GUARD);
  log(`пара ${a.cameraId}#${a.id} — ${b.cameraId}#${b.id}:`);
  for (const x of tried) log(`    сдвиг ${x.d.toFixed(2)} с: совпало ${x.support} из ${x.tested}, балл ${x.score.toFixed(2)}`);
  // Окна не подтвердили — проверка по клипам: у кого из кандидатов клипы сами находятся на своих местах.
  const byClips = (fallback?: { edge: Edge; risk: number }): PairMeasure => {
    let border = fallback;
    if (Math.max(a.members.length, b.members.length) >= 5) {
      const byMembers = tried.map((x) => ({ x, ...memberAgreement(a, b, x.d) })).sort((p, q) => q.hits - p.hits);
      const top = byMembers[0];
      const next = byMembers.find((m) => Math.abs(m.d - top.d) > PEAK_GUARD);
      for (const m of byMembers) if (m.tested) log(`    по клипам ${m.x.d.toFixed(2)}: на своём месте ${m.hits} из ${m.tested}`);
      // Не случайность ли: клип в ±MEMBER_SLIP при поиске в ±MEMBER_SEARCH попадает случайно с вероятностью 1/3.
      // Порог уже содержит поправку на число всех сравниваемых пар съёмки.
      if (top && top.hits >= 5 && (!next || next.hits * 2 <= top.hits)) {
        const clipsRisk = chance(top.hits, top.tested, MEMBER_SLIP / MEMBER_SEARCH) * trials;
        if (clipsRisk < Math.max(riskLimit, FIELD_BORDERLINE_RISK)) {
          const checks = verify(a, b, top.d);
          const c = centered(a, b, checks, top.d);
          const edge: Edge = { a: a.id, b: b.id, d: c.d, weight: top.hits * 0.05, support: top.hits, tested: top.tested, checks, fine: false, fineConfidence: 0, slope: c.slope, mid: c.mid, span: c.span, slips: memberSlips(a, b, top.d) };
          if (clipsRisk < riskLimit) {
            log(`    итог: ${top.d.toFixed(3)} с (по клипам)`);
            return { edge, ambiguous: false };
          }
          if (!border || clipsRisk < border.risk) border = { edge, risk: clipsRisk };
        }
      }
    }
    // Общая часть короткая — окон по 20 с слишком мало, чтобы решить по вероятности: голосуют короткие окна.
    if (tried.length && tried.every((x) => x.tested < PROBABLE_MIN)) {
      const f = verifyDirections(a, b, tried.map((x) => x.d), log, trials, riskLimit);
      if (f === 'ambiguous') {
        log('    итог: неоднозначно — короткие окна сошлись на разных сдвигах');
        return { edge: null, ambiguous: true };
      }
      if (f) {
        const c = centered(a, b, f.checks, f.d);
        const edge: Edge = { a: a.id, b: b.id, d: f.d, weight: f.votes * 0.05, support: f.votes, tested: f.windows, checks: f.checks, fine: false, fineConfidence: 0, slope: c.slope, mid: c.mid, span: c.span };
        if (f.status === 'edge') {
          log(`    итог: ${f.d.toFixed(3)} с (короткие окна: ${f.votes} из ${f.windows}, случайно ${f.risk.toExponential(1)})`);
          return { edge, ambiguous: false };
        }
        log(`    погранично: ${f.d.toFixed(3)} с (короткие окна: ${f.votes} из ${f.windows}, случайно ${f.risk.toExponential(1)} — проверим по часам)`);
        if (!border || f.risk < border.risk) border = { edge, risk: f.risk };
      }
    }
    if (!border) log('    итог: уверенного совпадения нет');
    return { edge: null, borderline: border, ambiguous: false };
  };
  if (!best) return { edge: null, ambiguous: false };
  if (best.support === 0) return byClips();
  // Соперники — кандидаты, подтверждённые почти так же. Лучший должен выиграть у каждого очно: на тех же
  // местах записи совпасть лучше хотя бы в трёх окнах и не проиграть заметно. Иначе — неоднозначно, не угадываем.
  let winner = best;
  let undecided = false;
  for (const c of tried) {
    if (c === winner || Math.abs(c.d - winner.d) <= PEAK_GUARD || c.support < winner.support * RIVAL) continue;
    const h = headToHead(a, b, winner.d, c.d);
    log(`    очно ${winner.d.toFixed(2)} против ${c.d.toFixed(2)}: t=${h.t.toFixed(1)}, явных побед ${h.clear1} : ${h.clear2}`);
    if (h.winner === 1) continue;
    if (h.winner === 2) winner = c;
    else undecided = true;
  }
  if (undecided) {
    log('    итог: неоднозначно — звук похож на несколько мест');
    return { edge: null, ambiguous: true };
  }
  const share = winner.support / Math.max(1, winner.tested);
  const runnerUp = Math.max(0, ...tried.filter((x) => x !== winner && Math.abs(x.d - winner.d) > PEAK_GUARD).map((x) => x.support));
  // Уверенно: совпало хотя бы в трёх окнах и в большинстве проверенных — или хотя бы в восьми и вдвое чаще
  // любого другого сдвига (устройство часть времени не слышит зал: человек с петличкой вышел, и такие окна
  // совпасть не могут). Короткая общая часть (одно-два окна): все окна согласны и соперника нет.
  const strong = winner.support >= 3 && (share >= 0.5 || (winner.support >= 8 && winner.support >= 2 * runnerUp));
  // Или совпало слишком много окон, чтобы это было случайностью. Как часто окно случайно соглашается со сдвигом, видно
  // по соперникам: те же окна той же пары у других сдвигов. Микрофон слышит зал лишь местами (петличка в концерте) —
  // долю окон такое совпадение не наберёт, но и случайно семь окон из сорока при нуле у всех соперников не сойдутся.
  const unlikely = chanceOfWindows(winner, tried.filter((x) => x !== winner && Math.abs(x.d - winner.d) > PEAK_GUARD));
  const probableRisk = unlikely * trials;
  const probable = !strong && winner.support >= PROBABLE_MIN && winner.support >= 2 * runnerUp && probableRisk < riskLimit;
  // По запасному каналу (trials > 1) короткая общая часть не принимается: одно-два окна не оценить на случайность,
  // а попыток уже несколько.
  const short = trials === 1 && winner.tested <= 2 && winner.support === winner.tested && (!second || second.support === 0 || winner !== best) && winner.score >= 0.25;
  const buildWindowEdge = () => {
    const checks = verify(a, b, winner.d);
    const c = centered(a, b, checks, winner.d);
    const edge: Edge = { a: a.id, b: b.id, d: c.d, weight: winner.support * winner.score * (strong ? 1 : 0.3), support: winner.support, tested: winner.tested, strong, checks, fine: false, fineConfidence: 0, slope: c.slope, mid: c.mid, span: c.span, slips: memberSlips(a, b, winner.d) };
    return { edge, checks };
  };
  if (!strong && !short && !probable) {
    let probableBorderline: { edge: Edge; risk: number } | undefined;
    if (winner.support >= PROBABLE_MIN && winner.support >= 2 * runnerUp && probableRisk < Math.max(riskLimit, PROBABLE_BORDERLINE_RISK)) {
      const { edge, checks } = buildWindowEdge();
      const agreed = checks.filter((c) => c.agree);
      const meanRatio = agreed.length ? agreed.reduce((s, c) => s + c.ratio, 0) / agreed.length : 0;
      if (meanRatio >= FIELD_BORDERLINE_RATIO) probableBorderline = { edge, risk: probableRisk };
    }
    return byClips(probableBorderline);
  }
  const chosen = winner;
  log(`    итог: ${chosen.d.toFixed(3)} с${strong ? '' : probable ? ` (по вероятности: ${winner.support} из ${winner.tested}, случайно ${unlikely.toExponential(1)})` : ' (короткая общая часть)'}`);
  // Проверочные окна заново — уже вокруг уточнённого сдвига, чтобы точки сверки стояли точно.
  // Сбои тайм-кода внутри куска разбираются при любом найденном совпадении, а не только при слабом: окна могут
  // подтвердить сдвиг большинства клипов, а уточнение при слабом звуке сбоев не поймает.
  return { edge: buildWindowEdge().edge, ambiguous: false };
}

// Пара по основным отпечаткам, а если не нашлась (и не «неоднозначно») — по запасным: второй канал записи местами
// слышит то, чего не слышит основной (у рекордера тестера — церемонию на улице). Основной результат не меняется
// никогда: запасной только добавляет связь там, где её не было. Каждая попытка ужесточает порог случайности.
function measureWithAlt(a: Piece, b: Piece, log: Log, riskLimit: number, cache?: XcorrCache): PairMeasure {
  const first = measurePair(a, b, log, 1, riskLimit, cache);
  if (first.edge || first.ambiguous || (!a.alt && !b.alt)) return first;
  const view = (p: Piece, alt: boolean): Piece => (alt && p.alt ? { ...p, feat: p.alt.feat, coarse: p.alt.coarse } : p);
  const combos = ([[true, false], [false, true], [true, true]] as [boolean, boolean][]).filter(([x, y]) => (!x || a.alt) && (!y || b.alt));
  const trials = combos.length + 1;
  let bestBorderline = first.borderline;
  for (const [x, y] of combos) {
    log(`  по запасному каналу ${x ? 'первого' : ''}${x && y ? ' и ' : ''}${y ? 'второго' : ''} (попыток ${trials}):`);
    const r = measurePair(view(a, x), view(b, y), log, trials, riskLimit, cache);
    if (r.edge) return { edge: { ...r.edge, alt: [x, y] }, ambiguous: false };
    if (r.borderline && (!bestBorderline || r.borderline.risk < bestBorderline.risk)) {
      bestBorderline = { edge: { ...r.borderline.edge, alt: [x, y] }, risk: r.borderline.risk };
    }
  }
  // «Неоднозначно» по запасному каналу основной исход не меняет: пара просто не нашлась.
  return { edge: null, borderline: bestBorderline, ambiguous: false };
}

// Допуск сходимости по кругу: у записей рекордера часы штатно уходят — допуск растёт с длиной.
function tolerance(e: Edge, pieces: Piece[]): number {
  const pa = pieces[e.a];
  const pb = pieces[e.b];
  return TOLERANCE + (pa.recorder || pb.recorder ? DRIFT_PER_SEC * Math.max(pa.length, pb.length) : 0);
}

// Сводим сдвиги пар в положения кусков. Связи берутся от самых подтверждённых; связь, которая противоречит
// уже собранному, сравнивается со слабейшим звеном пути, с которым спорит, — проигравший отбрасывается.
// Противоречит не только звук звуку, но и звук часам: часы одной камеры между её клипами не прыгают на минуты
// (clockBreak). Оба вида противоречий решаются здесь же, по кругу, пока собранное не согласно ни с тем, ни с другим:
// сначала звук со звуком (их решает вес связей), потом с часами — по уже согласованным между собой связям.
type ClockDrop = { edge: Edge; piece: number; gap: number };
function solve(nodes: number[], edges: Edge[], pieces: Piece[]): { pos: Map<number, number>; used: Edge[]; dropped: Edge[]; clockDropped: ClockDrop[] } {
  const dropped = new Set<Edge>();
  const clockDropped: ClockDrop[] = [];
  let result = { pos: new Map<number, number>(), used: [] as Edge[] };
  for (let round = 0; round < 60; round++) {
    const parent = new Map<number, number>(nodes.map((n) => [n, n]));
    const offset = new Map<number, number>(nodes.map((n) => [n, 0])); // положение узла относительно его корня
    const find = (x: number): number => {
      let r = x;
      let off = 0;
      while (parent.get(r) !== r) {
        off += offset.get(r)!;
        r = parent.get(r)!;
      }
      // сжатие пути
      let y = x;
      let acc = off;
      while (parent.get(y) !== r) {
        const next = parent.get(y)!;
        const o = offset.get(y)!;
        parent.set(y, r);
        offset.set(y, acc);
        acc -= o;
        y = next;
      }
      return r;
    };
    const posInRoot = (x: number) => {
      find(x);
      return parent.get(x) === x ? 0 : offset.get(x)!;
    };
    const tree: Edge[] = [];
    const conflicts: Edge[] = [];
    const sorted = edges.filter((e) => !dropped.has(e)).sort((x, y) => (y.hard ? 1 : 0) - (x.hard ? 1 : 0) || y.weight - x.weight);
    const consistent: Edge[] = [];
    for (const e of sorted) {
      const ra = find(e.a);
      const rb = find(e.b);
      if (ra !== rb) {
        // b = a + d → корень rb кладём относительно ra
        const pa = posInRoot(e.a);
        const pb = posInRoot(e.b);
        parent.set(rb, ra);
        offset.set(rb, pa + e.d - pb);
        tree.push(e);
      } else if (Math.abs(posInRoot(e.b) - posInRoot(e.a) - e.d) <= tolerance(e, pieces)) {
        consistent.push(e);
      } else {
        conflicts.push(e);
      }
    }
    const pos = new Map<number, number>(nodes.map((n) => [n, posInRoot(n)]));
    result = { pos, used: [...tree, ...consistent] };
    if (!conflicts.length) {
      const bad = clockBreak(nodes, result.used, pos, pieces);
      if (bad) {
        dropped.add(bad.edge);
        clockDropped.push(bad);
        continue;
      }
      const lone = cameraCompanies(nodes, result.used, pos, pieces);
      if (!lone.length) break;
      for (const x of lone) {
        dropped.add(x.edge);
        clockDropped.push(x);
      }
      continue;
    }
    // Самое сильное противоречие: со слабейшим звеном пути по дереву между его концами.
    const c = conflicts[0];
    const adj = new Map<number, Edge[]>();
    for (const e of tree) {
      adj.set(e.a, [...(adj.get(e.a) ?? []), e]);
      adj.set(e.b, [...(adj.get(e.b) ?? []), e]);
    }
    const prev = new Map<number, Edge>();
    const queue = [c.a];
    const seen = new Set([c.a]);
    while (queue.length) {
      const x = queue.shift()!;
      if (x === c.b) break;
      for (const e of adj.get(x) ?? []) {
        const y = e.a === x ? e.b : e.a;
        if (seen.has(y)) continue;
        seen.add(y);
        prev.set(y, e);
        queue.push(y);
      }
    }
    const path: Edge[] = [];
    for (let x = c.b; x !== c.a && prev.has(x);) {
      const e = prev.get(x)!;
      path.push(e);
      x = e.a === x ? e.b : e.a;
    }
    const weakest = path.filter((e) => !e.hard).sort((x, y) => x.weight - y.weight)[0];
    if (!c.hard && (!weakest || c.weight <= weakest.weight)) dropped.add(c);
    else dropped.add(weakest);
  }
  // Уточнение по всем согласным связям: каждое положение — средневзвешенное по соседям (жёсткие связи не двигаются).
  const used = result.used;
  const pos = result.pos;
  for (let iter = 0; iter < 50; iter++) {
    let moved = 0;
    for (const n of nodes) {
      let sw = 0;
      let s = 0;
      for (const e of used) {
        if (e.a !== n && e.b !== n) continue;
        const w = e.hard ? 1e6 : e.weight;
        s += w * (e.a === n ? pos.get(e.b)! - e.d : pos.get(e.a)! + e.d);
        sw += w;
      }
      if (!sw) continue;
      const v = s / sw;
      moved = Math.max(moved, Math.abs(v - pos.get(n)!));
      pos.set(n, v);
    }
    if (moved < 1e-5) break;
  }
  return { pos, used, dropped: [...dropped], clockDropped };
}

// Время суток для группы, сведённой по звуку. Каждое устройство своими часами предлагает, где стоит группа.
// Часы бывают сбиты, поэтому не усредняем всех подряд: берём самую весомую компанию устройств, чьи
// предложения согласны в пределах точности часов (1,5 с, с датой файла — 3,5 с), и её середину; если в ней
// есть тайм-код по часам — его, он точнее секунды. Когда согласных нет (у каждого свои часы), — компанию тех,
// кто расходится на минуты, а не на часы и сутки, и часы средней из них. Ответ не зависит от порядка дорожек.
// Вес устройства делится на число его кусков — камера с полсотней клипов не перевешивает остальных.
export function agreeingClocks(votes: { device: string; v: number; weak: boolean; exact?: boolean }[]): number {
  if (!votes.length) return 0;
  const perDevice = new Map<string, number>();
  for (const x of votes) perDevice.set(x.device, (perDevice.get(x.device) ?? 0) + 1);
  const w = (x: { device: string; weak: boolean }) => (x.weak ? 1 : 3) / perDevice.get(x.device)!;
  const mid = (group: typeof votes) => weightedMedian(group.map((y) => ({ v: y.v, w: w(y) })));
  const strongest = (near: (x: (typeof votes)[number], y: (typeof votes)[number]) => boolean, apart: number) => {
    const groups = votes.map((x) => {
      const group = votes.filter((y) => near(x, y));
      return { group, w: group.reduce((s, y) => s + w(y), 0), devices: new Set(group.map((y) => y.device)).size, at: mid(group) };
    }).sort((a, b) => b.w - a.w || b.devices - a.devices || b.at - a.at);
    const top = groups[0];
    // Другая компания того же веса стоит отдельно — согласия нет.
    const rival = groups.some((g) => Math.abs(g.w - top.w) <= 1e-9 && g.devices === top.devices && Math.abs(g.at - top.at) > apart);
    return { top, rival };
  };
  const tight = strongest((x, y) => Math.abs(y.v - x.v) <= (x.weak || y.weak ? 3.5 : 1.5), 1.5);
  if (!tight.rival) {
    const precise = tight.top.group.filter((y) => y.exact);
    return mid(precise.length ? precise : tight.top.group);
  }
  // Середина без усреднения — часы одного из устройств: среднее двух сбитых часов не верно ни для кого.
  let group = [...strongest((x, y) => Math.abs(y.v - x.v) <= LOOSE_CLOCKS, LOOSE_CLOCKS).top.group].sort((a, b) => a.v - b.v);
  // Одиночка дальше половины окна от середины компании — часы, ушедшие сильнее остальных, — середину не сдвигает,
  // если без него в компании остаются хотя бы два устройства (на матче пользователя A6700 с часами на 8,5 минуты позади,
  // найденная по звуку, перетягивала время суток всей съёмки на 2 минуты).
  const center = mid(group);
  const close = group.filter((y) => Math.abs(y.v - center) <= LOOSE_CLOCKS / 2);
  if (close.length < group.length && new Set(close.map((y) => y.device)).size >= 2) group = close;
  const total = group.reduce((s, y) => s + w(y), 0);
  let acc = 0;
  return group.find((y) => (acc += w(y)) >= total / 2 - 1e-9)!.v;
}

// Связные группы кусков по использованным связям.
// Часы одной камеры между её клипами не прыгают на минуты: сбитые часы ошибаются одинаково весь день. Кусок, который
// звук увёл от остальных кусков своей камеры на минуты против её часов, привязан ложной связью — повтор одного и того же
// звука (заставка, ролик, джингл) через час даёт совпадение не хуже настоящего. На лекции пользователя две такие связи
// разнесли клипы камеры на 57 минут поверх других её клипов. Ищем такой кусок и на пути к согласным кускам его камеры
// снимаем связь, которая сильнее всех спорит с часами, — остальные связи пути с часами сходятся.
// Часы берём только настоящие (не дату файла), кусок сравниваем с большинством своей камеры в той же группе;
// допуск — пять минут и длина кусков (телефон пишет время конца записи).
const CLOCK_JUMP = LOOSE_CLOCKS / 2;
function clockBreak(nodes: number[], used: Edge[], pos: Map<number, number>, pieces: Piece[]): { edge: Edge; piece: number; gap: number } | null {
  const clocked = (p: Piece) => p.trust === 'clock' && !p.fileClock;
  const adj = new Map<number, Edge[]>();
  for (const e of used) {
    adj.set(e.a, [...(adj.get(e.a) ?? []), e]);
    adj.set(e.b, [...(adj.get(e.b) ?? []), e]);
  }
  for (const comp of components(nodes, used)) {
    if (comp.length < 3) continue;
    // Ошибка часов каждого устройства в группе — по большинству его кусков.
    const err = (p: Piece) => p.prior - pos.get(p.id)!;
    const offset = new Map<string, number>();
    const byCamera = new Map<string, Piece[]>();
    for (const n of comp) {
      const p = pieces[n];
      if (clocked(p)) byCamera.set(p.cameraId, [...(byCamera.get(p.cameraId) ?? []), p]);
    }
    for (const [cam, ps] of byCamera) if (ps.length >= 3) offset.set(cam, median(ps.map(err)));
    const outliers: { p: Piece; gap: number }[] = [];
    for (const [cam, ps] of byCamera) {
      if (!offset.has(cam)) continue;
      const mid = offset.get(cam)!;
      const agree = ps.filter((p) => Math.abs(err(p) - mid) <= CLOCK_JUMP);
      if (agree.length < 2 || agree.length * 2 <= ps.length) continue;
      for (const p of ps) {
        const gap = Math.abs(err(p) - mid);
        if (gap > CLOCK_JUMP + p.length + Math.max(...agree.map((q) => q.length))) outliers.push({ p, gap });
      }
    }
    outliers.sort((x, y) => y.gap - x.gap || x.p.id - y.p.id);
    for (const { p, gap } of outliers) {
      // Кратчайший путь по связям до ближайшего согласного куска той же камеры.
      const mid = offset.get(p.cameraId)!;
      const target = (n: number) => pieces[n].cameraId === p.cameraId && clocked(pieces[n]) && Math.abs(err(pieces[n]) - mid) <= CLOCK_JUMP;
      const prev = new Map<number, Edge>();
      const queue = [p.id];
      const seen = new Set([p.id]);
      let end: number | null = null;
      while (queue.length && end === null) {
        const x = queue.shift()!;
        for (const e of adj.get(x) ?? []) {
          const y = e.a === x ? e.b : e.a;
          if (seen.has(y)) continue;
          seen.add(y);
          prev.set(y, e);
          if (target(y)) {
            end = y;
            break;
          }
          queue.push(y);
        }
      }
      if (end === null) continue;
      // Насколько связь спорит с часами своих концов (с поправкой на ошибку часов их устройств).
      const clash = (e: Edge) => {
        const pa = pieces[e.a];
        const pb = pieces[e.b];
        const oa = offset.get(pa.cameraId);
        const ob = offset.get(pb.cameraId);
        if (oa === undefined || ob === undefined || !clocked(pa) || !clocked(pb)) return null;
        return Math.abs(e.d - (pb.prior - ob - (pa.prior - oa)));
      };
      // Связь, явно спорящая с часами, — она; если часы концов проверить нельзя (у устройства мало кусков), — самая
      // слабая из непроверяемых. Связи, сошедшиеся с часами, не трогаем.
      let worst: Edge | null = null;
      let weakest: Edge | null = null;
      for (let x = end; x !== p.id;) {
        const e = prev.get(x)!;
        const c = clash(e);
        if (!e.hard && c !== null && c > CLOCK_JUMP && (!worst || c > clash(worst)!)) worst = e;
        if (!e.hard && c === null && (!weakest || e.weight < weakest.weight)) weakest = e;
        x = e.a === x ? e.b : e.a;
      }
      if (worst ?? weakest) return { edge: (worst ?? weakest)!, piece: p.id, gap };
    }
  }
  return null;
}

// Камера, чьи куски звук развёл по ошибке часов на секунды (меньше, чем ловит clockBreak). Часы камеры между клипами
// не прыгают: её куски ошибаются одинаково, с точностью до секунды. Компания кусков с другой ошибкой — либо правда
// (часы перевели), либо ложная связь: короткий клип совпал с длинной записью не там (повтор звука). Слабую компанию,
// подтверждённую одним устройством, снимаем сразу. Но повтор могут слышать все устройства, поэтому остальные компании
// дополнительно проверяются очно: место по звуку против места по часам на тех же записях. Если повтор одинаково хорош
// в обоих местах, звук не доказывает перевод часов — связи снимаются. Если звук явно лучше именно на своём месте и ни
// одна запись не выбирает часы, настоящий перевод сохраняется. Это работает и для съёмки двумя устройствами.
// На повторе отчёта тестера 33-секундный клип CAM1 встал по коротким окнам с Zoom на 61 с мимо, вошёл в главную группу
// и через «ошибку часов камеры» увёл за собой 29 клипов без общего звука — без пометки. Связи ложной компании снимаются
// здесь, при сборке: её куски потом ищутся у своих часов (второй проход) или помечаются, и ложная ошибка не расходится
// к соседям. Только камеры с настоящими часами (не тайм-код, не дата файла); рекордеры — своим путём.
// Ошибка часов куска — по его клипам, с весом длины: кусок, склеенный встык поверх паузы, иначе получил бы ошибку
// своего первого клипа, а место — по звуку длинного второго (на тесте 3 так выходило 2,9 с вместо 1,3).
function cameraCompanies(nodes: number[], used: Edge[], pos: Map<number, number>, pieces: Piece[]): ClockDrop[] {
  const errOf = (p: Piece) => {
    const xs = p.members.map((m) => ({ v: pos.get(p.id)! + m.at - m.p.start, w: Math.max(0.1, m.clip.recordedSec) })).sort((a, b) => a.v - b.v);
    const total = xs.reduce((n, x) => n + x.w, 0);
    let acc = 0;
    return xs.find((x) => (acc += x.w) >= total / 2)!.v;
  };
  for (const comp of components(nodes, used)) {
    const byCamera = new Map<string, Piece[]>();
    for (const n of comp) {
      const p = pieces[n];
      if (p.trust === 'clock' && p.clockOnly && !p.fileClock && !p.recorder) byCamera.set(p.cameraId, [...(byCamera.get(p.cameraId) ?? []), p]);
    }
    for (const [cam, ps] of byCamera) {
      if (ps.length < 2) continue;
      const crossing = (ids: Set<number>) => used.filter((e) => !e.hard && ids.has(e.a) !== ids.has(e.b));
      const external = (ids: Set<number>) => crossing(ids).filter((e) => pieces[ids.has(e.a) ? e.b : e.a].cameraId !== cam);
      const supportOf = (ids: Set<number>) => new Set(external(ids).map((e) => pieces[ids.has(e.a) ? e.b : e.a].cameraId));
      const end = endOfRecording(ps.map((p) => ({ at: p.prior, c: errOf(p), len: soloLength(p) })));
      const errFor = (p: Piece) => (end !== null && soloLength(p) !== null ? errOf(p) + soloLength(p)! : errOf(p));
      const verdict = clockCompanies(ps.map((p) => ({ id: p.id, err: errFor(p), length: p.length })), supportOf);
      if (!verdict) continue;
      const disputed = verdict.disputed[0];
      if (disputed) {
        const first = [...disputed.ids][0];
        return external(disputed.ids).map((edge) => ({ edge, piece: first, gap: disputed.gap }));
      }
      const mainErr = median(ps.filter((p) => verdict.main.has(p.id)).map(errFor));
      for (const company of verdict.accepted) {
        const edges = external(company.ids);
        const checks = edges.map((edge) => {
          const id = company.ids.has(edge.a) ? edge.a : edge.b;
          const p = pieces[id];
          const clockPos = pos.get(id)! + mainErr - errFor(p);
          const soundD = pos.get(edge.b)! - pos.get(edge.a)!;
          const clockD = id === edge.a ? pos.get(edge.b)! - clockPos : clockPos - pos.get(edge.a)!;
          return { edge, h: headToHead(pieces[edge.a], pieces[edge.b], soundD, clockD) };
        });
        const clock = checks.filter((x) => x.h.winner === 2).length;
        if (DEBUG) for (const x of checks) console.log(`  очная проверка часов ${cam}#${company.ids.has(x.edge.a) ? x.edge.a : x.edge.b}: звук/часы ${x.h.winner === 1 ? 'звук' : x.h.winner === 2 ? 'часы' : 'не различить'}, t=${x.h.t.toFixed(1)}, явных ${x.h.clear1}:${x.h.clear2}, сильный путь ${x.edge.strong ? 'да' : 'нет'}`);
        // Даже если очная проверка склонилась к звуку, слабая связь не доказывает перевод часов:
        // у повтора место по часам хуже просто потому, что там совсем нет этого звука.
        if (checks.some((x) => x.edge.strong && x.h.winner === 1) && clock === 0) continue;
        const first = [...company.ids][0];
        return edges.map((edge) => ({ edge, piece: first, gap: company.gap }));
      }
    }
  }
  return [];
}

function components(nodes: number[], edges: Edge[]): number[][] {
  const adj = new Map<number, number[]>(nodes.map((n) => [n, []]));
  for (const e of edges) {
    adj.get(e.a)?.push(e.b);
    adj.get(e.b)?.push(e.a);
  }
  const seen = new Set<number>();
  const out: number[][] = [];
  for (const n of nodes) {
    if (seen.has(n)) continue;
    const comp: number[] = [];
    const stack = [n];
    seen.add(n);
    while (stack.length) {
      const x = stack.pop()!;
      comp.push(x);
      for (const y of adj.get(x) ?? []) if (!seen.has(y)) {
        seen.add(y);
        stack.push(y);
      }
    }
    out.push(comp);
  }
  return out;
}

// Член куска, который звучит в момент u (секунды от начала куска).
// Совпадения могут относиться к одному и тому же событию на нескольких дорожках.
function evidence(confirmed: number): string {
  if (confirmed >= 3) return `Совпадений звука при сверке — ${confirmed}.`;
  if (confirmed > 0) return `Звук совпал лишь в ${pluralRu(confirmed, 'месте', 'местах', 'местах')} — этого мало, чтобы исключить случайность.`;
  return 'Место найдено по звуку всей записи целиком.';
}

function memberAt(p: Piece, u: number, len: number): Member | null {
  return p.members.find((m) => hasAudio(m.clip) && u >= m.at - 1e-6 && u + len <= m.at + m.clip.durationSec + 1e-6) ?? null;
}

// Компании записей одного рекордера по ошибке часов (err — место по звуку минус место по часам). Соседние по ошибке
// записи ближе CLOCK_COMPANY — одна компания. Главная — подтверждённая звуком наибольшим числом других устройств, при
// равенстве — самая длинная. Остальные компании, подтверждённые меньше чем SUPPORT_DEVICES устройствами и меньшим их
// числом, чем главная, — спорные.
// null — компания одна, спорить не о чем.
export function clockCompanies(items: { id: number; err: number; length: number }[], supportOf: (ids: Set<number>) => Set<string>): { main: Set<number>; disputed: { ids: Set<number>; gap: number; via: string[] }[]; accepted: { ids: Set<number>; gap: number }[] } | null {
  const s = [...items].sort((a, b) => a.err - b.err);
  if (s.length < 2) return null;
  const groups: (typeof s)[] = [[s[0]]];
  for (let i = 1; i < s.length; i++) {
    if (s[i].err - s[i - 1].err > CLOCK_COMPANY) groups.push([]);
    groups[groups.length - 1].push(s[i]);
  }
  if (groups.length < 2) return null;
  const rated = groups.map((g) => {
    const ids = new Set(g.map((x) => x.id));
    return { ids, support: supportOf(ids), length: g.reduce((n, x) => n + x.length, 0), err: median(g.map((x) => x.err)) };
  });
  const main = [...rated].sort((x, y) => y.support.size - x.support.size || y.length - x.length)[0];
  // Спорна компания, которую подтвердило меньше устройств, чем главную, и меньше двух. Когда в съёмке одна камера и
  // рекордер, обе компании подтверждает одна камера — каждый файл совпал с ней сам, и звуку тут верить, а не часам.
  const disputed = rated.filter((c) => c !== main && c.support.size < SUPPORT_DEVICES && c.support.size < main.support.size).map((c) => ({ ids: c.ids, gap: Math.abs(c.err - main.err), via: [...c.support] }));
  const accepted = rated.filter((c) => c !== main && !disputed.some((d) => d.ids === c.ids)).map((c) => ({ ids: c.ids, gap: Math.abs(c.err - main.err) }));
  return { main: main.ids, disputed, accepted };
}

export async function alignByAudio(cameras: Camera[], coarse: SyncResult, audio: AudioFetch & { whole?: (clip: ClipMeta) => Promise<AudioPiece | null> }, opts: AudioOptions): Promise<AudioSyncResult> {
  let pieces = buildPieces(cameras, coarse, opts);
  const issues: Issue[] = [];
  const lines: string[] = [];
  const log: Log = (line) => {
    lines.push(line);
    if (DEBUG) console.log(line);
  };
  const nameOf = (id: string) => cameras.find((c) => c.id === id)?.name ?? '';
  const whole = audio.whole ?? ((c: ClipMeta) => audio.features(c, 0, c.durationSec));

  // Ход работы: чтение звука, сравнение пар, точная сверка. Оценка оставшегося только уменьшается.
  const audiblePieces = (items: Piece[]) => items.filter((p) => opts.isEnabled(p.cameraId) && p.members.some((m) => hasAudio(m.clip)));
  let audible = audiblePieces(pieces);
  const clipsToRead = audible.flatMap((p) => p.members.filter((m) => hasAudio(m.clip)));
  let done = 0;
  const maxPairs = (audible.length * (audible.length - 1)) / 2;
  let left = (audio.spectral ? 3 : 2) * clipsToRead.length + maxPairs + audible.length * 2;
  const tick = (n = 1) => {
    done += n;
    left = Math.max(0, left - n);
    opts.onProgress?.(done, done + left);
  };

  const abortedResult = (): AudioSyncResult => ({
    cameras: cameras.map((c) => ({ cameraId: c.id, status: 'no-overlap', model: null, correction: null, steps: [], anchors: [] })),
    corrections: {},
    issues: [],
    log: lines,
  });

  // 1. Отпечаток каждого куска по всей длине.
  // Чередуем разные диски при запуске. Порядок клипов в самом расчёте
  // остаётся исходным, даже если чтения завершились в другом порядке.
  const counts = new Map<string, number>();
  const order = clipsToRead.map((m, i) => {
    const disk = opts.readOrder?.(m.clip) ?? '';
    const rank = counts.get(disk) ?? 0;
    counts.set(disk, rank + 1);
    return { m, i, rank };
  });
  if (counts.size > 1) order.sort((a, b) => a.rank - b.rank);
  let loaded = 0;
  opts.onPhase?.('reading', 0, order.length);
  const read = await pool(order, 3, async ({ m, i }) => {
    if (opts.shouldAbort?.()) return { m, i, piece: null };
    const piece = await whole(m.clip);
    opts.onPhase?.('reading', ++loaded, order.length);
    tick();
    return { m, i, piece };
  });
  if (counts.size > 1) read.sort((a, b) => a.i - b.i);
  if (opts.shouldAbort?.()) return abortedResult();
  const got = new Map(read.map((r) => [r.m.clip.id, r.piece]));
  const channelPairs = numericChannels(cameras, got);
  if (channelPairs.length) {
    cameras = withChannelPairs(cameras, channelPairs);
    coarse = runSync(cameras);
    pieces = buildPieces(cameras, coarse, opts);
    audible = audiblePieces(pieces);
    for (const [a, b] of channelPairs) log(`Общее начало каналов подтверждено звуком: ${a}, ${b}`);
  }
  const unreadable = new Set(read.filter((r) => !r.piece).map((r) => r.m.clip.id));
  for (const p of pieces) {
    log(`кусок ${p.cameraId}#${p.id}: ${p.members.length} клип(ов), ${p.length.toFixed(1)} с, доверие ${p.trust}${p.recorder ? ', только звук' : ''}: ${p.members.map((m) => `${m.clip.name}@${m.at.toFixed(2)}`).join(', ')}`);
  }
  for (const p of audible) {
    const frames = Math.max(1, Math.ceil(p.length * RATE) + 1);
    const data = new Float32Array(frames * 12);
    const withAlt = p.members.some((m) => got.get(m.clip.id)?.alt);
    const altData = withAlt ? new Float32Array(frames * 12) : null;
    const altChannel = new Map<string, number>();
    let any = false;
    for (const m of p.members) {
      const a = got.get(m.clip.id);
      if (!a) continue;
      p.peakDb = Math.max(p.peakDb, a.peakDb);
      p.channel.set(m.clip.id, a.channel);
      altChannel.set(m.clip.id, a.alt?.channel ?? a.channel);
      if (a.peakDb < SILENCE_DB) continue;
      const at = Math.max(0, Math.round(m.at * RATE));
      const n = Math.min(a.feat.frames, frames - at);
      if (n > 0) data.set(a.feat.data.subarray(0, n * a.feat.bands), at * a.feat.bands);
      if (altData) {
        const f = a.alt?.feat ?? a.feat;
        const k = Math.min(f.frames, frames - at);
        if (k > 0) altData.set(f.data.subarray(0, k * f.bands), at * f.bands);
      }
      any = true;
    }
    if (any) {
      p.feat = { frames, bands: 12, data };
      p.coarse = poolFeatures(p.feat, POOL);
      if (altData) {
        const feat = { frames, bands: 12, data: altData };
        p.alt = { feat, coarse: poolFeatures(feat, POOL), channel: altChannel };
      }
    }
  }

  // 2. Пары: каждый кусок с каждым, кроме кусков одной камеры (одна камера не снимает два клипа сразу).
  const live = audible.filter((p) => p.feat);
  const countByCamera = new Map<string, number>();
  for (const p of live) countByCamera.set(p.cameraId, (countByCamera.get(p.cameraId) ?? 0) + 1);
  const comparisons = (live.length ** 2 - [...countByCamera.values()].reduce((s, n) => s + n ** 2, 0)) / 2;
  // После чтения известны реальные пары. Не отправляем события прогресса
  // для пропусков внутри камеры и фрагментов без пригодного звука.
  left -= maxPairs - comparisons;
  const riskLimit = pairRiskLimit(comparisons);
  log(`бюджет случайных слабых связей: пар ${comparisons}, порог пары ${riskLimit.toExponential(2)}, ожидаемых ложных не более ${(comparisons * riskLimit).toFixed(2)}`);
  const edges: Edge[] = [];
  const borderlineEdges: { edge: Edge; risk: number }[] = [];
  const ambiguousOf = new Set<number>();
  const triedOf = new Set<number>();
  const xcorrCache = createXcorrCache();
  let compared = 0;
  opts.onPhase?.('pairs', 0, comparisons);
  let lastYield = Date.now();
  try {
    for (let i = 0; i < live.length; i++) {
      for (let j = i + 1; j < live.length; j++) {
        if (opts.shouldAbort?.()) return abortedResult();
        if (Date.now() - lastYield >= 25) {
          await new Promise<void>((r) => setTimeout(r, 0));
          await opts.waitIfPaused?.();
          lastYield = Date.now();
          if (opts.shouldAbort?.()) return abortedResult();
        }
        const a = live[i];
        const b = live[j];
        if (a.cameraId === b.cameraId) continue;
        tick();
        triedOf.add(a.id);
        triedOf.add(b.id);
        const r = measureWithAlt(a, b, log, riskLimit, xcorrCache);
        opts.onPhase?.('pairs', ++compared, comparisons);
        if (r.edge) edges.push(r.edge);
        else if (r.borderline) borderlineEdges.push(r.borderline);
        if (r.ambiguous) {
          ambiguousOf.add(a.id);
          ambiguousOf.add(b.id);
        }
      }
    }
  } finally {
    xcorrCache.clear();
  }

  // Жёсткие связи: куски с контрольным кадром и тайм-кодом, отмеченным точным, держат свои места по часам.
  const anchors = pieces.filter((p) => p.trust === 'anchor');
  for (let i = 1; i < anchors.length; i++) {
    edges.push({ a: anchors[0].id, b: anchors[i].id, d: anchors[i].prior - anchors[0].prior, weight: Infinity, support: 0, tested: 0, checks: [], fine: false, fineConfidence: 0, slope: 0, mid: 0, span: 0, hard: true });
  }

  const fineMeasureEdge = async (e: Edge) => {
    if (e.hard) return;
    const a = pieces[e.a];
    const b = pieces[e.b];
    const best = e.checks.filter((c) => c.agree).sort((x, y) => y.score - x.score).slice(0, FINE_WINDOWS);
    const fineDs: { d: number; conf: number }[] = [];
    for (const c of best) {
      const u = c.at + (WIN - FINE_LEN) / 2;
      const ma = memberAt(a, u, FINE_LEN);
      const mb = memberAt(b, u - c.local - FINE_RANGE, FINE_LEN + 2 * FINE_RANGE);
      if (!ma || !mb) continue;
      const [x, y] = await Promise.all([
        audio.samples(ma.clip, u - ma.at, FINE_LEN, ((e.alt?.[0] && a.alt?.channel) || a.channel).get(ma.clip.id) ?? 0),
        audio.samples(mb.clip, u - c.local - FINE_RANGE - mb.at, FINE_LEN + 2 * FINE_RANGE, ((e.alt?.[1] && b.alt?.channel) || b.channel).get(mb.clip.id) ?? 0),
      ]);
      if (!x || !y || x.length < FINE_SR * 0.5) continue;
      const off = Math.round(FINE_RANGE * FINE_SR);
      const g = gccPhat(x, y, FINE_SR, off, off);
      // x[0] — момент u куска a, совпадает с y[off + lag] — моментом u − local − range + (off + lag)/sr куска b.
      // Точка по волне относится к своему месту записи; с учётом хода часов переносим её в середину общей части.
      if (g && g.confidence >= FINE_CONFIDENCE && Math.abs(g.lag) < off) fineDs.push({ d: c.local - g.lag / FINE_SR + e.slope * (e.mid - (u + FINE_LEN / 2)), conf: g.confidence });
    }
    log(`точно ${a.cameraId} — ${b.cameraId}: грубо ${e.d.toFixed(3)}, по волне ${fineDs.map((f) => `${f.d.toFixed(3)} (${f.conf.toFixed(0)})`).join(', ') || 'нет'}`);
    if (fineDs.length) {
      e.d = median(fineDs.map((f) => f.d));
      e.fine = true;
      e.fineConfidence = median(fineDs.map((f) => f.conf));
    }
  };

  // Общий тайм-код. Если звук совпал с тайм-кодами двух устройств до 0,1 с, тайм-код у них общий
  // (от одного генератора) — он точнее звука: дальняя камера слышит сцену позже на путь звука.
  // Такая пара стоит по тайм-коду. Тайм-коды, которые со звуком не сошлись, — просто часы, решает звук.
  const applySharedTc = (e: Edge) => {
    const a = pieces[e.a];
    const b = pieces[e.b];
    if (e.hard || !a.exact || !b.exact) return;
    const byTc = b.prior - a.prior;
    if (Math.abs(e.d - byTc) > SHARED_TC) return;
    log(`общий тайм-код ${a.cameraId}#${a.id} — ${b.cameraId}#${b.id}: по звуку ${e.d.toFixed(3)}, по тайм-коду ${byTc.toFixed(3)}`);
    e.sound = e.d;
    e.d = byTc;
    e.hard = true;
  };

  // 5 (до сборки). Точная сверка по волне для каждой найденной пары.
  // Распределяем прежний вес этапа по мере проверки связей. На длинных
  // записях эта работа занимает минуты, обновления нужны уже во время сверки.
  let fineDone = 0;
  opts.onPhase?.('wave', 0, edges.length);
  for (const [i, e] of edges.entries()) {
    await fineMeasureEdge(e);
    opts.onPhase?.('wave', i + 1, edges.length);
    const next = Math.floor(((i + 1) * audible.length) / edges.length);
    if (next > fineDone) tick(next - fineDone);
    fineDone = next;
  }
  if (!edges.length) tick(audible.length);
  opts.onPhase?.('layout');
  for (const e of edges) applySharedTc(e);

  // 3. Сборка. Вынесено в функцию, чтобы после добавления пограничных связей, подтверждённых часами, пересобрать группы начисто.
  const placeGroups = (currentEdges: Edge[]) => {
    const { pos, used, dropped, clockDropped } = solve(nodes, currentEdges, pieces);
    const comps = components(nodes, used);
    const logs: string[] = [];
    const byClock = new Set(clockDropped.map((x) => x.edge));
    for (const x of clockDropped) logs.push(`отброшено — против часов камеры: ${pieces[x.edge.a].cameraId}#${x.edge.a} — ${pieces[x.edge.b].cameraId}#${x.edge.b}, ${x.edge.d.toFixed(3)} с (совпало ${x.edge.support}); уводило ${pieces[x.piece].cameraId}#${x.piece} от её же клипов на ${x.gap.toFixed(0)} с`);
    for (const e of dropped) if (!e.hard && !byClock.has(e)) logs.push(`отброшено как противоречие: ${pieces[e.a].cameraId}#${e.a} — ${pieces[e.b].cameraId}#${e.b}, ${e.d.toFixed(3)} с (совпало ${e.support})`);
    logs.push(`группы: ${comps.map((c) => c.map((n) => `${pieces[n].cameraId}#${n}`).join(' + ')).join(' | ')}`);

    // 4. Где стоит каждая группа. Первой — главная: с жёсткой опорой, а без неё — с наибольшим числом устройств.
    // Её время — по опоре, иначе по часам согласных о дате. Следующая группа встаёт так, чтобы часы устройств,
    // уже поставленных в прежних группах, ошибались так же, как там: ошибка часов устройства одна на весь день.
    // Иначе её место решат часы другого устройства, и половины съёмки разъедутся на их расхождение.
    const placed = new Map<number, number>(); // начало куска на таймлинии
    const rank = (comp: number[]) => [
      comp.some((n) => pieces[n].trust === 'anchor') ? 1 : 0,
      new Set(comp.map((n) => pieces[n].cameraId)).size,
      comp.reduce((s, n) => s + pieces[n].length, 0),
    ];
    const ordered = [...comps].sort((x, y) => {
      const a = rank(x);
      const b = rank(y);
      return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
    });
    const errorsAt = (cameraId: string): ClockError[] => pieces.filter((p) => p.cameraId === cameraId && placed.has(p.id) && !p.fileClock).map((p) => ({ at: p.prior, c: placed.get(p.id)! - p.prior, len: soloLength(p) }));
    const pending: number[][] = []; // группы, вставшие по часам, — для моста
    for (const comp of ordered) {
      const ps = comp.map((n) => pieces[n]);
      const hard = ps.filter((p) => p.trust === 'anchor');
      const voters = hard.length ? hard : ps.filter((p) => p.trust === 'clock' || p.trust === 'weak');
      const known = ps.filter((p) => !p.fileClock && errorsAt(p.cameraId).length);
      let shift: number;
      if (hard.length) {
        shift = median(hard.map((p) => p.prior - pos.get(p.id)!));
      } else if (known.length) {
        const guesses = known.map((p) => ({
          device: p.cameraId,
          v: p.prior + expectedCorrection(errorsAt(p.cameraId), p) - pos.get(p.id)!,
          weak: p.trust === 'weak' || (p.recorder && !p.exact),
          exact: p.exact,
        }));
        // Не усредняем расходящиеся часы разных устройств (например, камеру и скачок BWF рекордера): берём согласие.
        shift = agreeingClocks(guesses);
        logs.push(`время группы — по ошибке часов её устройств в других группах: ${known.map((p, i) => `${p.cameraId}#${p.id} ${(guesses[i].v - shift).toFixed(2)} с`).join(', ')}`);
      } else if (voters.length) {
        shift = agreeingClocks(voters.map((p) => ({ device: p.cameraId, v: p.prior - pos.get(p.id)!, weak: p.trust === 'weak', exact: p.exact })));
        logs.push(`время группы — по часам: ${voters.map((p) => `${p.cameraId}#${p.id} ${(p.prior - pos.get(p.id)! - shift).toFixed(2)} с`).join(', ')}`);
      } else if (comp.length > 1 || triedOf.has(comp[0])) {
        // Группа только из устройств с неверной датой: кладём в начало съёмки.
        shift = sessionStart - Math.min(...comp.map((n) => pos.get(n)!));
      } else {
        continue;
      }
      if (comp !== ordered[0] && !hard.length && comp.length > 1) pending.push(comp);
      for (const n of comp) if (comp.length > 1 || pieces[n].trust === 'anchor') placed.set(n, pos.get(n)! + shift);
    }
    return { pos, used, dropped, comps, ordered, placed, pending, logs };
  };

  const nodes = live.map((p) => p.id);
  for (const p of anchors) if (!nodes.includes(p.id)) nodes.push(p.id);
  const trustedStarts = pieces.filter((p) => p.trust !== 'none').map((p) => p.prior);
  const sessionStart = trustedStarts.length ? Math.min(...trustedStarts) : coarse.start;

  let state = placeGroups(edges);
  if (borderlineEdges.length) {
    // Пограничные слабые связи (выше порога Бонферрони, но в рамках 1e-4) не могли быть приняты вслепую на длинной
    // съёмке; если часы камеры (определённые по надёжной главной группе) предсказывают этот же сдвиг в ±[5..30] с,
    // пространство поиска сужается в сотни раз — такая пара принимается и проходит точную волновую сверку.
    const initialTrusted = new Set<number>([...(state.ordered[0] ?? []), ...anchors.map((p) => p.id)]);
    const initialErrorsOf = (cameraId: string): ClockError[] =>
      pieces
        .filter((p) => p.cameraId === cameraId && initialTrusted.has(p.id) && state.placed.has(p.id) && !p.fileClock)
        .map((p) => ({ at: p.prior, c: state.placed.get(p.id)! - p.prior, len: soloLength(p) }));
    const clockEstimate = (p: Piece): { pos: number; tol: number } | null => {
      if (initialTrusted.has(p.id) && state.placed.has(p.id)) return { pos: state.placed.get(p.id)!, tol: 0 };
      if (p.fileClock || p.trust === 'none' || (p.recorder && !p.exact)) return null;
      const errs = initialErrorsOf(p.cameraId);
      if (!errs.length) return null;
      const cs = errs.map((x) => x.c);
      return {
        pos: p.prior + expectedCorrection(errs, p),
        tol: Math.min(SECOND_MAX, Math.max(SECOND_MIN, 2 * (Math.max(...cs) - Math.min(...cs)))),
      };
    };
    const promoted: Edge[] = [];
    for (const { edge: e, risk } of [...borderlineEdges].sort((x, y) => x.risk - y.risk)) {
      const a = pieces[e.a];
      const b = pieces[e.b];
      const ea = clockEstimate(a);
      const eb = clockEstimate(b);
      if (!ea || !eb) continue;
      const clockD = eb.pos - ea.pos;
      const tol = Math.min(SECOND_MAX, Math.max(SECOND_MIN, ea.tol + eb.tol));
      if (Math.abs(e.d - clockD) > tol) continue;
      if (Math.abs(e.d - clockD) > PEAK_GUARD) {
        const va = e.alt?.[0] && a.alt ? { ...a, feat: a.alt.feat, coarse: a.alt.coarse } : a;
        const vb = e.alt?.[1] && b.alt ? { ...b, feat: b.alt.feat, coarse: b.alt.coarse } : b;
        if (headToHead(va, vb, e.d, clockD).winner !== 1) continue;
      }
      log(`подтверждено по часам камеры: ${a.cameraId}#${a.id} — ${b.cameraId}#${b.id}, ${e.d.toFixed(3)} с (по часам ${clockD.toFixed(3)} с, риск ${risk.toExponential(1)})`);
      await fineMeasureEdge(e);
      applySharedTc(e);
      promoted.push(e);
    }
    if (promoted.length) {
      edges.push(...promoted);
      state = placeGroups(edges);
    }
  }
  for (const line of state.logs) log(line);
  const { pos, used, dropped, comps, ordered, placed, pending } = state;
  // Поиск группы в поле ±BRIDGE_S вокруг места по часам: короткие окна, не перекрывающие друг друга, по всем местам,
  // где её куски звучат вместе с уже поставленными кусками других устройств. Каждое окно даёт лучший пик в поле;
  // случайные пики разбросаны, настоящие сходятся до сотых — как во втором проходе. null — сравнивать не с чем.
  // trials — сколько мест проверяется для этой группы: риск случайности на каждое место умножается на их число.
  const bridge = (comp: number[], shift: number, refs: Set<number>, trials = 1): { lag: number | null; votes: number; tested: number; risk: number } | null => {
    const S = BRIDGE_S;
    const lags: number[] = [];
    let tested = 0;
    for (const n of comp) {
      const p = pieces[n];
      if (!p.feat) continue;
      const atP = pos.get(n)! + shift;
      for (const q of pieces) {
        if (q.cameraId === p.cameraId || !q.feat || !placed.has(q.id) || !refs.has(q.id)) continue;
        const atQ = placed.get(q.id)!;
        const from = Math.max(atP, atQ + S);
        const to = Math.min(atP + p.length, atQ + q.length - S) - BRIDGE_WIN;
        if (to < from) continue;
        const count = Math.min(BRIDGE_MAX, Math.floor((to - from) / BRIDGE_WIN) + 1);
        for (let k = 0; k < count; k++) {
          const T = from + k * BRIDGE_WIN;
          const t = slice(p.feat, Math.round((T - atP) * RATE), BRIDGE_WIN * RATE);
          const r = slice(q.feat, Math.round((T - atQ - S) * RATE), (BRIDGE_WIN + 2 * S) * RATE);
          if (!active(t) || !active(r)) continue;
          const m = correlate(t, r, S * RATE, S * RATE);
          tested++;
          if (m && m.score >= BRIDGE_SCORE && m.ratio >= BRIDGE_RATIO && Math.abs(m.lag / RATE) < S - 0.3) lags.push(m.lag / RATE);
        }
      }
    }
    if (!tested) return null;
    lags.sort((x, y) => x - y);
    let best: number[] = [];
    for (let i = 0; i < lags.length; i++) {
      const group = lags.filter((v) => v >= lags[i] && v <= lags[i] + 2 * SECOND_AGREE);
      if (group.length > best.length) best = group;
    }
    const width = 2 * SECOND_AGREE;
    const risk = best.length ? chance(best.length, tested, width / (2 * S)) * ((2 * S) / width) * trials : 1;
    // Сдвиг группы — середина согласных окон. Знак: окно куска группы, стоящее по часам в T, звучит в T + lag у соседа.
    const ok = best.length >= SECOND_MIN_VOTES && risk < SECOND_CHANCE;
    return { lag: ok ? median(best) : null, votes: best.length, tested, risk };
  };
  // Мост: группа, вставшая по часам, ищется по звуку в узком поле там, где она звучит вместе с записями, чьё место
  // подтверждено звуком (главная группа и уже найденные мостом). На концерте тестера в антракте петлички перезапустили
  // запись, а камеры включили за 15–33 с до этого: общий звук через стык был, но пары кусков целиком на таком перекрытии
  // не проходили проверку, и вторая половина вставала по часам камер (точным до секунды), а склейкой поверх перезапуска —
  // на 0,63 с мимо. Сверка с группой, которая сама стоит по часам, ничего не доказывает — только с подтверждёнными.
  // Круги — пока находятся новые группы: найденная становится опорой для следующих.
  const trusted = new Set<number>([...(ordered[0] ?? []), ...pieces.filter((p) => p.trust === 'anchor').map((p) => p.id)]);
  const label = (comp: number[]) => comp.map((n) => `${pieces[n].cameraId}#${n}`).join(' + ');
  // Где искать группу: место по часам, которое ей досталось, и место по часам каждого её устройства, чьи записи уже
  // подтверждены звуком, — в том числе петличек с датой файла. На зашумлённом отчёте тестера группа «последний файл Zoom +
  // записи петлички» встала по меткам Zoom — на 74 с мимо, а подтверждённые записи петлички указывали верное место.
  const candidatesOf = (comp: number[]): number[] => {
    const out = [placed.get(comp[0])! - pos.get(comp[0])!];
    for (const cameraId of new Set(comp.map((n) => pieces[n].cameraId))) {
      const errors: ClockError[] = pieces.filter((q) => q.cameraId === cameraId && trusted.has(q.id) && placed.has(q.id)).map((q) => ({ at: q.prior, c: placed.get(q.id)! - q.prior, len: soloLength(q) }));
      if (!errors.length) continue;
      const own = comp.filter((n) => pieces[n].cameraId === cameraId);
      const v = median(own.map((n) => pieces[n].prior + expectedCorrection(errors, pieces[n]) - pos.get(n)!));
      if (!out.some((x) => Math.abs(x - v) < BRIDGE_S)) out.push(v);
    }
    return out;
  };
  for (let found = true; found;) {
    found = false;
    for (const comp of pending) {
      if (comp.some((n) => trusted.has(n))) continue;
      const cands = candidatesOf(comp);
      const results = cands.map((c) => ({ c, b: bridge(comp, c, trusted, cands.length) }));
      if (!results.some((r) => r.b)) continue;
      const hits = results.filter((r) => r.b && r.b.lag !== null).map((r) => ({ at: r.c + r.b!.lag!, b: r.b! }));
      const distinct = hits.filter((h, i) => !hits.slice(0, i).some((x) => Math.abs(x.at - h.at) < 0.1));
      for (const r of results) if (r.b) log(`мост группы ${label(comp)} от места ${(r.c - (placed.get(comp[0])! - pos.get(comp[0])!)).toFixed(2)} с: окон ${r.b.tested}, согласных ${r.b.votes}, риск случайности ${r.b.risk.toExponential(1)}${r.b.lag !== null ? `, поправка ${r.b.lag.toFixed(3)} с` : ' — не найден'}`);
      if (distinct.length !== 1) {
        if (distinct.length > 1) log(`мост группы ${label(comp)}: неоднозначно — звук сошёлся в ${distinct.length} местах`);
        continue;
      }
      const to = distinct[0].at;
      for (const n of comp) {
        placed.set(n, pos.get(n)! + to);
        trusted.add(n);
      }
      found = true;
    }
  }
  // Совпадение внутри группы не подтверждает её положение после паузы.
  // В pending только группы из нескольких кусков без жёсткой опоры.
  // Успешный мост подтверждает их целиком, в том числе через промежуточную группу.
  const apart = pending.filter((comp) => !comp.some((n) => trusted.has(n)));

  // Предохранитель: записи одного рекордера, которые звук развёл по ошибке часов. Часы рекордера ошибаются одинаково,
  // и записи с другой ошибкой — либо правда (у Zoom тестера звук второго и третьего файлов стоял на 74,5 с раньше их меток), либо
  // ложная связь, протащившая их через одно устройство (так петлички второй половины встали за Zoom на 74 с мимо,
  // без пометки). Правду подтверждают несколько устройств, ложь — одно. Поэтому компания записей с другой ошибкой часов,
  // подтверждённая меньше чем двумя устройствами и меньшим их числом, чем главная, встаёт по часам рекордера, как его
  // главная компания, а её связи не считаются подтверждением. Уточнение потом проверит её на новом месте.
  // Стоит до второго прохода: тот ищет записи рядом с подтверждёнными местами, и спорные к этому времени уже исправлены.
  const disputed: { cameraId: string; pieces: Piece[]; gap: number; via: string[] }[] = [];
  const jumps: { cameraId: string; pieces: Piece[]; gap: number }[] = []; // подтверждённые звуком скачки времени в файлах
  for (const cam of cameras) {
    if (!looseRecorder(cam) || !opts.isEnabled(cam.id)) continue;
    // Даты копирования (файлы накладываются по своим же часам) — у каждого файла своя «ошибка часов»: сравнивать нечего.
    const byClock = pieces.filter((p) => p.cameraId === cam.id).sort((a, b) => a.prior - b.prior);
    if (byClock.some((p, i) => i > 0 && p.prior < byClock[i - 1].prior + byClock[i - 1].length - CHAIN_GAP)) continue;
    // Сравниваются только записи одной связной группы: между группами ошибки часов развёл не звук, а часы.
    const ownAll = pieces.filter((p) => p.cameraId === cam.id && placed.has(p.id));
    for (const comp of comps) {
      const inComp = new Set(comp);
      const own = ownAll.filter((p) => inComp.has(p.id));
      if (own.length < 2) continue;
      const supportOf = (ids: Set<number>) => new Set(used.filter((e) => ids.has(e.a) !== ids.has(e.b)).map((e) => pieces[ids.has(e.a) ? e.b : e.a].cameraId).filter((id) => id !== cam.id));
      const verdict = clockCompanies(own.map((p) => ({ id: p.id, err: placed.get(p.id)! - p.prior, length: p.length })), supportOf);
      if (!verdict) continue;
      const mainErrors: ClockError[] = pieces.filter((p) => verdict.main.has(p.id)).map((p) => ({ at: p.prior, c: placed.get(p.id)! - p.prior, len: soloLength(p) }));
      for (const c of verdict.accepted) jumps.push({ cameraId: cam.id, pieces: pieces.filter((p) => c.ids.has(p.id)), gap: c.gap });
      for (const c of verdict.disputed) {
        const ps = pieces.filter((p) => c.ids.has(p.id));
        log(`предохранитель ${cam.id}: ${ps.map((p) => `#${p.id}`).join(', ')} — ошибка часов в ${c.gap.toFixed(2)} с от главной компании, подтверждено устройствами: ${c.via.join(', ') || 'нет'} — ставим по часам`);
        for (const p of ps) placed.set(p.id, p.prior + expectedCorrection(mainErrors, p));
        for (let i = used.length - 1; i >= 0; i--) if (c.ids.has(used[i].a) || c.ids.has(used[i].b)) dropped.push(...used.splice(i, 1));
        for (const p of ps) trusted.delete(p.id);
        disputed.push({ cameraId: cam.id, pieces: ps, gap: c.gap, via: c.via });
      }
    }
  }
  const disputedIds = new Set(disputed.flatMap((d) => d.pieces.flatMap((p) => p.members.map((m) => m.clip.id))));

  // Второй проход. Кусок без надёжной связи, но другие куски его устройства уже стоят: часы устройства ошибаются примерно
  // одинаково, значит, его место известно с точностью до секунд. Голосуют минутные окна со всеми записями, звучащими в это
  // время: у каждого — лучший пик в этом поле, даже слабый. Случайные пики разбросаны по полю, настоящие сходятся до сотых.
  // На зале тестера: 34 окна из 92 в одной ячейке, у того же поля со сдвигом на минуты — 4–5.
  const secondCandidates: { p: Piece; start: number; guess: number; recovery?: ShortMatch; wins: { q: Piece; at: number; score: number }[] }[] = [];
  const acceptedSecond: typeof secondCandidates = [];
  const second = live.filter((p) => !placed.has(p.id) && p.feat && p.length >= MIN_RECOVERY).sort((x, y) => y.length - x.length || x.id - y.id);
  for (const p of second) {
    if (opts.shouldAbort?.()) return abortedResult();
    // Только записи, чьё место подтверждено звуком: группа, стоящая по часам (не связанная с остальными), — не опора ни
    // для догадки о часах, ни для сверки. Иначе запись встаёт рядом с чужой ошибкой (на зашумлённом отчёте тестера
    // запись петлички ушла за Zoom, стоявшим по меткам на 74 с мимо, — без пометки).
    const own = pieces.filter((q) => q.cameraId === p.cameraId && placed.has(q.id) && trusted.has(q.id));
    if (!own.length) continue;
    const errors: ClockError[] = own.map((q) => ({ at: q.prior, c: placed.get(q.id)! - q.prior, len: soloLength(q) }));
    const cs = errors.map((e) => e.c);
    const S = Math.min(SECOND_MAX, Math.max(SECOND_MIN, 2 * (Math.max(...cs) - Math.min(...cs))));
    const guess = p.prior + expectedCorrection(errors, p);
    const hits: { lag: number; q: Piece; at: number; score: number }[] = [];
    let tested = 0;
    for (const q of pieces) {
      if (q.cameraId === p.cameraId || !q.feat || !placed.has(q.id) || !trusted.has(q.id)) continue;
      const at = placed.get(q.id)!;
      const from = Math.max(guess, at + S);
      // Короткой записи тоже нужны три независимых голоса: уменьшаем окно, но не ниже минимальной
      // общей части. Шаг остаётся равен длине окна — перекрывающиеся окна не выдаются за независимые.
      const W = Math.min(SECOND_WIN, Math.max(MIN_OVERLAP, p.length / 3));
      const to = Math.min(guess + p.length, at + q.length - S) - W;
      if (to < from) continue;
      const n = Math.min(MAX_WINDOWS, Math.floor((to - from) / W) + 1);
      for (let k = 0; k < n; k++) {
        const T = from + (n > 1 ? (k * (to - from)) / (n - 1) : 0);
        const t = slice(p.feat!, Math.round((T - guess) * RATE), Math.round(W * RATE));
        const r = slice(q.feat, Math.round((T - at - S) * RATE), Math.round((W + 2 * S) * RATE));
        if (!active(t) || !active(r)) continue;
        const m = correlate(t, r, Math.round(S * RATE), Math.round(S * RATE));
        tested++;
        if (DEBUG) log(`  второй проход ${p.cameraId}#${p.id}, окно ${k + 1}/${n}, длина ${W.toFixed(1)}: сдвиг ${m ? (m.lag / RATE).toFixed(3) : 'нет'}, балл ${m?.score.toFixed(3) ?? 'нет'}`);
        // Пик у края поля — склон того, что за краем, а не место.
        if (m && m.score > 0 && Math.abs(m.lag / RATE) < S - 0.5) hits.push({ lag: m.lag / RATE, q, at: T, score: m.score });
      }
    }
    hits.sort((x, y) => x.lag - y.lag);
    let best: typeof hits = [];
    for (let i = 0; i < hits.length; i++) {
      const group = hits.filter((v) => v.lag >= hits[i].lag && v.lag <= hits[i].lag + 2 * SECOND_AGREE);
      if (group.length > best.length) best = group;
    }
    // Случайный пик ложится в ячейку шириной 2·SECOND_AGREE с вероятностью width / (2S), а ячеек в поле — 2S / width.
    const width = 2 * SECOND_AGREE;
    const risk = best.length ? chance(best.length, tested, width / (2 * S)) * ((2 * S) / width) : 1;
    log(`второй проход ${p.cameraId}#${p.id}: поле ±${S.toFixed(1)} с, окон ${tested}, согласных ${best.length}, риск случайности ${risk.toExponential(1)}`);
    const refs = pieces.filter((q) => q.cameraId !== p.cameraId && q.feat && placed.has(q.id) && trusted.has(q.id));
    const strong = best.length >= SECOND_MIN_VOTES && risk < SECOND_CHANCE;
    const recovery = strong || ambiguousOf.has(p.id) ? undefined : shortRecovery(p, refs, placed, guess, S) ?? undefined;
    if (!strong && !recovery) continue;
    const lag = recovery?.lag ?? median(best.map((x) => x.lag));
    const headChecks = refs.map((q) => {
      const at = placed.get(q.id)!;
      return { q, h: headToHead(p, q, at - (guess + lag), at - guess) };
    });
    if (recovery) {
      const { a, b } = recovery;
      const at = placed.get(b.id)!;
      const h = headToHead(a, b, at - (guess + lag), at - guess, recovery.window);
      if (h.winner !== 1 || !secondCandidateNeedsPlacement(lag)) continue;
      headChecks.push({ q: b, h });
      log(`короткая запись ${p.cameraId}#${p.id}: ${recovery.wholeProposal ? 'поиск по всему клипу' : 'два поисковых и два проверочных окна'}, сдвиг ${lag.toFixed(3)} с`);
    }
    if (DEBUG) for (const x of headChecks) log(`  очная проверка второго прохода ${p.cameraId}#${p.id} против ${x.q.cameraId}#${x.q.id}: ${x.h.winner === 1 ? 'поправка' : x.h.winner === 2 ? 'исходное место' : 'не различить'}, t=${x.h.t.toFixed(1)}, явных ${x.h.clear1}:${x.h.clear2}`);
    if (!secondShiftConfirmed(lag, headChecks.map((x) => x.h))) {
      log(`    итог: поправка ${lag.toFixed(3)} с не подтверждена очной проверкой — остаётся догадка по часам`);
      continue;
    }
    // Пока это лишь кандидат: окончательная проверка — на раскладке, уточнённой без всех таких кандидатов.
    // Кандидат не может подтвердить другой клип до независимой проверки.
    secondCandidates.push({ p, start: guess + lag, guess, recovery, wins: recovery?.wins ?? best.map(({ q, at, score }) => ({ q, at, score })) });
  }


  // Отброшенная при решении связь не может менять положение отдельных клипов.
  const slipOf = new Map<string, number>();
  const usedSet = new Set(used);
  for (const e of edges) {
    if (!usedSet.has(e) || !e.slips?.size) continue;
    for (const [id, v] of e.slips) slipOf.set(id, v);
  }
  for (const p of pieces) {
    const changes = timecodeSteps(p.members.map((m) => slipOf.get(m.clip.id) ?? 0));
    if (!changes.length) continue;
    const first = p.members[changes[0].index].clip;
    const most = Math.max(...changes.map((step) => Math.abs(step.delta)));
    const affected = p.members.filter((m) => slipOf.has(m.clip.id)).length;
    const where = changes.slice(0, 5).map(({ index, delta }) =>
      `${p.members[index].clip.name} (${delta > 0 ? '+' : ''}${Math.round(delta * 1000)} мс)`
    ).join(', ') + (changes.length > 5 ? '…' : '');
    log(`изменения поправки тайм-кода ${p.cameraId}#${p.id}: ${where}`);
    issues.push(issue({
      severity: 'info',
      cameraId: p.cameraId,
      clipId: first.id,
      title: `«${nameOf(p.cameraId)}»: поправка тайм-кода менялась после пауз — до ${most < 1 ? `${Math.round(most * 1000)} мс` : `${most.toFixed(1).replace('.', ',')} с`}`,
      details: `Расчётные границы участков: ${where}. Клипов с поправкой: ${affected}. Для клипов без собственного совпадения использованы соседние записи. Проверьте стыки, особенно если во время паузы камеру выключали.`,
      actions: [{ kind: 'show-clip', clipId: first.id }],
    }));
  }

  // Поправки клипов пересобираются после проверки кандидатов второго прохода: отклонённый кандидат
  // не должен остаться опорой для догадок о соседях.
  const corrections: Record<string, number> = {};
  const pieceCorr = new Map<number, number>();
  const guessed = new Map<string, { names: string[]; chained: boolean }>();
  const guessedIds = new Set<string>();
  let endClocks = new Set<string>(); // устройства, чьи часы отмечают конец записи
  const buildCorrections = () => {
  for (const id of Object.keys(corrections)) delete corrections[id];
  Object.assign(corrections, opts.pre ?? {});
  pieceCorr.clear();
  guessed.clear();
  guessedIds.clear();
  endClocks = new Set<string>();
  for (const p of pieces) {
    if (!placed.has(p.id) || !opts.isEnabled(p.cameraId)) continue;
    const c = placed.get(p.id)! - p.prior;
    pieceCorr.set(p.id, c);
    for (const m of p.members) corrections[m.clip.id] = placed.get(p.id)! + m.at - m.p.start + (slipOf.get(m.clip.id) ?? 0);
  }
  // Кусок, не нашедший пары по звуку, берёт поправку соседей своей камеры: между двумя — по времени от одного
  // к другому, с одной стороны — как у ближайшего. Часы камеры ошибаются примерно одинаково весь день.
  // Но если по своим же часам записи рекордера накладываются друг на друга — так не бывает, даты файлов
  // сбились при копировании, — часам не верим: запись встаёт встык к соседней, как файлы, на которые
  // рекордер режет длинную запись. Без звука и без верной даты место — догадка: об этом предупреждаем.
  for (const cam of cameras) {
    if (!opts.isEnabled(cam.id)) continue;
    const own = pieces.filter((p) => p.cameraId === cam.id).sort((a, b) => a.prior - b.prior || a.id - b.id);
    // Соседи для догадки — подтверждённые звуком; если таких у устройства нет — любые поставленные.
    const confirmed = own.filter((p) => pieceCorr.has(p.id) && trusted.has(p.id));
    const known = confirmed.length ? confirmed : own.filter((p) => pieceCorr.has(p.id));
    if (!known.length || own.every((p) => pieceCorr.has(p.id))) continue;
    // Дорожки одного дубля (…_Tr1, …_Tr2) идут одновременно по праву — это не сбитые даты.
    const twins = (a: Piece, b: Piece) => a.members.some((x) => b.members.some((y) => isTrackTwin(x.clip, y.clip)));
    const overlapping = own.some((p, i) => i > 0 && p.prior < own[i - 1].prior + own[i - 1].length - CHAIN_GAP && !twins(own[i - 1], p));
    const chained = overlapping && own.every((p) => p.recorder);
    const startOf = new Map(known.map((p) => [p.id, p.prior + pieceCorr.get(p.id)!]));
    const errors: ClockError[] = known.map((p) => ({ at: p.prior, c: pieceCorr.get(p.id)!, len: soloLength(p) }));
    const put = (p: Piece, start: number) => {
      startOf.set(p.id, start);
      for (const m of p.members) corrections[m.clip.id] = start + m.at - m.p.start + (slipOf.get(m.clip.id) ?? 0);
      if (p.trust !== 'none' && p.trust !== 'weak') return;
      const g = guessed.get(cam.id) ?? { names: [], chained };
      g.names.push(...p.members.map((m) => m.clip.name));
      for (const m of p.members) guessedIds.add(m.clip.id);
      guessed.set(cam.id, g);
    };
    if (chained) {
      // Даты копирования не говорят, в каком порядке шли записи, — его говорят номера в именах (REC_0001, REC_0002…):
      // на стрессе «петличка скопирована» по датам копирования записи без звука вставали на 20–46 минут мимо.
      own.sort((a, b) => a.members[0].clip.name.localeCompare(b.members[0].clip.name, undefined, { numeric: true }) || a.id - b.id);
      // Опора «встык» — любая соседняя запись с местом по звуку, даже из части, не связанной с остальной съёмкой: это
      // лучше даты копирования (на стрессе t1n записи без звука вставали по ней на 1–2 часа мимо).
      for (const p of own) if (pieceCorr.has(p.id) && !startOf.has(p.id)) startOf.set(p.id, p.prior + pieceCorr.get(p.id)!);
      // Вперёд — встык за предыдущей, потом назад — перед следующей (для записей до первой найденной).
      own.forEach((p, i) => {
        if (!startOf.has(p.id) && !pieceCorr.has(p.id) && i > 0 && startOf.has(own[i - 1].id)) put(p, startOf.get(own[i - 1].id)! + own[i - 1].length);
      });
      for (let i = own.length - 2; i >= 0; i--) if (!startOf.has(own[i].id) && !pieceCorr.has(own[i].id) && startOf.has(own[i + 1].id)) put(own[i], startOf.get(own[i + 1].id)! - own[i].length);
    } else {
      // Ставятся только записи без места; поставленные по звуку, но не подтверждённые (группа по часам), — помечены отдельно.
      for (const p of own) if (!startOf.has(p.id) && !pieceCorr.has(p.id)) put(p, p.prior + expectedCorrection(errors, p));
      if (endOfRecording(errors) !== null) endClocks.add(cam.id);
    }
  }
  };

  // Сначала уточняем раскладку без кандидатов второго прохода. Она даёт независимые исходные места и для опор,
  // и для самих кандидатов; кандидат не может изменить опору так, чтобы подтвердить самого себя.
  const fixedClips = new Set<string>();
  const softClips = new Map<string, number>(); // клипы камер с экраном синхронизации: место держится с его погрешностью
  const exactClips = new Set(pieces.filter((p) => p.exact).flatMap((p) => p.members.map((m) => m.clip.id)));
  for (const p of pieces) if (p.trust === 'anchor') for (const m of p.members) (p.control ? softClips.set(m.clip.id, CONTROL_SIGMA) : fixedClips.add(m.clip.id));
  for (const e of edges) if (e.sound !== undefined) for (const n of [e.a, e.b]) for (const m of pieces[n].members) { fixedClips.add(m.clip.id); softClips.delete(m.clip.id); }
  // Расширенная сверка не создаёт связей и не меняет положение группы
  // через третью камеру. Берём только принятые изолированные пары.
  const roughPairs: [string, string][] = [];
  if (audio.spectral) {
    const manual = new Set(cameras.filter(c => c.manualShiftSec).map(c => c.id));
    const degree = new Map<number, number>();
    for (const e of used) for (const id of [e.a, e.b]) degree.set(id, (degree.get(id) ?? 0) + 1);
    for (const e of used) {
      if (e.fine || e.hard || e.slope || e.slips?.size || e.alt?.some(Boolean) || e.support < 3) continue;
      const pair = [pieces[e.a], pieces[e.b]];
      if (pair.some(p => degree.get(p.id) !== 1 || p.members.length !== 1 || p.exact || p.control ||
        manual.has(p.cameraId) || opts.pre?.[p.members[0].clip.id] || !trusted.has(p.id))) continue;
      roughPairs.push([pair[0].members[0].clip.id, pair[1].members[0].clip.id]);
    }
  }
  // Предварительное и итоговое уточнения часто проверяют одни и те же
  // окна. Храним только измерения этой синхронизации, без решений по ним.
  const fineCache: RefineInput['fineCache'] = secondCandidates.length && audio.sampleKey
    ? { key: audio.sampleKey, peaks: new Map() } : undefined;
  const refine = (logFn: Log, finalPass = false) => refineClips({
    cameras,
    coarse,
    corrections,
    feats: got,
    samples: (c, s, d, ch) => audio.samples(c, s, d, ch),
    fineCache,
    onFineProgress: (done, total) => opts.onPhase?.(finalPass ? 'refine' : 'baseline', done, total),
    isEnabled: opts.isEnabled,
    fixedClips,
    softClips,
    exactClips,
    log: logFn,
    roughPairs: finalPass ? roughPairs : undefined,
    spectral: audio.spectral,
    shouldAbort: opts.shouldAbort,
    tick: finalPass ? tick : undefined,
  });
  if (secondCandidates.length) {
    buildCorrections();
    const baselinePre = { ...corrections };
    opts.onPhase?.('baseline');
    const baseline = await refine(() => {});
    opts.onPhase?.('layout');
    const accepted: typeof secondCandidates = [];
    for (const cand of secondCandidates) {
      const { p, start } = cand;
      const m = p.members[0];
      const shift = secondCandidateShift(start, m.p.start, m.at, baselinePre[m.clip.id], baseline.corrections[m.clip.id]);
      if (shift === null) {
        log(`    итог: второй проход ${p.cameraId}#${p.id} отклонён — нет независимого исходного места`);
        continue;
      }
      if (DEBUG) log(`  координаты второго прохода ${p.cameraId}#${p.id}: start=${start.toFixed(6)}, clipStart=${m.p.start.toFixed(6)}, at=${m.at.toFixed(3)}, before=${baselinePre[m.clip.id]?.toFixed(6) ?? '—'}, after=${baseline.corrections[m.clip.id]?.toFixed(6) ?? '—'}, shift=${shift.toFixed(6)}`);
      const headChecks = pieces.filter((q) => q.cameraId !== p.cameraId && q.feat && placed.has(q.id) && trusted.has(q.id)).map((q) => ({
        q,
        h: headToHeadRefined(p, q, shift, baseline.corrections),
      }));
      if (cand.recovery) {
        const { a, b } = cand.recovery;
        const h = headToHeadRefined(a, b, shift, baseline.corrections, cand.recovery.window);
        if (h.winner !== 1) {
          log(`короткая запись ${p.cameraId}#${p.id}: нет выигрыша после уточнения`);
          continue;
        }
        headChecks.push({ q: b, h });
      }
      if (DEBUG) for (const x of headChecks) log(`  проверка после независимого уточнения ${p.cameraId}#${p.id} против ${x.q.cameraId}#${x.q.id}: ${x.h.winner === 1 ? 'поправка' : x.h.winner === 2 ? 'исходное место' : 'не различить'}, t=${x.h.t.toFixed(1)}, явных ${x.h.clear1}:${x.h.clear2}`);
      if (!secondShiftConfirmed(shift, headChecks.map((x) => x.h))) {
        log(`    итог: поправка ${(start - p.prior).toFixed(3)} с отклонена после независимого уточнения — остаётся догадка по часам`);
        continue;
      }
      if (!secondCandidateNeedsPlacement(shift)) {
        log(`    итог: второй проход ${p.cameraId}#${p.id} совпал с независимой раскладкой — её опоры не меняются`);
        continue;
      }
      if (cand.recovery) {
        if (opts.shouldAbort?.()) return abortedResult();
        const direct = !cand.recovery.wholeProposal && await confirmShortWave(cand.recovery, start, baseline.corrections, audio);
        const bands = !direct && !cand.recovery.conflictingPeak && p.length < MIN_OVERLAP
          && await confirmBands(cand.recovery, start, baseline.corrections, audio, opts.shouldAbort);
        if (opts.shouldAbort?.()) return abortedResult();
        if (!direct && !bands) {
          log(`короткая запись ${p.cameraId}#${p.id}: волна не подтвердила оба участка`);
          continue;
        }
        // В отпечатке начало опоры соответствует её положению до уточнения.
        const offset = start - placed.get(cand.recovery.b.id)!;
        const rival = hasShortRival(cand.recovery, offset, opts.shouldAbort);
        if (opts.shouldAbort?.()) return abortedResult();
        if (rival) {
          log(`короткая запись ${p.cameraId}#${p.id}: нет однозначного пика по всей опоре`);
          continue;
        }
        log(`короткая запись ${p.cameraId}#${p.id}: подтверждена волной${bands ? ' и частотными полосами' : ''}`);
      }
      accepted.push(cand);
      log(`    итог: кусок встал по звуку, поправка ${(start - p.prior).toFixed(3)} с подтверждена после независимого уточнения`);
    }
    // Все решения выше приняты на одной независимой раскладке. Только теперь принятые куски становятся опорами.
    for (const cand of accepted) {
      placed.set(cand.p.id, cand.start);
      // Сдвиг отдельного короткого клипа не переносим на соседей.
      if (!cand.recovery) trusted.add(cand.p.id);
      acceptedSecond.push(cand);
    }
  }
  buildCorrections();
  for (const cameraId of endClocks) {
    issues.push(issue({
      severity: 'info',
      cameraId,
      title: `«${nameOf(cameraId)}»: время в файлах — конец записи`,
      details: 'По записям, совпавшим по звуку, видно: устройство пишет в файл момент остановки записи, а не начала. Записи без общего звука поставлены с учётом их длины.',
      actions: [],
    }));
  }
  // Несколько частей съёмки без связи — одно сообщение: три одинаковых предупреждения подряд только путают.
  if (apart.length) {
    const ids = [...new Set(apart.flat().map((n) => pieces[n].cameraId))];
    const parts = apart.length;
    issues.push(issue({
      severity: 'warning',
      cameraId: ids[0],
      title: `${ids.map((id) => `«${nameOf(id)}»`).join(', ')}: ${parts === 1 ? 'часть съёмки по звуку не связана' : `${pluralRu(parts, 'часть', 'части', 'частей')} съёмки по звуку не связаны`} с остальной`,
      details: `Внутри ${parts === 1 ? 'этой части' : 'каждой части'} записи совпали по звуку, а с остальной съёмкой — нет, поэтому ${parts === 1 ? 'она стоит' : 'они стоят'} по часам своих устройств. Если часы расходятся с остальными камерами, ${parts === 1 ? 'она сдвинута' : 'части сдвинуты'} на это расхождение. Клипы помечены на таймлинии — проверьте стыковку по хлопку или отметьте контрольный кадр.`,
      actions: [{ kind: 'open-faq', anchor: 'manual-sync' }],
    }));
  }
  // 6. Окончательное уточнение каждого клипа уже после отбора кандидатов второго прохода.
  opts.onPhase?.('refine');
  const refined = await refine(log, true);
  // Камеры с экраном синхронизации, которые звук уточнил: насколько и в какую сторону — по клипам, где звук совпал.
  for (const cam of cameras) {
    const ids = pieces.filter((p) => p.cameraId === cam.id && p.control).flatMap((p) => p.members.map((m) => m.clip.id)).filter((id) => refined.measured.has(id));
    if (!ids.length) continue;
    const move = median(ids.map((id) => (refined.corrections[id] ?? 0) - (corrections[id] ?? 0)));
    log(`экран синхронизации ${nameOf(cam.id)}: звук уточнил на ${(move * 1000).toFixed(1)} мс`);
    if (Math.abs(move) < 0.005) continue;
    const big = Math.abs(move) > CONTROL_LIMIT;
    issues.push(issue({
      severity: big ? 'warning' : 'info',
      cameraId: cam.id,
      title: big
        ? `«${cam.name}»: экран синхронизации и звук расходятся на ${formatDurationHuman(Math.abs(move))}`
        : `«${cam.name}»: звук уточнил место по экрану синхронизации на ${Math.round(Math.abs(move) * 1000)} мс`,
      details: big
        ? 'Это больше, чем ошибается экран (1–2 кадра). Камера поставлена по звуку — он совпал с другими записями. Проверьте стыковку по картинке: если камера стояла далеко от сцены, звук приходит к ней позже — около 3 мс на метр.'
        : 'Экран синхронизации задаёт общее время, но сам ошибается на 1–2 кадра: телефон показывает код с задержкой экрана. Там, где у камер есть общий звук, их взаимное место точнее по звуку — до долей миллисекунды.',
      actions: [{ kind: 'open-faq', anchor: 'qr-screen' }],
    }));
  }
  Object.assign(corrections, refined.corrections);
  issues.push(...refined.issues);

  for (const [cameraId, g] of guessed) {
    // Записи, которые уточнение всё-таки нашло по звуку, — уже не догадка.
    g.names = g.names.filter((name) => !pieces.some((p) => p.cameraId === cameraId && p.members.some((m) => m.clip.name === name && refined.confirmed.has(m.clip.id))));
    if (!g.names.length) continue;
    const shown = g.names.slice(0, 5).join(', ') + (g.names.length > 5 ? '…' : '');
    issues.push(issue({
      severity: 'warning',
      cameraId,
      title: `«${nameOf(cameraId)}»: ${g.names.length === 1 ? 'запись не нашлась' : `${pluralRu(g.names.length, 'запись', 'записи', 'записей')} не нашлись`} по звуку`,
      details: `${shown}. Дате этих записей программа не верит, а уверенного совпадения звука нет, поэтому они поставлены по соседним записям того же устройства${g.chained ? ' — встык, как рекордер режет длинную запись на файлы' : ''}. Проверьте их по хлопку.`,
      actions: [{ kind: 'open-faq', anchor: 'manual-sync' }],
    }));
  }

  for (const d of disputed) {
    // Записи, которые уточнение нашло по звуку на новом месте, — уже подтверждены.
    const names = d.pieces.flatMap((p) => p.members.filter((m) => !refined.confirmed.has(m.clip.id)).map((m) => m.clip.name));
    if (!names.length) continue;
    const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? '…' : '');
    issues.push(issue({
      severity: 'warning',
      cameraId: d.cameraId,
      clipId: d.pieces[0].members[0].clip.id,
      title: `«${nameOf(d.cameraId)}»: ${names.length === 1 ? 'запись звук уводил' : `${pluralRu(names.length, 'запись', 'записи', 'записей')} звук уводил`} на ${formatDurationHuman(d.gap)} от остальных`,
      details: `${shown}. Остальные записи этого устройства стоят по звуку с другой ошибкой часов, а эти совпали ${d.via.length ? `только с «${d.via.map(nameOf).join('», «')}»` : 'ни с кем напрямую'} — одного подтверждения мало. Они поставлены по часам устройства, как его остальные записи. Проверьте их по хлопку.`,
      actions: [{ kind: 'show-clip', clipId: d.pieces[0].members[0].clip.id }],
    }));
  }

  for (const j of jumps) {
    const names = j.pieces.flatMap((p) => p.members.map((m) => m.clip.name));
    const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? '…' : '');
    issues.push(issue({
      severity: 'info',
      cameraId: j.cameraId,
      clipId: j.pieces[0].members[0].clip.id,
      title: `«${nameOf(j.cameraId)}»: время в файлах расходится со звуком на ${formatDurationHuman(j.gap)}`,
      details: `${shown}. Рекордер пишет время начала каждой записи по своим часам, но по звуку эти записи стоят на ${formatDurationHuman(j.gap)} иначе, чем остальные: так бывает, если запись ставили на паузу или переводили часы. Каждая запись поставлена по звуку — он совпал с другими записями.`,
      actions: [{ kind: 'show-clip', clipId: j.pieces[0].members[0].clip.id }],
    }));
  }

  // Точки сверки для таймлинии: окна, где звук совпал (без искусственного лимита на камеру,
  // чтобы каждый совпавший клип и результат второго прохода / уточнения показывали прицел).
  const anchorsOf = new Map<string, AudioAnchor[]>();
  const heard = new Set<string>(); // клипы, в которых звук совпал в принятой связи
  const pushAnchor = (a: AudioAnchor) => {
    const list = anchorsOf.get(a.cameraId) ?? [];
    list.push(a);
    anchorsOf.set(a.cameraId, list);
  };
  const addAnchor = (piece: Piece, other: Piece, u: number, c: Check, role: AudioAnchor['role'], e: Edge) => {
    const m = memberAt(piece, u, 0) ?? piece.members[0];
    const om = memberAt(other, u - (piece.id === e.a ? e.d : -e.d), 0) ?? other.members[0];
    // Подтверждён клип, в котором лежит всё окно: окно на стыке двух клипов о соседнем ничего не говорит.
    const whole = role === 'ignored' ? null : memberAt(piece, u - WIN / 2, WIN);
    if (whole) heard.add(whole.clip.id);
    pushAnchor({
      cameraId: piece.cameraId,
      clipId: m.clip.id,
      refCameraId: other.cameraId,
      refClipId: om.clip.id,
      at: (placed.get(piece.id) ?? piece.prior) + u,
      correction: corrections[m.clip.id] ?? 0,
      score: c.score,
      ratio: c.ratio,
      accepted: role !== 'ignored',
      role,
      fine: e.fine,
      fineConfidence: e.fineConfidence,
      drift: piece.recorder || other.recorder,
    });
  };
  for (const e of edges) {
    if (!e.checks.length) continue;
    const role: AudioAnchor['role'] = usedSet.has(e) ? 'confirm' : 'ignored';
    const a = pieces[e.a];
    const b = pieces[e.b];
    for (const c of e.checks.filter((x) => x.agree)) {
      addAnchor(a, b, c.at + WIN / 2, c, role, e);
      addAnchor(b, a, c.at + WIN / 2 - e.d, c, role, e);
    }
  }
  for (const { p, start, guess, wins } of acceptedSecond) {
    const placedStart = placed.get(p.id) ?? start;
    const winLen = Math.min(WIN, p.length / 3);
    for (const w of wins) {
      const u = w.at - guess;
      const m = memberAt(p, u, 0) ?? p.members[0];
      const qStart = placed.get(w.q.id) ?? w.q.prior;
      const ou = placedStart + u - qStart;
      const om = memberAt(w.q, ou, 0) ?? w.q.members[0];
      const whole = memberAt(p, u - winLen / 2, winLen);
      if (whole) heard.add(whole.clip.id);
      const at = placedStart + u;
      const drift = p.recorder || w.q.recorder;
      const baseAnchor = {
        at,
        score: w.score,
        ratio: 2,
        accepted: true as const,
        role: 'confirm' as const,
        fine: false,
        fineConfidence: 0,
        drift,
      };
      pushAnchor({
        ...baseAnchor,
        cameraId: p.cameraId,
        clipId: m.clip.id,
        refCameraId: w.q.cameraId,
        refClipId: om.clip.id,
        correction: corrections[m.clip.id] ?? 0,
      });
      const refNear = (anchorsOf.get(w.q.cameraId) ?? []).some(
        (a) => a.clipId === om.clip.id && a.role !== 'ignored' && Math.abs(a.at - at) < 10,
      );
      if (!refNear) {
        pushAnchor({
          ...baseAnchor,
          cameraId: w.q.cameraId,
          clipId: om.clip.id,
          refCameraId: p.cameraId,
          refClipId: m.clip.id,
          correction: corrections[om.clip.id] ?? 0,
        });
      }
    }
  }
  // Согласные точки финального уточнения (волна и окна уточнения): добавляем, если рядом на клипе ещё нет прицела.
  const recCams = new Set(pieces.filter((p) => p.recorder).map((p) => p.cameraId));
  const refinePts = [...refined.points].sort((a, b) => Number(b.fine) - Number(a.fine) || b.score - a.score);
  for (const pt of refinePts) {
    if (refined.confirmed.has(pt.clipId)) heard.add(pt.clipId);
    const list = anchorsOf.get(pt.cameraId) ?? [];
    if (list.some((a) => a.clipId === pt.clipId && a.role !== 'ignored' && Math.abs(a.at - pt.at) < 10)) continue;
    pushAnchor({
      cameraId: pt.cameraId,
      clipId: pt.clipId,
      refCameraId: pt.refCameraId,
      refClipId: pt.refClipId,
      at: pt.at,
      correction: corrections[pt.clipId] ?? 0,
      score: pt.score,
      ratio: pt.fine ? 2 : 1,
      accepted: true,
      role: 'confirm',
      fine: pt.fine,
      fineConfidence: pt.fine ? pt.score : 0,
      drift: recCams.has(pt.cameraId) || recCams.has(pt.refCameraId),
    });
  }

  const rechecksById: NonNullable<AudioSyncResult['rechecks']> = {};
  const suggest = (target: ReviewClip, alternative: Proposal, local = false) => {
    const ms = Math.round(Math.abs(alternative.shift) * 1000);
    const example = target.clip.durationSec > 120 && alternative.wave?.length
      ? alternative.wave.reduce((x, y) => x.confidence >= y.confidence ? x : y) : null;
    const hint = example
      ? `Общий звук найден около отметки ${formatDurationHuman(example.at)} от начала клипа. Перед сдвигом всего файла проверьте начало и конец.`
      : local ? 'Опора из отдельной группы. Проверьте обе камеры по картинке.' : 'Проверьте по картинке.';
    rechecksById[target.clip.id] = {
      refId: alternative.ref.clip.id, start: target.start, refStart: alternative.ref.start,
      shift: alternative.shift, original: corrections[target.clip.id] ?? null, applied: false, history: [],
      wave: alternative.wave,
      windows: alternative.votes.map(v => ({ at: v.at, lagMs: v.lag * 10, score: v.score, ratio: v.ratio })),
    };
    log(`${local ? 'Сверка по соседям с отдельной группой' : 'Повторная сверка'} ${target.clip.name}: ${alternative.shift.toFixed(3)} с относительно ${alternative.ref.clip.name}, позиция сохранена${alternative.wave ? `, подтверждений по волне: ${alternative.wave.length}` : ''}`);
    issues.push(issue({
      severity: 'warning', cameraId: target.cameraId, clipId: target.clip.id, recheckClipId: target.clip.id,
      actions: [{ kind: 'show-clip', clipId: target.clip.id }],
      title: `Проверьте ${target.clip.name} — расхождение ${ms} мс`,
      details: `По звуку ${alternative.ref.clip.name} клип предлагается поставить на ${ms} мс ${alternative.shift > 0 ? 'позже' : 'раньше'}. ${hint}`,
    }));
  };
  const apartClips = new Set(apart.flat().flatMap((n) => pieces[n].members.map((m) => m.clip.id)));
  const localRefs = new Map<string, ReviewClip>();
  const neighbours: ReviewClip[] = [];
  // Дополнительная сверка не создаёт опор для соседей. Все предложения проверяем
  // против одного снимка раскладки и применяем только после проверки конфликтов.
  if (audio.spectral) {
    const all: ReviewClip[] = [], targets: ReviewClip[] = [], refs: ReviewClip[] = [];
    const rechecks: ReviewClip[] = [];
    const manual = new Set(cameras.filter(c => c.manualShiftSec).map(c => c.id));
    // Группа может не попасть в основную связную часть, хотя уточнение
    // независимо измерило место одного из её клипов по звуку.
    const measuredGroups = new Set(pieces.filter(p => p.members.length > 1 &&
      p.members.some(m => refined.measured.has(m.clip.id))).map(p => p.id));
    for (const p of pieces) for (const m of p.members) {
      const id = m.clip.id;
      const item: ReviewClip = { clip: m.clip, cameraId: p.cameraId, start: m.p.start + (corrections[id] ?? 0) };
      all.push(item);
      if (!opts.isEnabled(p.cameraId) || !p.feat || !hasAudio(m.clip) || disputedIds.has(id) || manual.has(p.cameraId)) continue;
      // Звук внутри отдельной группы годится только для ручной проверки.
      // Эти клипы не попадают в refs и не могут вызвать автосдвиг.
      if (apartClips.has(id) && heard.has(id) && !p.recorder && !p.control && !guessedIds.has(id) &&
          !opts.fixed?.has(p.cameraId) && !opts.controlClips?.has(id) && m.clip.captureFps === null) {
        const source = got.get(id);
        if (source) localRefs.set(id, { ...item, fingerprints: source.alt ? [source.feat, source.alt.feat] : [source.feat] });
      }
      if (trusted.has(p.id) && (heard.has(id) || refined.confirmed.has(id) || fixedClips.has(id))) {
        const source = got.get(id);
        if (source) item.fingerprints = source.alt ? [source.feat, source.alt.feat] : [source.feat];
        refs.push(item);
        if (!p.recorder && !p.exact && !p.control && !fixedClips.has(id) &&
            !opts.fixed?.has(p.cameraId) && !opts.controlClips?.has(id) && m.clip.captureFps === null) {
          rechecks.push(item);
        }
      } else if (p.members.length === 1 && !p.recorder && !p.exact && !p.control && p.trust === 'clock' &&
          !placed.has(p.id) && !refined.measured.has(id) && !heard.has(id) && !fixedClips.has(id) &&
          !opts.fixed?.has(p.cameraId) && !opts.controlClips?.has(id) && corrections[id] !== undefined) {
        // Укороченные окна пока дают только предложение. Автоматический
        // сдвиг требует четырёх полных окон, как и раньше.
        if (m.clip.durationSec < FULL_REVIEW_SECONDS) rechecks.push(item);
        else {
          targets.push(item);
          if (m.clip.durationSec <= 120) neighbours.push(item);
        }
      } else if (p.members.length > 1 && p.trust === 'clock' && (trusted.has(p.id) || measuredGroups.has(p.id)) &&
          !p.recorder && !p.control && !fixedClips.has(id) && !heard.has(id) &&
          !refined.measured.has(id) && !opts.fixed?.has(p.cameraId) && !opts.controlClips?.has(id) &&
          corrections[id] !== undefined) {
        // Камера привязана по соседям. Общий тайм-код группы не разрываем автоматически.
        rechecks.push({ ...item, inherited: true });
      }
    }
    // Первая связь камеры с одиночным коротким клипом. Опоры уже стоят,
    // поэтому этот проход не меняет ни их положения, ни соседние записи.
    const single = new Set(cameras.filter(c => c.clips.length === 1).map(c => c.id));
    const eligible = live.filter(p => single.has(p.cameraId) && p.members.length === 1 &&
      opts.isEnabled(p.cameraId) && !manual.has(p.cameraId) && p.trust !== 'anchor' && !p.control && !p.exact &&
      p.members[0].clip.captureFps === null && !fixedClips.has(p.members[0].clip.id) &&
      !opts.fixed?.has(p.cameraId) && opts.pre?.[p.members[0].clip.id] === undefined &&
      !opts.controlClips?.has(p.members[0].clip.id) && !disputedIds.has(p.members[0].clip.id));

    if (eligible.length === 2 && cameras.length === 2 && eligible.every(p =>
      p.length >= MIN_OVERLAP && p.length <= 30 && heard.has(p.members[0].clip.id))) {
      const [a, b] = eligible;
      const start = (p: Piece) => p.members[0].p.start + (corrections[p.members[0].clip.id] ?? 0);
      if (a.feat && b.feat && competingEdge(a.feat, b.feat, start(b) - start(a))) {
        for (const p of eligible) refined.rough.add(p.members[0].clip.id);
        log('Найдено другое совпадение на краю записи. Позиции сохранены, проверьте стык.');
      }
    }
    const free = eligible.filter(p => p.length >= 4 &&
      !placed.has(p.id) && !ambiguousOf.has(p.id) && !refined.measured.has(p.members[0].clip.id) &&
      !heard.has(p.members[0].clip.id) && !guessedIds.has(p.members[0].clip.id));
    // Дополнительная привязка касается только двух свободных одиночных
    // клипов. Более длинная запись остаётся на месте.
    const pair = free.length === 2 && cameras.length === 2 && !edges.length &&
      free.every(p => p.length <= 120) ? free.slice().sort((a, b) => a.length - b.length || a.cameraId.localeCompare(b.cameraId)) : [];
    const boundary = pair.length === 2 && pair[1].length >= MIN_OVERLAP && pair[0].length <= 30;
    // Две уже согласованные опоры и ровно одна свободная камера.
    // Новая связь не участвует в дальнейшем распространении поправок.
    const groupBases = eligible.filter(p => p.length >= MIN_OVERLAP && p.length <= 120 &&
      trusted.has(p.id) && placed.has(p.id) && heard.has(p.members[0].clip.id));
    const third = cameras.length === 3 && free.length === 1 && free[0].length >= 4 &&
      free[0].length <= 30 && groupBases.length === 2;
    const missing = third ? free : boundary ? [pair[0]] : free.filter(p => p.length < MIN_OVERLAP);
    const proposals: Proposal[] = [];
    const abort = () => opts.shouldAbort?.() ?? false;
    tick(Math.max(0, clipsToRead.length - targets.length - rechecks.length - missing.length));
    const spectralTotal = targets.length + rechecks.length + missing.length;
    let spectralDone = 0;
    opts.onPhase?.('spectral', 0, spectralTotal);
    // Уже принятые позиции только проверяем. Не меняем ни опоры, ни поправки.
    for (const target of rechecks) {
      if (abort()) return abortedResult();
      const alternative = await reviewClip(target, refs, audio.spectral, abort);
      opts.onPhase?.('spectral', ++spectralDone, spectralTotal);
      tick();
      if (!alternative) continue;
      suggest(target, alternative);
    }
    for (const target of targets) {
      if (abort()) return abortedResult();
      const proposal = await reviewClip(target, refs, audio.spectral, abort);
      opts.onPhase?.('spectral', ++spectralDone, spectralTotal);
      tick();
      if (proposal) proposals.push(proposal);
    }
    if (abort()) return abortedResult();
    log(`Спектральная сверка: кандидатов ${targets.length}, опор ${refs.length}, предложений ${proposals.length}`);
    for (const p of proposals) {
      if (conflicts(p, all, proposals)) continue;
      const { target, ref, shift, votes } = p;
      const id = target.clip.id;
      corrections[id] += shift;
      heard.add(id);
      // Сходство микрофонов не гарантирует кадровой точности. Оставляем пометку проверки.
      refined.rough.add(id);
      log(`Спектральная сверка ${target.clip.name}: ${shift.toFixed(3)} с, окон ${votes.length}, опора ${ref.clip.name}`);
      for (const v of votes) pushAnchor({
        cameraId: target.cameraId, clipId: id, refCameraId: ref.cameraId, refClipId: ref.clip.id,
        at: target.start + shift + v.at, correction: corrections[id], score: v.score,
        ratio: v.ratio, accepted: true, role: 'confirm', fine: false, fineConfidence: 0,
      });
    }
    if (missing.length) {
      const long = eligible.filter(p => p.length >= MIN_OVERLAP);
      const initial = boundary || !edges.length && long.length === 1 && live.filter(p => p.length >= MIN_OVERLAP).length === 1;
      const bases = third ? groupBases : boundary ? [pair[1]] : initial ? long : long.filter(p => trusted.has(p.id) && placed.has(p.id) &&
        heard.has(p.members[0].clip.id));
      const source = (p: Piece) => {
        const { clip, p: position } = p.members[0];
        return { piece: p, clip, start: position.start + (corrections[clip.id] ?? 0), channel: p.channel.get(clip.id) ?? 0 };
      };
      const links = await firstLinks(missing.map(source), bases.map(source), audio.spectral, abort, boundary, third);
      if (abort()) return abortedResult();
      for (const link of links) {
        const target = link.target.piece;
        const ref = link.ref.piece;
        const id = link.target.clip.id, refId = link.ref.clip.id;
        const correction = link.start - target.members[0].p.start;
        corrections[id] = correction;
        pieceCorr.set(target.id, correction);
        placed.set(target.id, target.prior + correction);
        if (initial) {
          pieceCorr.set(ref.id, corrections[refId] ?? 0);
          placed.set(ref.id, ref.prior + (corrections[refId] ?? 0));
        }
        heard.add(id);
        heard.add(refId);
        refined.rough.add(id);
        log(`Первая связь по пикам ${link.target.clip.name} — ${link.ref.clip.name}: ${(link.start - link.ref.start).toFixed(3)} с, окон по волне ${link.hits.length}`);
        for (const h of link.hits) {
          const point = { at: link.start + h.at, score: h.score, ratio: link.ratio, accepted: true, role: 'confirm' as const, fine: true, fineConfidence: h.score, drift: target.recorder || ref.recorder };
          pushAnchor({ ...point, cameraId: target.cameraId, clipId: id, refCameraId: ref.cameraId, refClipId: refId, correction });
          pushAnchor({ ...point, cameraId: ref.cameraId, clipId: refId, refCameraId: target.cameraId, refClipId: id, correction: corrections[refId] ?? 0 });
        }
      }
      tick(missing.length);
      opts.onPhase?.('spectral', spectralTotal, spectralTotal);
    }
  }

  // Итог по камерам.
  const results: AudioCameraResult[] = cameras.map((cam) => {
    const own = pieces.filter((p) => p.cameraId === cam.id);
    const anchorsList = anchorsOf.get(cam.id) ?? [];
    const base = { cameraId: cam.id, steps: [] as { from: number; correction: number }[], anchors: anchorsList };
    if (!own.length || !own.some((p) => p.members.some((m) => hasAudio(m.clip)))) return { ...base, status: cam.clips.length ? 'no-audio' as const : 'no-overlap' as const, model: null, correction: null };
    if (!opts.isEnabled(cam.id)) return { ...base, status: 'disabled' as const, model: null, correction: null };
    const withSound = own.filter((p) => p.feat);
    if (!withSound.length) {
      const failed = cam.clips.some((c) => unreadable.has(c.id));
      return { ...base, status: failed ? 'unreadable' as const : 'silent' as const, model: null, correction: null };
    }
    const solved = own.filter((p) => pieceCorr.has(p.id));
    const model = own[0].clockOnly || own.length > 1 && own.every((p) => p.recorder) ? 'per-clip' as const : own.length > 1 ? 'per-anchor' as const : 'single' as const;
    if (own.every((p) => p.trust === 'anchor')) return { ...base, status: 'reference' as const, model: null, correction: null };
    if (!solved.length) {
      const status = own.some((p) => ambiguousOf.has(p.id)) || own.some((p) => triedOf.has(p.id) && edges.some((e) => e.a === p.id || e.b === p.id)) ? 'no-match' as const : 'no-overlap' as const;
      return { ...base, status, model: null, correction: null };
    }
    const first = solved.sort((a, b) => a.prior - b.prior)[0];
    const corr = pieceCorr.get(first.id)!;
    const steps = model === 'per-anchor' ? solved.map((p) => ({ from: p.prior, correction: pieceCorr.get(p.id)! })) : [];
    const far = Math.abs(corr) > 60 || own.some((p) => p.trust === 'none');
    return {
      ...base,
      steps,
      status: Math.max(...solved.map((p) => Math.abs(pieceCorr.get(p.id)!))) > 0.04 ? 'applied' as const : 'confirmed' as const,
      model: steps.length > 1 && Math.max(...steps.map((s) => s.correction)) - Math.min(...steps.map((s) => s.correction)) > TOLERANCE ? 'per-anchor' as const : model === 'per-anchor' ? 'single' as const : model,
      correction: corr,
      wideShift: far ? corr : null,
    };
  });

  // Сообщения.
  for (const r of results) {
    const cam = cameras.find((c) => c.id === r.cameraId)!;
    const own = pieces.filter((p) => p.cameraId === cam.id);
    const actions: IssueAction[] = own[0]?.members[0] ? [{ kind: 'show-clip', clipId: own[0].members[0].clip.id }] : [];
    const confirmed = r.anchors.filter((a) => a.role === 'confirm').length;
    const failed = cam.clips.filter((c) => unreadable.has(c.id));
    if (failed.length) {
      const names = failed.slice(0, 3).map((c) => c.name).join(', ');
      log(`Не удалось прочитать звук у ${cam.name}: ${failed.map((c) => c.name).join(', ')}`);
      issues.push(issue({
        severity: 'warning',
        cameraId: cam.id,
        title: `«${cam.name}»: не удалось прочитать звук (${failed.length})`,
        details: `${names}${failed.length > 3 ? '…' : ''}. Проверьте доступность файлов и воспроизведение звука. После этого повторите синхронизацию.`,
        actions: [{ kind: 'show-clip', clipId: failed[0].id }],
      }));
    }
    // Часы камер обычно расходятся на секунды — предупреждаем, когда камера ушла заметно, от 10 с.
    // Дату файла при копировании меняет и компьютер. О надёжности такого времени сообщаем отдельно.
    if (own.some(p => p.members.some(m => m.clip.clock?.source === 'file')) && (r.status === 'applied' || r.status === 'confirmed')) continue;
    if (r.status === 'applied' && r.correction !== null && Math.abs(r.correction) > 10 && !own.some((p) => p.trust === 'none')) {
      const tz = Math.abs(Math.abs(r.correction) / 3600 - Math.round(Math.abs(r.correction) / 3600)) < 0.25 && Math.abs(r.correction) > 1800;
      issues.push(issue({
        severity: 'warning',
        cameraId: cam.id,
        title: `«${cam.name}» найдена по звуку на ${formatDurationHuman(Math.abs(r.correction))} ${r.correction > 0 ? 'позже' : 'раньше'}, чем показывают её часы`,
        details: `Часы этой камеры были сбиты${tz ? ' — похоже, на ней другой часовой пояс' : ''}. ${evidence(confirmed)} Проверьте стыковку по картинке; отключить поправку можно в карточке камеры.`,
        actions,
      }));
    } else if ((r.status === 'applied' || r.status === 'confirmed') && own.some((p) => p.trust === 'none')) {
      issues.push(issue({
        severity: 'info',
        cameraId: cam.id,
        title: `«${cam.name}» встала по звуку`,
        details: `Дате на устройстве программа не верит, поэтому место найдено только по звуку. ${evidence(confirmed)}`,
        actions,
      }));
    } else if ((r.status === 'applied' || r.status === 'confirmed') && r.correction !== null && Math.abs(r.correction) > 1.5 && !own.some((p) => p.trust === 'none' || p.trust === 'anchor')) {
      // Расхождение больше точности часов (секунда), но меньше заметного сбоя: место по звуку точное,
      // а часы устройства расходятся с остальными — говорим, на сколько и в какую сторону.
      issues.push(issue({
        severity: 'info',
        cameraId: cam.id,
        title: `Часы «${cam.name}» ${r.correction > 0 ? 'отстают' : 'спешат'} на ${formatDurationHuman(Math.abs(r.correction))} относительно остальных камер`,
        details: `Положение выбрано по звуку. ${evidence(confirmed)} Перед съёмкой сверяйте часы камер и рекордеров.`,
        actions,
      }));
    } else if (r.status === 'no-match') {
      const ambiguous = own.some((p) => ambiguousOf.has(p.id));
      issues.push(issue({
        severity: 'warning',
        cameraId: cam.id,
        title: ambiguous ? `«${cam.name}»: звук похож на несколько мест съёмки` : `«${cam.name}» не нашлась по звуку`,
        details: ambiguous
          ? 'Музыка или речь повторяется, и звук этой камеры одинаково хорошо совпадает с разными местами. Программа не угадывает: камера осталась по своим часам. Отметьте контрольный кадр или подгоните её по хлопку.'
          : 'Общий звук с другими камерами есть, но уверенного совпадения по всей записи не нашлось. Камера осталась по своим часам — проверьте её по хлопку.',
        actions: [...actions, { kind: 'open-faq', anchor: 'manual-sync' }],
      }));
    } else if (r.status === 'no-overlap' && own.some((p) => p.trust === 'none')) {
      issues.push(issue({
        severity: 'warning',
        cameraId: cam.id,
        title: `«${cam.name}»: место не найдено`,
        details: 'Дате устройства верить нельзя, а общего звука с другими камерами не нашлось. Запись лежит в начале съёмки — поставьте её вручную по хлопку или отметьте контрольный кадр.',
        actions: [...actions, { kind: 'open-faq', anchor: 'manual-sync' }],
      }));
    } else if (r.status === 'silent') {
      issues.push(issue({
        severity: 'warning',
        cameraId: cam.id,
        title: `«${cam.name}»: в звуке тишина — сверить по звуку нельзя`,
        details: 'Звуковая дорожка есть, но в ней ничего не записано: встроенный микрофон был выключен или уровень записи стоял на нуле. Камера осталась по тайм-коду и часам. На следующих съёмках включите запись звука на каждой камере.',
        actions: [{ kind: 'open-faq', anchor: 'audio' }],
      }));
    }
  }
  // Две камеры с точным временем (контрольный кадр, тайм-код, отмеченный точным, или общий тайм-код)
  // расходятся по звуку — сообщаем, раскладку не трогаем.
  for (const e of edges) {
    const a = pieces[e.a];
    const b = pieces[e.b];
    const shared = e.sound !== undefined;
    if (!shared && (e.hard || a.trust !== 'anchor' || b.trust !== 'anchor')) continue;
    // Две камеры с экраном синхронизации звук уже уточнил — об этом сообщение выше.
    if (!shared && a.control && b.control && opts.isEnabled(a.cameraId) && opts.isEnabled(b.cameraId)) continue;
    const gap = shared ? e.sound! - e.d : e.d - (b.prior - a.prior);
    if (Math.abs(gap) > 0.06 + (a.recorder || b.recorder ? DRIFT_PER_SEC * Math.max(a.length, b.length) : 0)) {
      issues.push(issue({
        severity: 'info',
        cameraId: b.cameraId,
        title: `По звуку «${nameOf(b.cameraId)}» расходится с «${nameOf(a.cameraId)}» на ${formatDurationHuman(Math.abs(gap))}`,
        details: shared
          ? 'Тайм-код у них общий — звук совпал с ним до долей секунды, поэтому камеры стоят по тайм-коду. Скорее всего, они стояли далеко друг от друга: звук идёт около 340 м/с. Проверьте стыковку по картинке.'
          : 'У обеих камер точное время — тайм-код или контрольный кадр, поэтому раскладка не менялась. Скорее всего, камеры стояли далеко друг от друга: звук идёт около 340 м/с. Проверьте стыковку по картинке.',
        actions: [{ kind: 'open-faq', anchor: 'manual-sync' }],
      }));
    }
  }
  if (dropped.some((e) => !e.hard && e.support >= 3)) {
    issues.push(issue({
      severity: 'info',
      cameraId: null,
      title: 'Сверка по звуку нашла противоречие и разрешила его',
      details: 'Совпадения звука разных пар камер противоречили друг другу. Программа оставила те, что подтверждены в большем числе мест, а слабые отбросила.',
      actions: [],
    }));
  }

  for (const p of pieces) log(`место ${p.cameraId}#${p.id}: ${placed.has(p.id) ? `поправка ${(placed.get(p.id)! - p.prior).toFixed(3)} с` : 'по звуку не найдено'}`);

  // Клипы без сверки: звук не подтвердил их место или подтвердил с точностью хуже кадра. На таймлинии
  // такие клипы помечены, на дорожке — их число. Опорные камеры, клипы с жёсткой опорой (контрольный кадр,
  // тайм-код, отмеченный точным, общий тайм-код) и камеры, которым сверка по звуку отключена, не помечаются.
  const unsure: Record<string, UnsureReason> = {};
  // Не с чем сверить: в это время (с запасом поля поиска) не писало ни одно другое устройство со звуком. На лекции
  // пользователя последние два часа снимала одна камера — пометка «без сверки» на сотне её клипов только пугала.
  // Только у устройства, чьё место звук подтвердил по другим клипам: его часы проверены. Камера с часами на минуты
  // мимо по своим часам тоже выглядит одинокой — у неё это «звук не нашёл место», а не «не с чем сверить».
  const spanOf = (m: Member) => ({ s: m.p.start + (corrections[m.clip.id] ?? 0), e: m.p.end + (corrections[m.clip.id] ?? 0) });
  const sounding = pieces.flatMap((p) => p.members.filter((m) => hasAudio(m.clip)).map((m) => ({ id: m.clip.id, cam: p.cameraId, ...spanOf(m) })));
  const margin = Math.max(ALONE_MARGIN, opts.searchSec);
  const isAlone = (cameraId: string, m: Member) => {
    const { s, e } = spanOf(m);
    return !sounding.some((x) => x.cam !== cameraId && x.s < e + margin && x.e > s - margin);
  };
  const alone: string[] = [];
  // Звук не связал ни одной пары: время задаёт устройство главной группы, сравнивать его не с чем — его не помечаем.
  const lonely = (ordered[0]?.length ?? 0) <= 1;
  const mainCams = new Set((ordered[0] ?? []).map((n) => pieces[n].cameraId));
  for (const r of results) {
    if (r.status === 'disabled' || r.status === 'reference' || (lonely && mainCams.has(r.cameraId))) continue;
    const found = r.status === 'applied' || r.status === 'confirmed';
    for (const p of pieces) {
      if (p.cameraId !== r.cameraId) continue;
      for (const m of p.members) {
        const id = m.clip.id;
        // Замедленный клип уже помечен красным: его звук для сверки не годится, место — по тайм-коду камеры.
        if (fixedClips.has(id) || m.clip.captureFps !== null) continue;
        // Догадке и спорному куску недостаточно любой строки измерения: итоговое место должно
        // согласоваться с ней. Остальные клипы по-прежнему подтверждаются и принятой связью сборки.
        const needsProof = guessedIds.has(id) || disputedIds.has(id);
        const own = needsProof ? refined.confirmed.has(id) : refined.measured.has(id) || heard.has(id);
        if (!own && found && isAlone(r.cameraId, m)) {
          alone.push(id);
          continue;
        }
        if ((!hasAudio(m.clip) || unreadable.has(id) || r.status === 'silent' || r.status === 'no-audio') && !own) unsure[id] = 'no-sound';
        else if (apartClips.has(id)) unsure[id] = 'apart';
        else if (!found || ((guessedIds.has(id) || disputedIds.has(id)) && !own)) unsure[id] = 'not-found';
        else if (!own) unsure[id] = 'neighbours';
        else if (refined.rough.has(id)) unsure[id] = 'rough';
      }
    }
  }
  // Только одиночные клипы, у которых по итогам всех проходов осталась
  // привязка по соседям. Никаких изменений corrections, heard или unsure.
  if (audio.spectral && localRefs.size) {
    const abort = () => opts.shouldAbort?.() ?? false;
    for (const target of neighbours) {
      if (abort()) return abortedResult();
      if (unsure[target.clip.id] !== 'neighbours') continue;
      const end = target.start + target.clip.durationSec;
      const overlaps = sounding.filter(x => x.cam !== target.cameraId && x.s < end && x.e > target.start);
      if (overlaps.length !== 1) continue;
      const ref = localRefs.get(overlaps[0].id);
      if (!ref || unsure[ref.clip.id] !== 'apart') continue;
      const alternative = await reviewClip({ ...target, inherited: true }, [ref], audio.spectral, abort);
      if (abort()) return abortedResult();
      if (!alternative?.wave) continue;
      const at = target.start + alternative.shift;
      if (pieces.some(p => p.cameraId === target.cameraId && p.members.some(m => {
        if (m.clip.id === target.clip.id) return false;
        const span = spanOf(m);
        return Math.min(at + target.clip.durationSec, span.e) - Math.max(at, span.s) > .001;
      }))) continue;
      suggest(target, alternative, true);
    }
  }
  // В длинной записи общий звук может появиться только на несколько секунд.
  // Проверяем окончательную раскладку. На основании части записи предлагаем
  // сдвиг одного файла, не меняя группу, опоры и экспорт автоматически.
  if (audio.spectral) {
    const abort = () => opts.shouldAbort?.() ?? false;
    const manual = new Set(cameras.filter(c => c.manualShiftSec).map(c => c.id));
    const all: ReviewClip[] = [], targets: LongSource[] = [], bases: LongSource[] = [];
    const provisional = new Map<string, AudioCameraResult>();
    for (const p of pieces) for (const m of p.members) {
      const id = m.clip.id, source = got.get(id);
      const item = { clip: m.clip, cameraId: p.cameraId, start: spanOf(m).s };
      if (!source || !hasAudio(m.clip) || !opts.isEnabled(p.cameraId) || manual.has(p.cameraId) ||
          disputedIds.has(id) || apartClips.has(id) || m.clip.captureFps !== null || rechecksById[id]) {
        all.push(item);
        continue;
      }
      const entry = { ...item, audio: source };
      all.push(entry);
      if (!unsure[id] && trusted.has(p.id) && (heard.has(id) || refined.confirmed.has(id))) {
        bases.push(entry);
      } else if (m.clip.durationSec > 120 && (unsure[id] === 'not-found' || unsure[id] === 'neighbours') &&
          !p.control && !p.exact && p.trust !== 'anchor' && !fixedClips.has(id) &&
          !opts.fixed?.has(p.cameraId) && !opts.controlClips?.has(id) && opts.pre?.[id] === undefined) {
        targets.push(entry);
        // Уточнение могло измерить и применить поправку, даже если исходный
        // поиск не связал камеру. Проверяем только такой одиночный клип.
        // Сдвиги свыше 1,5 с требуют отдельного сообщения о часах камеры.
        const result = results.find(r => r.cameraId === p.cameraId);
        if (result?.status === 'no-overlap' && p.trust === 'clock' && refined.confirmed.has(id) &&
            !refined.rough.has(id) && Math.abs(corrections[id]) <= 1.5 && !ambiguousOf.has(p.id) &&
            !guessedIds.has(id) && cameras.find(c => c.id === p.cameraId)?.clips.length === 1) {
          provisional.set(id, result);
        }
      }
    }
    const proposals: Proposal[] = [];
    if (targets.length) opts.onPhase?.('long', 0, targets.length);
    for (const [i, target] of targets.entries()) {
      if (abort()) return abortedResult();
      const id = target.clip.id, result = provisional.get(id);
      const p = await reviewLong(target, bases, audio, abort, log, !!result);
      opts.onPhase?.('long', i + 1, targets.length);
      if (!p) continue;
      if (p.shift !== 0) proposals.push(p);
      else if (result) {
        result.status = Math.abs(corrections[id]) > .04 ? 'applied' : 'confirmed';
        result.model = 'single';
        result.correction = corrections[id];
        delete unsure[id];
        log(`Подтверждена поправка ${target.clip.name} по началу, середине и концу без изменения позиции`);
      }
    }
    if (abort()) return abortedResult();
    for (const p of proposals) {
      if (conflicts(p, all, proposals)) log(`Частотная сверка ${p.target.clip.name}: сдвиг пересекает соседнюю запись`);
      else suggest(p.target, p);
    }
  }

  for (const id of Object.keys(rechecksById)) unsure[id] ??= 'rough';
  opts.onPhase?.('finish');
  opts.onProgress?.(done + left, done + left);
  for (const r of results) r.accuracySec = refined.deviceAccuracy.get(r.cameraId) ?? null;
  return { cameras: results, corrections, issues, log: lines, ...(channelPairs.length ? { channelPairs } : {}), drift: refined.drift, ...(refined.clockLinks?.length ? { clockLinks: refined.clockLinks } : {}), accuracy: refined.accuracy, unsure, alone, rechecks: rechecksById };
}
