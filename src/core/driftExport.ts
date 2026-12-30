// Решение о темпе принимается один раз. Плеер и экспорт используют одну и ту же копию.
// Оригинальная расстановка сохраняется, при изменении темпа неподвижна середина записи.
import type { Camera, ClipMeta, Placement, SyncResult } from './types.ts';
import { CHECK_SPREAD, conflictingCopies, type ClockConflict } from './driftPairs.ts';
export { CHECK_SPREAD } from './driftPairs.ts';
import type { AudioSyncResult } from './audioSync.ts';

export const DRIFT_FOLDER = 'TimesynCam Drift';

export interface DriftReview extends DriftRendered {
  ratio: number;
  // Привязка действительна только для исходной расстановки, на которой проверяли звук.
  start: number;
  refs: { clipId: string; start: number }[];
  stamp?: string;
  conflict?: ClockConflict;
}

export interface DriftCheck {
  refId: string; // клип-опора: расхождение копии с одной и той же опорой должно быть одинаковым по всей длине
  refPath: string; // запись, звучащая в тот же момент (лучше — камера: её время и есть шкала таймлинии)
  refChannel: number;
  refAudioStart?: number; // где в опорном клипе начинается звук (у части телефонов — позже видео)
  at: number; // момент внутри копии, секунды
  refAt: number; // где этот звук должен быть в опорной записи
}

export interface DriftJob {
  clipId: string;
  deviceId: string;
  path: string;
  ratio: number; // во сколько раз копия длиннее оригинала
  ppm: number;
  outName: string; // относительное имя, каталог для размещения назначает основной процесс
  checkSec?: number;
  durationSec?: number; // расчётная длина копии
  checks: DriftCheck[];
}

export interface DriftRendered {
  clipId: string;
  ok: boolean;
  outPath?: string;
  durationSec?: number;
  checked: number; // в скольких местах копию удалось проверить по звуку
  residualMs: number | null; // наибольшее расхождение копии с опорой в этих местах
  spreadMs?: number | null; // насколько расхождение с одной и той же опорой меняется по длине копии
  reason?: string;
}

// Секунд звука в одной проверке: в гулком зале на 4 с пик тонул в отражениях и копии не проверялись вовсе.
// Неверный коэффициент внутри куска почти не виден (17 ppm за 8 с — 0,14 мс), он виден по разным местам копии.
export const CHECK_LEN = 8;
const CHECK_AT = [0.05, 0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 0.95];
export const CHECK_MIN = 2; // копию нужно проверить хотя бы в двух местах
// Ход часов исправлен, если расхождение копии с одной и той же опорой одинаково по всей длине — до четверти
// кадра. Само расхождение может быть и больше: запись по звуку стоит по согласию всех камер, а камеры стоят
// на разном расстоянии от звука. Но и у видео свои часы: камеры расходятся между собой на единицы ppm (на
// съёмке тестера — до 10), поэтому допуск растёт с расстоянием между точками. Проверка ловит грубые ошибки
// хода — вроде ложных 265 ppm у PluralEyes; сам ход точно меряет сверка по всем записям сразу.
const CAMERA_DRIFT = 10e-6;
export const CHECK_OFFSET = 0.1; // дальше 0,1 с от расчётного места — что-то не так с самим местом, копию не ставим

export interface CheckVerdict {
  ok: boolean;
  checked: number;
  worst: number | null; // наибольшее расхождение, с
  spread: number | null; // разброс расхождений с одной опорой, с
  reason?: string;
}

export function judgeCopy(lags: { refId: string; at: number; lag: number }[]): CheckVerdict {
  const checked = lags.length;
  if (checked < CHECK_MIN) return { ok: false, checked, worst: null, spread: null, reason: 'копию не удалось проверить по звуку' };
  const worst = Math.max(...lags.map((l) => Math.abs(l.lag)));
  const byRef = new Map<string, typeof lags>();
  for (const l of lags) byRef.set(l.refId, [...(byRef.get(l.refId) ?? []), l]);
  const groups = [...byRef.values()].filter((g) => g.length >= 2);
  // Если опоры в каждом месте разные, их собственный разброс добавляется — допуск вдвое.
  const sets = groups.length ? groups : [lags];
  const base = groups.length ? CHECK_SPREAD : 2 * CHECK_SPREAD;
  let spread = 0;
  for (const g of sets) {
    const range = Math.max(...g.map((l) => l.lag)) - Math.min(...g.map((l) => l.lag));
    const span = Math.max(...g.map((l) => l.at)) - Math.min(...g.map((l) => l.at));
    spread = Math.max(spread, range);
    if (range > base + CAMERA_DRIFT * span) return { ok: false, checked, worst, spread: range, reason: `по длине копия расходится с видео на ${Math.round(range * 1000)} мс — ход часов измерен неточно` };
  }
  if (worst > CHECK_OFFSET) return { ok: false, checked, worst, spread, reason: `копия стоит в ${Math.round(worst * 1000)} мс от расчётного места` };
  return { ok: true, checked, worst, spread };
}

