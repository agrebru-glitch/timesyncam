import type { Camera, ClipMeta, Issue, SyncResult, TimecodeTrust } from '../core/types.ts';
import { heardCameras, type AudioSyncResult, type SyncProgress } from '../core/audioSync.ts';
import { runSync } from '../core/sync.ts';
import type { ControlFrame, QrResult } from '../core/qrSync.ts';
import { applyRelocation, relocateFrames, type Relocation } from '../core/sync.ts';
import { cameraGroups, groupsSignature, splitByCamera } from '../core/split.ts';
import type { SoundLoading } from './previewAudio.ts';

export type Tab = 'sync' | 'errors' | 'faq';

// Как синхронизировать: только тайм-код и часы; затем ещё сверка по звуку;
// или сначала контрольные кадры с экрана синхронизации, затем тайм-код и звук.
export type SyncMode = 'audio' | 'timecode' | 'control';

// Что дал экран синхронизации на камере — для карточки камеры.
export interface ControlInfo {
  correction: number;
  precisionSec: number;
  transitions: number;
  frames: number;
}

export interface Viewport {
  start: number; // эпоха, левый край таймлинии
  secPerPx: number;
}

export interface Toast {
  id: number;
  text: string;
  revealPath?: string;
  supportLabel?: string;
}

export interface State {
  cameras: Camera[];
  version: number; // растёт при каждом изменении, которое требует синхронизации
  syncedVersion: number | null;
  sync: SyncResult | null;
  scanIssues: Issue[];
  tab: Tab;
  faqAnchor: string | null;
  viewMode: 'multi' | 'single';
  activeCameraId: string | null;
  selectedClipId: string | null;
  playhead: number | null;
  seekRevision: number;
  playing: boolean;
  viewport: Viewport | null;
  exportOpen: boolean;
  toasts: Toast[];
  tools: { ffprobe: boolean; ffmpeg: boolean } | null;
  update: { version: string } | null; // вышла новая версия — показываем окошко со ссылкой
  syncMode: SyncMode;
  syncMenuOpen: boolean;
  materialOrder: boolean; // дорожки по количеству материала (выбор в окне перед синхронизацией)
  orderAsk: SyncMode | null; // открыто окно «Расставить источники по продолжительности?» — режим, выбранный в меню
  audioRun: (SyncProgress & { frac: number; started: number; updated: number; phaseStarted: number; pausedMs: number }) | null;
  audio: AudioSyncResult | null;
  controlFrames: Record<string, ControlFrame>; // по клипу — где отмечен контрольный кадр
  qrResults: Record<string, QrResult | null>; // прочитанные экраны: ключ «клип@секунда»
  control: Record<string, ControlInfo> | null; // итог по камерам после синхронизации
  controlPre: Record<string, number>; // поправки клипов по экрану — для пересчёта после ручной подгонки
  controlFixed: string[]; // камеры, которые стоят по экрану точно и звуком не двигаются
  controlIssues: Issue[];
  qrRun: { done: number; total: number } | null;
  previewOn: boolean;
  soundOn: boolean; // звук предпросмотра: все слышимые дорожки на общих часах
  soundLoading: SoundLoading | null; // звук дорожек подгружается: при запуске курсор ждёт все дорожки
  // Фоновая работа, которая идёт дольше минуты, — в общем состоянии, а не в окне, где её начали: сменили вкладку
  // или закрыли окно экспорта — ход виден в строке состояния, а кнопка не даёт запустить второй раз.
  reportRun: { done: number; total: number } | null;
  correctDrift: boolean;
  useDrift: boolean;
  exportHint: boolean; // синхронизация закончилась — подсказка у кнопки «Экспорт»
  mix: { muted: string[]; solo: string[] }; // Mute и Solo дорожек — как в монтажке
  qrScreenOpen: boolean;
  controlHint: number | null; // подсказка «отметьте контрольный кадр»: номер показа, null — скрыта
  controlHintShown: boolean; // подсказка уже была — второй раз за запуск программы не показываем
  splitOffer: string | null; // дорожка с клипами разных камер: предложить разложить их по своим дорожкам
  splitDeclined: Record<string, string>; // дорожка → набор камер, который пользователь решил оставить вместе
}