export interface PairedLag {
  refId: string;
  at: number;
  before: number;
  lag: number;
}

// Сравниваем в пределах одной камеры. Разные расстояния до микрофонов дают разные постоянные задержки.
function coversRecording(times: number[], duration: number) {
  return times.length >= 4 && times.at(-1)! - times[0] >= duration * 0.55 &&
    times[0] >= 0 && times.at(-1)! < duration &&
    new Set(times.map(t => Math.floor(3 * t / duration))).size === 3;
}

export function canVerify(checks: DriftCheck[], duration: number, len: number): boolean {
  return checks.some(c => coversRecording(checks.filter(r => r.refId === c.refId)
    .map(r => r.at + len / 2).sort((a, b) => a - b), duration));
}

export function judgeImprovement(points: PairedLag[], duration: number, ratio: number, len = CHECK_LEN): CheckVerdict {
  const verdict = judgeCopy(points);
  if (!verdict.ok) return verdict;
  const reject = (reason: string) => ({ ...verdict, ok: false, reason });
  const varianceSum = (xs: number[]) => {
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    return xs.reduce((s, x) => s + (x - mean) ** 2, 0);
  };
  let confirmed = false;
  for (const id of new Set(points.map(p => p.refId))) {
    const group = points.filter(p => p.refId === id).sort((a, b) => a.at - b.at);
    const times = group.map(p => p.at + len / 2);
    if (times.some((t, i) => i && t - times[i - 1] < len)) return reject('контрольные участки пересекаются');
    if (times.length < 2) continue;
    const before = group.map(p => p.before);
    const original = varianceSum(before);
    const after = varianceSum(group.map(p => p.lag));
    // Допуск на шум корреляции в полмиллисекунды.
    const noise = group.length * 0.0005 ** 2;
    if (after > original + noise) return reject('после поправки разброс задержки вырос');
    if (!coversRecording(times, duration)) continue;
    const slope = 1 - 1 / ratio;
    const predicted = varianceSum(before.map((x, i) => x - times[i] * slope));
    // Даже при хорошем общем результате скорость могла измениться после паузы.
    // Сравниваем сдвиги между соседними третями записи с ожидаемыми.
    const thirds = [0, 1, 2].map(n => {
      const part = group.filter((_, i) => Math.floor(3 * times[i] / duration) === n);
      return {
        at: part.reduce((s, p) => s + p.at, 0) / part.length,
        delay: part.reduce((s, p) => s + p.before, 0) / part.length,
      };
    });
    for (let i = 1; i < thirds.length; i++) {
      const expected = (thirds[i].at - thirds[i - 1].at) * slope;
      const measured = thirds[i].delay - thirds[i - 1].delay;
      if (Math.abs(measured - expected) > Math.max(0.001, Math.abs(expected) / 2)) {
        return reject('скорость расхождения меняется по ходу записи');
      }
    }
    // Сравниваем с постоянной задержкой и с одним скачком, не подбирая новую скорость по контролю.
    let step = original;
    for (let i = 1; i < before.length; i++) {
      step = Math.min(step, varianceSum(before.slice(0, i)) + varianceSum(before.slice(i)));
    }
    if (!(original > noise && Math.max(predicted, after) < original / 4 && predicted < step)) {
      return reject('равномерный уход часов не подтверждён по звуку');
    }
    confirmed = true;
  }
  return confirmed ? verdict : reject('не удалось проверить начало, середину и конец записи по одной опоре');
}

const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;
const hasSound = (c: ClipMeta) => c.audioChannels > 0 && c.captureFps === null;

// Начало выровненной копии на таймлинии: запись стояла по середине.
export function copyStart(p: Placement, clip: ClipMeta, ratio: number): number {
  return p.start - ((ratio - 1) * clip.durationSec) / 2;
}