let camSeq = 0;
// Имя дорожки по папке. Служебные папки карт памяти (CLIP, DCIM, PRIVATE, M4ROOT, 100GOPRO…) пропускаем —
// берём папку повыше, которую назвал человек.
// Служебные папки карт. Папки DCIM — номер и буквы производителя (100MSDCF, 100GOPRO, 100_PANA); папки из одних
// цифр («001», «002») называет оператор — по ним камеры и различаются.
const SERVICE_FOLDER = /^(clip|clips|dcim|private|m4root|avchd|bdmv|stream|xdroot|sub|thmbnl|general|contents|video|audio|\d{3}[a-z_]{1,8})$/i;
export function folderTitle(path: string | undefined): string | null {
  if (!path) return null;
  const parts = path.split(/[\\/]/).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^[a-z]:$/i.test(parts[i])) break;
    if (!SERVICE_FOLDER.test(parts[i])) return parts[i].slice(0, 40);
  }
  return null;
}

export function newCamera(index: number): Camera {
  camSeq += 1;
  return {
    id: `cam${Date.now().toString(36)}${camSeq}`,
    name: `Камера ${index}`,
    folders: [],
    clips: [],
    manualShiftSec: 0,
    timecodeTrust: 'auto',
    excludedClipIds: [],
    audioAssist: true,
    scanning: null,
  };
}

export const initialState: State = {
  cameras: [newCamera(1)],
  version: 0,
  syncedVersion: null,
  sync: null,
  scanIssues: [],
  tab: 'sync',
  faqAnchor: null,
  viewMode: 'multi',
  activeCameraId: null,
  selectedClipId: null,
  playhead: null,
  seekRevision: 0,
  playing: false,
  viewport: null,
  exportOpen: false,
  toasts: [],
  tools: null,
  update: null,
  syncMode: 'audio',
  syncMenuOpen: false,
  materialOrder: true,
  orderAsk: null,
  audioRun: null,
  audio: null,
  controlFrames: {},
  qrResults: {},
  control: null,
  controlPre: {},
  controlFixed: [],
  controlIssues: [],
  qrRun: null,
  previewOn: true,
  soundOn: true,
  soundLoading: null,
  reportRun: null,
  correctDrift: false,
  useDrift: false,
  exportHint: false,
  mix: { muted: [], solo: [] },
  qrScreenOpen: false,
  controlHint: null,
  controlHintShown: false,
  splitOffer: null,
  splitDeclined: {},
};

export type Action =
  | { type: 'add-camera'; camera?: Camera }
  | { type: 'remove-camera'; cameraId: string }
  | { type: 'merge-cameras'; intoId: string; fromId: string }
  | { type: 'rename-camera'; cameraId: string; name: string }
  | { type: 'scan-start'; cameraId: string }
  | { type: 'scan-progress'; cameraId: string; done: number; total: number }
  | { type: 'relocate'; plan: Relocation; issues: Issue[] }
  | { type: 'scan-done'; cameraId: string; clips: ClipMeta[]; folders: string[]; issues: Issue[] }
  | { type: 'set-trust'; cameraId: string; trust: TimecodeTrust }
  | { type: 'shift-camera'; cameraId: string; deltaSec?: number; absoluteSec?: number }
  | { type: 'exclude-clips'; cameraId: string; clipIds: string[] }
  | { type: 'restore-clips'; cameraId: string }
  | { type: 'synced'; result: SyncResult; fit: boolean }
  | { type: 'order-ask'; mode: SyncMode | null }
  | { type: 'material-order'; on: boolean }
  | { type: 'tab'; tab: Tab; faqAnchor?: string | null }
  | { type: 'view-mode'; mode: 'multi' | 'single'; cameraId?: string }
  | { type: 'select-clip'; clipId: string | null }
  | { type: 'playhead'; at: number }
  | { type: 'tick'; at: number; revision: number }
  | { type: 'play'; playing: boolean }
  | { type: 'viewport'; viewport: Viewport }
  | { type: 'export-open'; open: boolean }
  | ({ type: 'toast' } & Omit<Toast, 'id'>)
  | { type: 'toast-dismiss'; id: number }
  | { type: 'tools'; tools: { ffprobe: boolean; ffmpeg: boolean } }
  | { type: 'update'; update: { version: string } | null }
  | { type: 'sync-menu'; open: boolean }
  | { type: 'sync-mode'; mode: SyncMode }
  | { type: 'audio-start'; now: number }
  | { type: 'recheck'; clipId: string; apply: boolean; at: string }
  | { type: 'audio-progress'; progress: SyncProgress; now: number }
  | { type: 'audio-done'; result: AudioSyncResult | null }
  | { type: 'set-audio-assist'; cameraId: string; on: boolean }
  | { type: 'set-control'; frame: ControlFrame }
  | { type: 'clear-control'; clipId: string }
  | { type: 'qr-start'; total: number }
  | { type: 'qr-progress'; done: number }
  | { type: 'qr-result'; key: string; result: QrResult | null }
  | { type: 'qr-done'; control: Record<string, ControlInfo> | null; issues: Issue[]; pre: Record<string, number>; fixed: string[] }
  | { type: 'preview'; on: boolean }
  | { type: 'sound'; on: boolean }
  | { type: 'sound-loading'; loading: SoundLoading | null }
  | { type: 'report-run'; run: { done: number; total: number } | null }
  | { type: 'correct-drift'; enabled: boolean }
  | { type: 'use-drift'; enabled: boolean }
  | { type: 'export-hint'; show: boolean }
  | { type: 'mix'; cameraId: string; kind: 'mute' | 'solo' }
  | { type: 'clear-all' }
  | { type: 'qr-screen'; open: boolean }
  | { type: 'control-hint-close' }
  | { type: 'split-camera'; cameraId: string }
  | { type: 'split-decline'; cameraId: string };

let toastSeq = 0;

function mapCamera(state: State, id: string, fn: (c: Camera) => Camera): Camera[] {
  return state.cameras.map((c) => (c.id === id ? fn(c) : c));
}