export function driftJobs(cameras: Camera[], sync: SyncResult, audio: AudioSyncResult | null): DriftJob[] {
  const apply = new Map((audio?.drift ?? []).filter((d) => d.apply).map((d) => [d.cameraId, d]));
  if (!apply.size) return [];
  const clipOf = new Map(cameras.flatMap((c) => c.clips.map((k) => [k.id, k] as const)));
  const deviceOf = (p: Placement) => p.timeCameraId ?? p.cameraId;
  // Опора для проверки: камера с видео, а без неё — звук без хода часов.
  const refs = sync.placements
    .map((p) => ({ p, clip: clipOf.get(p.clipId)! }))
    .filter((r) => r.clip && hasSound(r.clip) && !apply.has(deviceOf(r.p)))
    .sort((a, b) => Number(b.clip.hasVideo) - Number(a.clip.hasVideo));
  const jobs: DriftJob[] = [];
  const taken = new Set<string>();
  const nameOf = (id: string) => (cameras.find((c) => c.id === id)?.name ?? 'Звук').replace(/[\\/:*?"<>|]/g, '_').trim() || 'Звук';
  for (const p of sync.placements) {
    const device = deviceOf(p);
    const d = apply.get(device);
    const clip = clipOf.get(p.clipId);
    if (!d || !clip || clip.hasVideo || !hasSound(clip)) continue;
    const ratio = 1 + d.ppm * 1e-6;
    const start = copyStart(p, clip, ratio);
    const added = clip.durationSec * (ratio - 1);
    // Копии — по папкам дорожек: у двух рекордеров или двух карт одной петлички имена файлов совпадают.
    const stem = `${nameOf(device)}/${baseName(clip.name).replace(/\.[^.]+$/, '')}_drift${added >= 0 ? '+' : '-'}${Math.abs(added).toFixed(3)}s`;
    let outName = `${stem}.wav`;
    for (let n = 2; taken.has(outName.toLowerCase()); n++) outName = `${stem} (${n}).wav`;
    taken.add(outName.toLowerCase());
    const length = clip.durationSec * ratio;
    // Опоры — в порядке предпочтения: камеры, потом звук без хода часов, дольше всего звучащие вместе с копией.
    // Так одна и та же опора проходит через всю копию, и по ней виден остаток хода часов.
    const together = (r: (typeof refs)[number]) => Math.min(start + length, r.p.start + r.clip.durationSec) - Math.max(start, r.p.start);
    const mine = refs.filter((r) => together(r) > CHECK_LEN + 1).sort((a, b) => Number(b.clip.hasVideo) - Number(a.clip.hasVideo) || together(b) - together(a));
    // Не подтверждаем оценку её собственными измерениями. Исключаем пересечения
    // на обеих шкалах времени — оригинала и копии. Границы включают запас на поиск пика.
    const fit = d.fitWindows?.[clip.id] ?? [];
    const plan = (len: number) => {
      const checks: DriftCheck[] = [];
      const blocked = fit.map(([a, b]) => ({
        lo: Math.min(a * ratio, a + added / 2) - len - 0.25,
        hi: Math.max(b * ratio, b + added / 2) + 0.25,
      })).sort((a, b) => a.lo - b.lo);
      const merged: typeof blocked = [];
      for (const range of blocked) {
        const last = merged.at(-1);
        if (last && last.hi >= range.lo) last.hi = Math.max(last.hi, range.hi);
        else merged.push(range);
      }
      let next = 0;
      for (const f of CHECK_AT) {
        const centre = f * length - len / 2;
        const hit = merged.find(r => r.lo < centre && centre < r.hi);
        const choices = hit ? [hit.lo, hit.hi].sort((a, b) => Math.abs(a - centre) - Math.abs(b - centre)) : [centre];
        for (const at of choices) {
          if (at < next || at + len > length || Math.abs(at - centre) > length / 20) continue;
          const T = start + at;
          const refsHere = mine.filter(r => r.p.start <= T - 0.2 && r.p.start + r.clip.durationSec >= T + len + 0.2).slice(0, 3);
          if (!refsHere.length) continue;
          for (const ref of refsHere) {
            checks.push({ refId: ref.clip.id, refPath: ref.clip.path, refChannel: 0, refAudioStart: ref.clip.audioStartSec ?? 0, at, refAt: T - ref.p.start });
          }
          next = at + len;
          break;
        }
      }
      return checks;
    };
    // Длину выбираем до чтения звука. После неудачного замера не перебираем варианты.
    let checkSec = CHECK_LEN;
    let checks = plan(checkSec);
    if (!canVerify(checks, length, checkSec)) {
      checkSec = 6;
      checks = plan(checkSec);
    }
    jobs.push({ clipId: clip.id, deviceId: device, path: clip.path, ratio, ppm: d.ppm, outName, checks, checkSec, durationSec: length });
  }
  return jobs;
}

// Камеры и раскладка, где выровненные записи заменены копиями: в XML пойдут копии на своих местах.
export function withDriftCopies(cameras: Camera[], sync: SyncResult, jobs: Pick<DriftJob, 'clipId' | 'ratio'>[], done: DriftRendered[]): { cameras: Camera[]; sync: SyncResult } {
  const ok = new Map(done.filter((r) => r.ok && r.outPath && r.durationSec).map((r) => [r.clipId, r]));
  const jobOf = new Map(jobs.map((j) => [j.clipId, j]));
  const clipOf = new Map(cameras.flatMap((c) => c.clips.map((k) => [k.id, k] as const)));
  const outCameras = cameras.map((c) => ({
    ...c,
    clips: c.clips.map((k) => {
      const r = ok.get(k.id);
      if (!r) return k;
      return { ...k, audioStartSec: 0, proxyPath: null, path: r.outPath!, name: baseName(r.outPath!), durationSec: r.durationSec!, recordedSec: r.durationSec!, sizeBytes: Math.round(k.sizeBytes * jobOf.get(k.id)!.ratio) };
    }),
  }));
  const placements = sync.placements.map((p) => {
    const r = ok.get(p.clipId);
    if (!r) return p;
    const start = copyStart(p, clipOf.get(p.clipId)!, jobOf.get(p.clipId)!.ratio);
    return { ...p, start, end: start + r.durationSec! };
  });
  return {
    cameras: outCameras,
    sync: { ...sync, placements, start: Math.min(...placements.map((p) => p.start)), end: Math.max(...placements.map((p) => p.end)) },
  };
}

// Изменение темпа не должно создавать новых наложений. Учитываем и случай, когда сосед не пройдёт проверку.
export function unsafeJoins(sync: SyncResult, jobs: Pick<DriftJob, 'clipId' | 'durationSec' | 'ratio'>[]): Set<string> {
  const grow = new Map(jobs.map(j => [j.clipId, Math.max(0, (j.durationSec ?? 0) * (1 - 1 / j.ratio) / 2)]));
  const result = new Set<string>();
  const last = new Map<string, Placement>();
  for (const p of [...sync.placements].sort((a, b) => a.start - b.start)) {
    const key = p.cameraId + '/' + p.lane;
    const prev = last.get(key);
    if (prev) {
      const a = grow.get(prev.clipId) ?? 0, b = grow.get(p.clipId) ?? 0;
      if (a + b > Math.max(0, p.start - prev.end) + 1 / 48000) {
        if (a) result.add(prev.clipId);
        if (b) result.add(p.clipId);
      }
    }
    if (!prev || p.end > prev.end) last.set(key, p);
  }
  return result;
}

export function driftView(cameras: Camera[], sync: SyncResult | null, audio: AudioSyncResult | null, enabled: boolean) {
  const positions = new Map(sync?.placements.map(p => [p.clipId, p.start]));
  const valid = (p: { clipId: string; start: number }) => positions.get(p.clipId) === p.start;
  const candidates = (audio?.driftReview ?? []).filter(r => r.ok && r.outPath && r.durationSec && valid(r) && r.refs.every(valid));
  // После ручной правки сосед мог сдвинуться вплотную к уже проверенной записи.
  const unsafe = sync && candidates.length ? unsafeJoins(sync, candidates) : null;
  const safe = candidates.filter(r => !unsafe?.has(r.clipId));
  const blocked = conflictingCopies(audio?.clockLinks ?? [], sync?.placements ?? [], safe);
  const available = safe.filter(r => !blocked.has(r.clipId));
  const active = enabled && sync ? available : [];
  const view = sync && active.length ? withDriftCopies(cameras, sync, active, active) : { cameras, sync };
  return { ...view, available, active };
}