export function reducer(state: State, a: Action): State {
  switch (a.type) {
    case 'add-camera':
      return { ...state, cameras: [...state.cameras, a.camera ?? newCamera(state.cameras.length + 1)] };
    case 'remove-camera': {
      const removed = state.cameras.find((c) => c.id === a.cameraId);
      const cameras = state.cameras.filter((c) => c.id !== a.cameraId);
      return {
        ...state,
        cameras: cameras.length ? cameras : [newCamera(1)],
        scanIssues: state.scanIssues.filter((i) => i.cameraId !== a.cameraId),
        version: removed && removed.clips.length ? state.version + 1 : state.version,
        activeCameraId: state.activeCameraId === a.cameraId ? null : state.activeCameraId,
        mix: { muted: state.mix.muted.filter((x) => x !== a.cameraId), solo: state.mix.solo.filter((x) => x !== a.cameraId) },
      };
    }
    case 'merge-cameras': {
      // Две дорожки одной камеры (одинаковый серийный номер) — в одну: карты одной камеры в разных подпапках.
      const from = state.cameras.find((c) => c.id === a.fromId);
      if (!from || a.intoId === a.fromId) return state;
      const cameras = state.cameras.filter((c) => c.id !== a.fromId).map((c) => {
        if (c.id !== a.intoId) return c;
        const known = new Set(c.clips.map((x) => x.path));
        return { ...c, clips: [...c.clips, ...from.clips.filter((x) => !known.has(x.path))], folders: [...new Set([...c.folders, ...from.folders])], excludedClipIds: [...c.excludedClipIds, ...from.excludedClipIds] };
      });
      return { ...state, cameras, version: state.version + 1, splitOffer: state.splitOffer === a.fromId ? null : state.splitOffer };
    }
    case 'rename-camera':
      return { ...state, cameras: mapCamera(state, a.cameraId, (c) => ({ ...c, name: a.name || c.name })) };
    case 'scan-start':
      return {
        ...state,
        cameras: mapCamera(state, a.cameraId, (c) => ({ ...c, scanning: { done: 0, total: 0 } })),
      };
    case 'relocate':
      // Клипы разложены по дорожкам своих камер в начале синхронизации — её результат уже учитывает перенос,
      // поэтому версия не меняется.
      return {
        ...state,
        cameras: applyRelocation(state.cameras, a.plan),
        controlFrames: relocateFrames(state.controlFrames, a.plan),
        scanIssues: [...state.scanIssues, ...a.issues],
        selectedClipId: a.plan.drops.find((d) => d.clipId === state.selectedClipId)?.keptClipId ?? state.selectedClipId,
      };
    case 'scan-progress':
      // Сообщение о ходе чтения может прийти уже после конца чтения — тогда его не учитываем.
      return { ...state, cameras: mapCamera(state, a.cameraId, (c) => (c.scanning ? { ...c, scanning: { done: a.done, total: a.total } } : c)) };
    case 'scan-done': {
      let added = 0;
      const cameras = mapCamera(state, a.cameraId, (c) => {
        const known = new Set(c.clips.map((x) => x.path));
        const fresh = a.clips.filter((x) => !known.has(x.path));
        added = fresh.length;
        // Дорожка со стандартным именем берёт имя папки, как её назвал оператор: «CAM 01», «Звук петлички».
        const title = c.clips.length === 0 && fresh.length > 0 && /^(Камера|Звук) \d+$/.test(c.name) ? folderTitle(a.folders[0]) : null;
        // Две дорожки с одним именем ничего не говорят: если имя занято, к нему — номер.
        const taken = new Set(state.cameras.filter((x) => x.id !== c.id).map((x) => x.name));
        let named = title;
        for (let n = 2; named && taken.has(named); n++) named = `${title} (${n})`;
        return { ...c, name: named ?? c.name, clips: [...c.clips, ...fresh], folders: [...new Set([...c.folders, ...a.folders])], scanning: null };
      });
      // Появилась третья дорожка с клипами — один раз за запуск напоминаем про контрольный кадр.
      const wasEmpty = !state.cameras.find((c) => c.id === a.cameraId)?.clips.length;
      const nowFilled = !!cameras.find((c) => c.id === a.cameraId)?.clips.length;
      const thirdTrack = !state.controlHintShown && wasEmpty && nowFilled && cameras.filter((c) => c.clips.length).length >= 3;
      // На дорожку попали клипы разных камер — предлагаем разложить их по своим дорожкам (если именно эти камеры
      // пользователь уже решил оставить вместе — не спрашиваем снова).
      const target = cameras.find((c) => c.id === a.cameraId);
      const groups = target && added ? cameraGroups(target) : [];
      const offer = groups.length > 1 && state.splitDeclined[a.cameraId] !== groupsSignature(groups) ? a.cameraId : state.splitOffer;
      return {
        ...state,
        cameras,
        scanIssues: [...state.scanIssues, ...a.issues],
        version: added ? state.version + 1 : state.version,
        controlHint: thirdTrack ? (state.controlHint ?? 0) + 1 : state.controlHint,
        controlHintShown: state.controlHintShown || thirdTrack,
        splitOffer: offer,
      };
    }
    case 'set-trust':
      return { ...state, cameras: mapCamera(state, a.cameraId, (c) => ({ ...c, timecodeTrust: a.trust })), version: state.version + 1 };
    case 'shift-camera':
      // Ручная подгонка не сбрасывает синхронизацию: результат пересчитывается сразу.
      return {
        ...state,
        cameras: mapCamera(state, a.cameraId, (c) => ({
          ...c,
          manualShiftSec: a.absoluteSec !== undefined ? a.absoluteSec : c.manualShiftSec + (a.deltaSec ?? 0),
        })),
      };
    case 'exclude-clips':
      return {
        ...state,
        cameras: mapCamera(state, a.cameraId, (c) => ({ ...c, excludedClipIds: [...new Set([...c.excludedClipIds, ...a.clipIds])] })),
        selectedClipId: a.clipIds.includes(state.selectedClipId ?? '') ? null : state.selectedClipId,
      };
    case 'restore-clips':
      return { ...state, cameras: mapCamera(state, a.cameraId, (c) => ({ ...c, excludedClipIds: [] })) };
    case 'synced': {
      let viewport = state.viewport;
      if (a.fit && a.result.end > a.result.start) {
        const span = a.result.end - a.result.start;
        viewport = { start: a.result.start - span * 0.02, secPerPx: (span * 1.04) / 1100 };
      }
      return {
        ...state,
        sync: a.result,
        syncedVersion: state.version,
        viewport,
        // После синхронизации курсор должен стоять внутри съёмки, а не там, где были клипы до сдвига.
        playhead: !a.result.placements.length
          ? state.playhead
          : state.playhead === null || (a.fit && (state.playhead < a.result.start || state.playhead > a.result.end))
            ? a.result.start
            : state.playhead,
      };
    }
    case 'tab':
      return { ...state, tab: a.tab, faqAnchor: a.faqAnchor ?? null };
    case 'view-mode':
      return { ...state, viewMode: a.mode, activeCameraId: a.cameraId ?? state.activeCameraId };
    case 'select-clip':
      return { ...state, selectedClipId: a.clipId };
    case 'playhead':
      return { ...state, playhead: a.at, seekRevision: state.seekRevision + 1 };
    case 'tick':
      return state.playing && a.revision === state.seekRevision ? { ...state, playhead: a.at } : state;
    case 'play':
      return { ...state, playing: a.playing };
    case 'viewport':
      return { ...state, viewport: a.viewport };
    case 'export-open':
      return { ...state, exportOpen: a.open, exportHint: a.open ? false : state.exportHint };
    case 'toast':
      toastSeq += 1;
      return { ...state, toasts: [...state.toasts.slice(-2), { id: toastSeq, text: a.text, revealPath: a.revealPath, supportLabel: a.supportLabel }] };
    case 'toast-dismiss':
      return { ...state, toasts: state.toasts.filter((t) => t.id !== a.id) };
    case 'tools':
      return { ...state, tools: a.tools };
    case 'update':
      return { ...state, update: a.update };
    case 'sync-menu':
      return { ...state, syncMenuOpen: a.open };
    case 'order-ask':
      return { ...state, orderAsk: a.mode, syncMenuOpen: false };
    case 'material-order':
      return { ...state, materialOrder: a.on };
    case 'sync-mode':
      return { ...state, syncMode: a.mode };
    case 'recheck': {
      const { audio, sync } = state;
      const id = a.clipId, r = audio?.rechecks?.[id];
      if (!audio || !sync || !r || a.apply === r.applied || !canExport(state)) return state;
      const current = sync.placements.find(p => p.clipId === id);
      const ref = sync.placements.find(p => p.clipId === r.refId);
      // Не оставляем ранее применённую поправку без исходной опоры.
      const dependent = Object.values(audio.rechecks ?? {}).some(other => other.applied && other.refId === id);
      const corrections = { ...audio.corrections };
      if (a.apply) corrections[id] = (r.original ?? 0) + r.shift;
      else if (r.original === null) delete corrections[id];
      else corrections[id] = r.original;
      const next = runSync(state.cameras, corrections, new Set([...heardCameras(audio), ...state.controlFixed]), audio.channelPairs);
      const positions = new Map(next.placements.map(p => [p.clipId, p]));
      const moved = positions.get(id);
      let blocked: string | undefined;
      if (!current) blocked = 'Сначала верните клип на таймлинию.';
      else if (dependent) blocked = 'Клип служит опорой для другой поправки. Сначала отмените её.';
      else if (a.apply && (!ref || Math.abs(current.start - ref.start - (r.start - r.refStart)) > .001))
        blocked = 'Положение клипа или опоры изменилось. Повторите синхронизацию.';
      else if (!moved || next.placements.length !== sync.placements.length || sync.placements.some(p => {
        const q = positions.get(p.clipId);
        const delta = p.clipId === id ? (a.apply ? r.shift : -r.shift) : 0;
        return !q || Math.abs(q.start - p.start - delta) > .001 || Math.abs(q.end - p.end - delta) > .001;
      })) blocked = 'Не удалось сдвинуть только этот клип. Положение сохранено.';
      else if (a.apply && next.placements.some(p => p.clipId !== id && p.cameraId === moved.cameraId &&
        Math.min(p.end, moved.end) - Math.max(p.start, moved.start) > .001))
        blocked = 'Сдвиг создаст наложение на соседний клип. Положение сохранено.';
      const action = a.apply ? 'apply' as const : 'undo' as const;
      const before = current?.start ?? null, after = blocked ? before : moved!.start;
      const history = [...r.history, { at: a.at, action, before, after, blocked }];
      const rechecks = { ...audio.rechecks, [id]: { ...r, applied: blocked ? r.applied : a.apply, history } };
      const log = [...(audio.log ?? []), `Повторная сверка ${id} ${action} ${before} → ${after} ${blocked ?? ''}`];
      const updated = { ...state, sync: blocked ? sync : next,
        audio: { ...audio, corrections: blocked ? audio.corrections : corrections, rechecks, log } };
      return reducer(updated, { type: 'toast', text: blocked ?? (a.apply ? 'Клип сдвинут. Проверьте стык.' : 'Исходное положение восстановлено.') });
    }
    case 'audio-start':
      return { ...state, audioRun: { done: 0, total: 0, frac: 0, started: a.now, updated: a.now, phaseStarted: a.now, pausedMs: 0 }, audio: null, exportHint: false };
    case 'audio-progress': {
      if (!state.audioRun) return state;
      const { done, total, activity } = a.progress;
      // Оценка оставшейся работы уточняется по ходу; полоса на кнопке назад не откатывается.
      const share = state.correctDrift ? .9 : .99;
      const progress = activity?.phase === 'drift' && activity.count
        ? .9 + .09 * activity.completed / activity.count
        : total ? Math.min(share, done / total * (state.correctDrift ? share : 1)) : 0;
      const frac = Math.max(state.audioRun.frac, progress);
      const prev = state.audioRun;
      const pause = prev.activity?.pause === 'paused' ? a.now - prev.updated : 0;
      const phaseStarted = prev.activity?.phase === activity?.phase ? prev.phaseStarted + pause : a.now;
      return { ...state, audioRun: { done, total, activity, frac, started: prev.started, updated: a.now,
        phaseStarted, pausedMs: prev.pausedMs + pause } };
    }
    case 'audio-done':
      return { ...state, audioRun: null, audio: a.result, useDrift: !!a.result?.driftReview?.some(r => r.ok) };
    case 'set-control':
      return { ...state, controlFrames: { ...state.controlFrames, [a.frame.clipId]: a.frame }, version: state.version + 1, controlHint: null };
    case 'clear-control': {
      const next = { ...state.controlFrames };
      delete next[a.clipId];
      return { ...state, controlFrames: next, version: state.version + 1 };
    }
    case 'qr-start':
      return { ...state, qrRun: { done: 0, total: a.total } };
    case 'qr-progress':
      return { ...state, qrRun: state.qrRun ? { ...state.qrRun, done: a.done } : null };
    case 'qr-result':
      return { ...state, qrResults: { ...state.qrResults, [a.key]: a.result } };
    case 'qr-done':
      return { ...state, qrRun: null, control: a.control, controlIssues: a.issues, controlPre: a.pre, controlFixed: a.fixed };
    case 'preview':
      return { ...state, previewOn: a.on };
    case 'sound':
      return { ...state, soundOn: a.on };
    case 'sound-loading':
      return { ...state, soundLoading: a.loading };
    case 'report-run':
      return { ...state, reportRun: a.run };
    case 'correct-drift':
      return { ...state, correctDrift: a.enabled };
    case 'use-drift':
      return { ...state, useDrift: a.enabled, correctDrift: a.enabled };
    case 'export-hint':
      return { ...state, exportHint: a.show };
    case 'mix': {
      const key = a.kind === 'mute' ? 'muted' : 'solo';
      const list = state.mix[key];
      return { ...state, mix: { ...state.mix, [key]: list.includes(a.cameraId) ? list.filter((x) => x !== a.cameraId) : [...list, a.cameraId] } };
    }
    case 'clear-all':
      // Новый проект: дорожки, клипы, синхронизация и отметки уходят; настройки программы остаются. Файлы на диске
      // не трогаются — программа их только читала.
      return {
        ...initialState,
        cameras: [newCamera(1)],
        version: state.version + 1,
        tools: state.tools,
        update: state.update,
        syncMode: state.syncMode,
        previewOn: state.previewOn,
        soundOn: state.soundOn,
        controlHintShown: state.controlHintShown,
      };
    case 'split-camera': {
      const { cameras, moved } = splitByCamera(state.cameras, a.cameraId, (name) => ({ ...newCamera(state.cameras.length + 1), name }));
      if (!moved.size) return { ...state, splitOffer: null };
      // Отметки контрольного кадра едут вместе с клипом.
      const controlFrames = Object.fromEntries(Object.entries(state.controlFrames).map(([k, f]) => [k, moved.has(f.clipId) ? { ...f, cameraId: moved.get(f.clipId)! } : f]));
      return { ...state, cameras, controlFrames, splitOffer: null, version: state.version + 1 };
    }
    case 'split-decline': {
      const cam = state.cameras.find((c) => c.id === a.cameraId);
      return { ...state, splitOffer: null, splitDeclined: cam ? { ...state.splitDeclined, [a.cameraId]: groupsSignature(cameraGroups(cam)) } : state.splitDeclined };
    }
    case 'qr-screen':
      return { ...state, qrScreenOpen: a.open };
    case 'control-hint-close':
      return { ...state, controlHint: null };
    case 'set-audio-assist':
      return { ...state, cameras: mapCamera(state, a.cameraId, (c) => ({ ...c, audioAssist: a.on })), version: state.version + 1 };
  }
}

export function needsSync(s: State): boolean {
  const hasClips = s.cameras.some((c) => c.clips.length > 0);
  return hasClips && s.syncedVersion !== s.version;
}

export function isScanning(s: State): boolean {
  return s.cameras.some((c) => c.scanning !== null);
}

export function canExport(s: State): boolean {
  return !!s.sync && !needsSync(s) && !isScanning(s) && !s.audioRun && !s.qrRun && s.sync.placements.length > 0;
}

// Слышна ли дорожка в предпросмотре: есть Solo — только дорожки с Solo, иначе все, кроме Mute.
export function audible(mix: State['mix'], cameraId: string): boolean {
  return mix.solo.length ? mix.solo.includes(cameraId) : !mix.muted.includes(cameraId);
}
