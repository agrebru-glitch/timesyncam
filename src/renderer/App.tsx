import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { startupSupportNotice } from './supportNotice.ts';
import { fileTimeIssues } from './issueFilters.ts';
import type { Dispatch } from 'react';
import type { ClipMeta, Issue, Placement } from '../core/types.ts';
import { applyRelocation, pilePlacements, planRelocation, relocateFrames, relocationIssues, runSync } from '../core/sync.ts';
import { AUDIO_SEARCH_SEC, heardCameras } from '../core/audioSync.ts';
import { controlCorrections } from '../core/qrSync.ts';
import type { ControlFrame, QrResult } from '../core/qrSync.ts';
import { defaultTimelineRate } from '../core/fcp7.ts';
import { rateValue } from '../core/timecode.ts';
import { pluralRu } from '../core/format.ts';
import { api } from './api.ts';
import { audible, canExport, initialState, isScanning, needsSync, newCamera, reducer } from './state.ts';
import { videoReady, videoStarved } from './previewVideo.ts';
import { previewAudio } from './previewAudio.ts';
import { playNotifySound } from './notifySound.ts';
import { driftView } from '../core/driftExport.ts';
import { audioByChannel } from '../core/channels.ts';
import type { Action, ControlInfo, State, SyncMode } from './state.ts';
import { QrScreen } from './components/QrScreen.tsx';
import { SyncMenu } from './components/SyncMenu.tsx';
import { SyncDetails } from './components/SyncDetails.tsx';
import { IconExport, IconHeart, IconTelegram, IconLock, IconQr, IconSync, IconX, LogoMark } from './icons.tsx';
import { CameraPanel } from './components/CameraPanel.tsx';
import { Viewer } from './components/Viewer.tsx';
import { Timeline } from './components/Timeline.tsx';
import { ErrorsPage, type IssueView } from './components/ErrorsPage.tsx';
import { FaqPage } from './components/FaqPage.tsx';
import { ExportDialog } from './components/ExportDialog.tsx';
import { SplitDialog } from './components/SplitDialog.tsx';
import { OrderDialog } from './components/OrderDialog.tsx';
import { isMac } from './platform.ts';

interface Ctx {
  drift: ReturnType<typeof driftView>;
  videoRunning: boolean;
  state: State;
  dispatch: Dispatch<Action>;
  placements: Placement[];
  synced: boolean;
  issues: Issue[];
  fps: number;
  addFolders: (cameraId: string | null, folders: string[]) => Promise<void>;
  doSync: (mode?: SyncMode) => void;
  setMaterialOrder: (on: boolean) => void;
}

const ORDER_KEY = 'timesyncam.materialOrder';
function savedOrder(): boolean {
  try {
    return localStorage.getItem(ORDER_KEY) !== '0';
  } catch {
    return true;
  }
}

const MODE_KEY = 'timesyncam.syncMode';
function savedMode(): SyncMode {
  try {
    const v = localStorage.getItem(MODE_KEY);
    return v === 'timecode' || v === 'control' ? v : 'audio';
  } catch {
    return 'audio';
  }
}

export const PREVIEW_KEY = 'timesyncam.preview';
function savedPreview(): boolean {
  try {
    return localStorage.getItem(PREVIEW_KEY) !== '0';
  } catch {
    return true;
  }
}

export const SOUND_KEY = 'timesyncam.sound';
function savedSound(): boolean {
  try {
    return localStorage.getItem(SOUND_KEY) !== '0';
  } catch {
    return true;
  }
}

const AppContext = createContext<Ctx | null>(null);
export function useApp(): Ctx {
  const c = useContext(AppContext);
  if (!c) throw new Error('AppContext');
  return c;
}

let scanIssueSeq = 0;
let controlIssueSeq = 0;

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState, (s) => ({ ...s, syncMode: savedMode(), previewOn: savedPreview(), soundOn: savedSound(), materialOrder: savedOrder() }));
  const [videoRunning, setVideoRunning] = useState(false);
  const issueView = useRef<IssueView | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    dispatch({ type: 'toast', ...startupSupportNotice(new Date()) });
  }, []);

  const synced = !!state.sync && !needsSync(state);
  const drift = useMemo(
    () => driftView(state.cameras, synced ? state.sync : null, state.audio, state.useDrift),
    [state.cameras, state.sync, state.audio, state.useDrift, synced],
  );
  const placements = useMemo(
    () => (drift.sync?.placements ?? pilePlacements(state.cameras)),
    [drift.sync, state.cameras],
  );
  const issues = useMemo(() => {
    const list = [...state.scanIssues, ...(synced && state.sync ? fileTimeIssues(state.sync.issues, state.audio) : []), ...(synced && state.audio ? state.audio.issues : []), ...(synced ? state.controlIssues : [])];
    if (state.tools && !state.tools.ffprobe) {
      list.unshift({
        id: 'tools', severity: 'error', cameraId: null,
        title: 'Программа не может читать клипы: не найден ffprobe',
        details: isMac
          ? 'Переустановите программу из образа .dmg с GitHub — FFmpeg входит в него. Или установите FFmpeg (например, brew install ffmpeg).'
          : 'Положите ffprobe.exe и ffmpeg.exe в папку bin рядом с программой или установите FFmpeg и добавьте его в PATH.',
        actions: [],
      });
    }
    const order = { error: 0, warning: 1, info: 2 };
    return list.sort((a, b) => order[a.severity] - order[b.severity]);
  }, [state.scanIssues, state.sync, state.audio, state.controlIssues, synced, state.tools]);
  const fps = useMemo(() => rateValue(defaultTimelineRate(state.cameras)), [state.cameras]);

  // Папки и файлы для камеры. Вся перетащенная пачка читается одной задачей; новая пачка на ту же камеру
  // ждёт, пока дочитается предыдущая.
  const scanQueue = useRef(new Map<string, Promise<ClipMeta[]>>());
  const scanInto = useCallback(async (targetId: string, paths: string[]) => {
    dispatch({ type: 'scan-start', cameraId: targetId });
    const res = await api.scanPaths(targetId, paths).catch(() => null);
    const camName = stateRef.current.cameras.find((c) => c.id === targetId)?.name ?? 'Камера';
    const names = (list: string[]) => `${list.slice(0, 4).map((p) => p.split(/[\\/]/).pop()).join(', ')}${list.length > 4 ? '…' : ''}`;
    const scanIssues: Issue[] = [];
    const add = (issue: Omit<Issue, 'id'>) => {
      scanIssueSeq += 1;
      scanIssues.push({ id: `s${scanIssueSeq}`, ...issue });
    };
    if (!res) {
      add({ severity: 'error', cameraId: targetId, title: `«${camName}»: не удалось прочитать файлы`, details: names(paths), actions: [] });
    } else {
      if (res.needsSdk.length) {
        add({
          severity: 'warning', cameraId: targetId,
          title: `«${camName}»: ${pluralRu(res.needsSdk.length, 'файл', 'файла', 'файлов')} в формате, который пока не читается`,
          details: `${names(res.needsSdk)}. BRAW, R3D, Canon RAW и ARRIRAW нужно сначала перегнать в ProRes или MP4 с сохранением тайм-кода.`,
          actions: [{ kind: 'open-faq', anchor: 'raw' }],
        });
      }
      if (res.unreadable.length) {
        add({
          severity: 'error', cameraId: targetId,
          title: `«${camName}»: не удалось прочитать ${pluralRu(res.unreadable.length, 'файл', 'файла', 'файлов')}`,
          details: `${names(res.unreadable)}. Файлы могут быть повреждены или недокопированы.`,
          actions: [],
        });
      }
      if (res.skipped.length) {
        add({
          severity: 'warning', cameraId: targetId,
          title: `«${camName}»: ${pluralRu(res.skipped.length, 'файл пропущен', 'файла пропущено', 'файлов пропущено')} — не видео и не звук`,
          details: `${names(res.skipped)}. Программа читает видео MP4, MOV, MXF, MTS, AVI, MKV и звук WAV, M4A, MP3, AAC, FLAC, AIFF, OGG, Opus, WMA и другие.`,
          actions: [],
        });
      }
      if (res.clips.length === 0 && !res.needsSdk.length && !res.unreadable.length && !res.skipped.length) {
        add({ severity: 'warning', cameraId: targetId, title: `«${camName}»: не нашлось видео и звука`, details: names(paths), actions: [] });
      }
    }
    dispatch({ type: 'scan-done', cameraId: targetId, clips: res?.clips ?? [], folders: res?.folders ?? [], issues: scanIssues });
    return res?.clips ?? [];
  }, []);

  const addFolders = useCallback((cameraId: string | null, paths: string[]): Promise<void> => {
    // Папки на пустую дорожку (или на свободное место): каждая папка с видео или звуком — своя дорожка, как их
    // разложил оператор («кам 1», «кам 2», «звук»), — так же делает PluralEyes. Камеры одной модели без серийного
    // номера иначе не различить — раньше они сливались в одну дорожку вместе со звуком из соседней папки. Карты одной
    // камеры (один серийный номер) собираются обратно в одну дорожку. Папка, брошенная на дорожку с клипами, — к ней.
    const target = cameraId ? stateRef.current.cameras.find((c) => c.id === cameraId) : null;
    const emptyTarget = !cameraId || (!!target && target.clips.length === 0 && !target.scanning && !scanQueue.current.has(target.id));
    if (emptyTarget) {
      return api.trackFolders(paths).catch(() => [] as { folder: string; files: string[] }[]).then(async (folders) => {
        if (folders.length < 2) {
          await addOne(cameraId, paths);
          return;
        }
        const entries: { id: string; clips: ClipMeta[] }[] = [];
        let created = 0;
        const jobs = folders.map((f, i) => {
          const cid = i === 0 ? cameraId : null;
          let idxOffset = 0;
          if (!cid) {
            const hasEmpty = stateRef.current.cameras.some((c) => c.clips.length === 0 && !c.scanning && !scanQueue.current.has(c.id));
            if (!hasEmpty || i > 0) {
              idxOffset = created++;
            }
          }
          const job = addOne(cid, f.files, idxOffset).then((res) => {
            entries.push(res);
          });
          return job;
        });
        await Promise.all(jobs);
        // Карты одной камеры в разных подпапках: один и тот же серийный номер — одна дорожка.
        const serialOf = (clips: ClipMeta[]) => {
          const serials = new Set(clips.map((c) => (c.camera.model && c.camera.serial ? `${c.camera.model}|${c.camera.serial}` : '')));
          return serials.size === 1 ? [...serials][0] : '';
        };
        const seen = new Map<string, string>();
        for (const { id, clips } of entries) {
          const key = serialOf(clips);
          if (!key) continue;
          const into = seen.get(key);
          if (into) dispatch({ type: 'merge-cameras', intoId: into, fromId: id });
          else seen.set(key, id);
        }
      });
    }
    return addOne(cameraId, paths).then(() => undefined);
  }, [scanInto]);

  const addOne = useCallback((cameraId: string | null, paths: string[], nameOffset = 0): Promise<{ id: string; clips: ClipMeta[] }> => {
    let targetId = cameraId;
    if (!targetId) {
      // Пустая камера (обычно «Камера 1» на старте) — файлы в неё, а не в ещё одну новую.
      const empty = nameOffset === 0 ? stateRef.current.cameras.find((c) => c.clips.length === 0 && !c.scanning && !scanQueue.current.has(c.id)) : undefined;
      if (empty) {
        targetId = empty.id;
      } else {
        const cam = newCamera(stateRef.current.cameras.length + 1 + nameOffset);
        dispatch({ type: 'add-camera', camera: cam });
        targetId = cam.id;
      }
    }
    const id = targetId;
    const job = (scanQueue.current.get(id) ?? Promise.resolve([] as ClipMeta[])).then(() => scanInto(id, paths));
    const wrapped = job.then((clips) => ({ id, clips }));
    scanQueue.current.set(id, job);
    void job.finally(() => {
      if (scanQueue.current.get(id) === job) scanQueue.current.delete(id);
    });
    return wrapped;
  }, [scanInto]);

  // Синхронизация: тайм-код и часы; в режиме с контрольным кадром — сначала экран синхронизации;
  // затем — если выбрано — сверка по звуку.
  const doSync = useCallback(async (mode?: SyncMode) => {
    const s = stateRef.current;
    if (isScanning(s) || s.audioRun || s.qrRun) return;
    const chosen = mode ?? s.syncMode;
    dispatch({ type: 'sync-menu', open: false });
    dispatch({ type: 'control-hint-close' });
    if (mode) {
      dispatch({ type: 'sync-mode', mode });
      try {
        localStorage.setItem(MODE_KEY, mode);
      } catch {
        // запоминать режим необязательно
      }
    }
    // Клипы — на дорожки своих камер: файл другой камеры переезжает к ней, копия файла с другой дорожки убирается.
    const plan = planRelocation(s.cameras);
    const relocate = plan.moves.length > 0 || plan.drops.length > 0;
    if (relocate) dispatch({ type: 'relocate', plan, issues: relocationIssues(s.cameras, plan) });
    const cameras = relocate ? applyRelocation(s.cameras, plan) : s.cameras;
    const controlFrames = relocate ? relocateFrames(s.controlFrames, plan) : s.controlFrames;
    const version = s.version;
    const coarse = runSync(cameras);
    dispatch({ type: 'synced', result: coarse, fit: true });
    const noFfmpeg = stateRef.current.tools?.ffmpeg === false;

    // Контрольные кадры: читаем экран синхронизации.
    let pre: Record<string, number> = {};
    let fixed = new Set<string>();
    let controlClips = new Set<string>();
    const frames = Object.values(controlFrames).filter((f) => cameras.some((c) => c.id === f.cameraId && c.clips.some((x) => x.id === f.clipId)));
    if (chosen === 'control' && frames.length && !noFfmpeg) {
      dispatch({ type: 'qr-start', total: frames.length });
      const found: { frame: ControlFrame; result: QrResult }[] = [];
      const qrIssues: Issue[] = [];
      for (const [i, f] of frames.entries()) {
        const cam = cameras.find((c) => c.id === f.cameraId)!;
        const clip = cam.clips.find((c) => c.id === f.clipId)!;
        // В замедленной и ускоренной съёмке время файла идёт не как в жизни — по такому кадру камеру не выставить.
        if (clip.captureFps) {
          controlIssueSeq += 1;
          qrIssues.push({
            id: `q${controlIssueSeq}`, severity: 'warning', cameraId: cam.id, clipId: clip.id,
            title: `«${cam.name}»: контрольный кадр отмечен в клипе S&Q ${clip.name}`,
            details: 'В замедленной и ускоренной съёмке время в файле идёт не так, как в жизни, поэтому по такому кадру камеру не выставить. Отметьте контрольный кадр в обычном клипе этой камеры.',
            actions: [{ kind: 'show-clip', clipId: clip.id }, { kind: 'open-faq', anchor: 'qr-screen' }],
          });
          dispatch({ type: 'qr-progress', done: i + 1 });
          continue;
        }
        const key = `${clip.id}@${f.localSec.toFixed(2)}`;
        let result = stateRef.current.qrResults[key];
        if (result === undefined && clip.rate && clip.width && clip.height) {
          try {
            result = (await api.scanQr(clip.path, f.localSec, rateValue(clip.rate), clip.width, clip.height, clip.durationSec))?.result ?? null;
          } catch {
            result = null;
          }
          dispatch({ type: 'qr-result', key, result });
        }
        dispatch({ type: 'qr-progress', done: i + 1 });
        controlIssueSeq += 1;
        if (!result) {
          qrIssues.push({
            id: `q${controlIssueSeq}`, severity: 'warning', cameraId: cam.id, clipId: clip.id,
            title: `«${cam.name}»: в контрольном кадре ${clip.name} экран синхронизации не найден`,
            details: 'Проверьте, что QR-код целиком в кадре, не смазан и без бликов, и что отмечен кадр, где экран виден. Камера осталась по тайм-коду и звуку.',
            actions: [{ kind: 'show-clip', clipId: clip.id }, { kind: 'open-faq', anchor: 'qr-screen' }],
          });
          continue;
        }
        found.push({ frame: f, result });
        if (result.transitions === 0) {
          qrIssues.push({
            id: `q${controlIssueSeq}`, severity: 'info', cameraId: cam.id, clipId: clip.id,
            title: `«${cam.name}»: экран синхронизации снят меньше секунды`,
            details: 'Код прочитан, но его смены не видно, поэтому точность — около полсекунды. Снимайте экран 5–10 секунд — тогда точность будет до кадра-двух.',
            actions: [{ kind: 'open-faq', anchor: 'qr-screen' }],
          });
        }
      }
      const clockOnly = new Set(coarse.cameras.filter((c) => c.timeSource === 'clock').map((c) => c.cameraId));
      const outcome = controlCorrections(found, coarse.placements, clockOnly);
      pre = outcome.pre;
      fixed = outcome.fixed;
      controlClips = outcome.clips;
      const info: Record<string, ControlInfo> = {};
      for (const [camId, c] of outcome.cameras) info[camId] = c;
      dispatch({ type: 'qr-done', control: info, issues: qrIssues, pre, fixed: [...fixed] });
    } else {
      dispatch({ type: 'qr-done', control: null, issues: [], pre: {}, fixed: [] });
    }

    if (chosen === 'timecode' || noFfmpeg) {
      dispatch({ type: 'audio-done', result: null });
      if (Object.keys(pre).length) dispatch({ type: 'synced', result: runSync(cameras, pre, fixed), fit: true });
      playNotifySound('sync');
      dispatch({ type: 'export-hint', show: true });
      return;
    }
    dispatch({ type: 'audio-start', now: performance.now() });
    // Сверка идёт в фоновом потоке — окно не замирает, её можно остановить.
    const offProgress = api.onSyncProgress(progress => dispatch({ type: 'audio-progress', progress, now: performance.now() }));
    try {
      const audio = await api.syncAudio({
        correctDrift: s.correctDrift,
        cameras,
        coarse,
        searchSec: AUDIO_SEARCH_SEC,
        maxAnchors: 8,
        enabled: cameras.filter((c) => c.audioAssist).map((c) => c.id),
        pre,
        fixed: [...fixed],
        controlClips: [...controlClips],
      }).finally(offProgress);
      if (!audio) {
        // Сверку остановили — камеры остаются по тайм-коду, часам и контрольным кадрам.
        dispatch({ type: 'audio-done', result: null });
        if (Object.keys(pre).length) dispatch({ type: 'synced', result: runSync(cameras, pre, fixed), fit: true });
        dispatch({ type: 'toast', text: 'Сверка по звуку остановлена — камеры стоят по тайм-коду и часам.' });
        return;
      }
      if (stateRef.current.version !== version) {
        dispatch({ type: 'audio-done', result: null });
        return;
      }
      dispatch({ type: 'audio-done', result: audio });
      // Звук и контрольные кадры могли передвинуть камеры на часы — заново показываем всю съёмку.
      dispatch({ type: 'synced', result: runSync(stateRef.current.cameras, audio.corrections, new Set([...heardCameras(audio), ...fixed]), audio.channelPairs), fit: true });
      playNotifySound('sync');
      dispatch({ type: 'export-hint', show: true });
    } catch {
      dispatch({ type: 'audio-done', result: null });
      if (Object.keys(pre).length) dispatch({ type: 'synced', result: runSync(cameras, pre, fixed), fit: true });
      dispatch({ type: 'toast', text: 'Сверить по звуку не получилось — камеры остались по тайм-коду и часам.' });
    }
  }, []);

  // Ручная подгонка и удаление клипов с таймлинии сразу пересчитывают уже сделанную синхронизацию.
  const shiftKey = state.cameras.map((c) => `${c.id}:${c.manualShiftSec}:${c.excludedClipIds.length}`).join('|');
  useEffect(() => {
    const s = stateRef.current;
    if (s.sync && s.syncedVersion === s.version && !s.audioRun && !s.qrRun) {
      const heard = new Set([...heardCameras(s.audio), ...s.controlFixed]);
      dispatch({ type: 'synced', result: runSync(s.cameras, s.audio?.corrections ?? s.controlPre, heard, s.audio?.channelPairs), fit: false });
    }
  }, [shiftKey]);

  useEffect(() => {
    const off = api.onScanProgress((p) => dispatch({ type: 'scan-progress', cameraId: p.scanId, done: p.done, total: p.total }));
    void api.tools().then((tools) => dispatch({ type: 'tools', tools }));
    void api.checkUpdate().then((update) => update && dispatch({ type: 'update', update }));
    // Автозагрузка папок из переменных окружения — для проверки сборки без ручных действий.
    api.onAutoload(async ({ folders, sync, tab, at, menu, order, view, control, mode, qr, preview }) => {
      if (preview === '0') dispatch({ type: 'preview', on: false });
      const first = stateRef.current.cameras[0];
      for (let i = 0; i < folders.length; i++) {
        await addFolders(i === 0 && first.clips.length === 0 ? first.id : null, [folders[i]]);
      }
      // Контрольные кадры для проверки: «номер камеры:имя клипа@секунда;…».
      for (const spec of (control ?? '').split(';')) {
        const m = /^(\d+):([^@]+)@([\d.]+)$/.exec(spec.trim());
        const cam = m ? stateRef.current.cameras[Number(m[1]) - 1] : undefined;
        const clip = cam?.clips.find((c) => c.name === m![2]);
        if (cam && clip) dispatch({ type: 'set-control', frame: { cameraId: cam.id, clipId: clip.id, localSec: Number(m![3]) } });
      }
      if (qr) dispatch({ type: 'qr-screen', open: true });
      const syncMode = mode === 'audio' || mode === 'timecode' || mode === 'control' ? mode : undefined;
      if (sync) setTimeout(() => void doSync(syncMode), 50);
      // «faq#tcub» — вкладка и раздел FAQ, для снимков проверки.
      const [tabName, anchor] = (tab ?? '').split('#');
      if (tabName === 'errors' || tabName === 'faq') setTimeout(() => dispatch({ type: 'tab', tab: tabName, faqAnchor: anchor || null }), 100);
      if (menu) setTimeout(() => dispatch({ type: 'sync-menu', open: true }), 200);
      if (order) setTimeout(() => dispatch({ type: 'order-ask', mode: stateRef.current.syncMode }), 200);
      const m = at ? /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(at) : null;
      if (m) {
        setTimeout(() => {
          const s = stateRef.current.sync;
          if (!s) return;
          const tzSec = s.displayTzOffsetMin * 60;
          const dayStart = Math.floor((s.start + tzSec) / 86400) * 86400 - tzSec;
          dispatch({ type: 'playhead', at: dayStart + Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) });
        }, 150);
      }
      const v = view ? /^(\d{1,2}):(\d{2}):(\d{2})-(\d{1,2}):(\d{2}):(\d{2})$/.exec(view) : null;
      if (v) {
        // Масштаб таймлинии для проверки: применяется после сверки по звуку.
        const apply = () => {
          const s = stateRef.current;
          if (!s.sync || s.audioRun || s.qrRun) return setTimeout(apply, 300);
          const tzSec = s.sync.displayTzOffsetMin * 60;
          const dayStart = Math.floor((s.sync.start + tzSec) / 86400) * 86400 - tzSec;
          const a = dayStart + Number(v[1]) * 3600 + Number(v[2]) * 60 + Number(v[3]);
          const b = dayStart + Number(v[4]) * 3600 + Number(v[5]) * 60 + Number(v[6]);
          dispatch({ type: 'viewport', viewport: { start: a, secPerPx: (b - a) / 1280 } });
        };
        setTimeout(apply, 500);
      }
    });
    return off;
  }, [addFolders, doSync]);

  // Проигрывание: курсор идёт в реальном времени. Со звуком — по часам звука: он вступает, когда прочитаны
  // первые куски, и курсор ждёт его, чтобы картинка и звук шли вместе.
  useEffect(() => {
    if (!state.playing) return;
    const end = Math.max(0, ...placements.map((p) => p.end));
    const started = stateRef.current.playhead ?? 0;
    if (!placements.length || started >= end) {
      dispatch({ type: 'play', playing: false });
      return;
    }
    let raf = 0;
    let last = performance.now();
    const sound = state.soundOn && state.tab === 'sync';
    const session = new AbortController();
    const stopWithError = (reason: unknown) => {
      if (session.signal.aborted) return;
      session.abort();
      if (sound) previewAudio.stop();
      dispatch({ type: 'play', playing: false });
      dispatch({ type: 'toast', text: reason instanceof Error ? reason.message : 'Не удалось подготовить предпросмотр.' });
    };
    const timeout = window.setTimeout(() => stopWithError(new Error('Предпросмотр не готов за 45 секунд. Проверьте доступ к файлам.')), 45000);
    const video = state.previewOn ? videoReady(session.signal) : Promise.resolve();
    const ch = sound ? audioByChannel(drift.cameras, placements) : null;
    const audio = ch ? previewAudio.start(started, ch.cameras, ch.placements, (id) => audible(stateRef.current.mix, id), video) : undefined;
    let clockStarted = false;
    const tick = (now: number) => {
      if (session.signal.aborted) return;
      // Отсчёт от запуска, а не от последней отрисовки React: пропуск кадра не равен перемотке.
      const next = sound && previewAudio.running
        ? previewAudio.position() ?? started
        : started + Math.max(0, now - last) / 1000;
      // AudioContext может сообщить running до первого сэмпла устройства.
      if (!clockStarted && next > started) {
        clearTimeout(timeout);
        clockStarted = true;
        setVideoRunning(true);
      }
      if (!clockStarted) {
        raf = requestAnimationFrame(tick);
        return;
      }
      if ((state.previewOn && videoStarved()) || (sound && previewAudio.starved(next))) {
        // Не пропускаем неготовый фрагмент. Возобновление проходит через тот же общий старт.
        if (sound) previewAudio.stop();
        dispatch({ type: 'playhead', at: stateRef.current.playhead ?? started });
        return;
      }
      if (next >= end) {
        dispatch({ type: 'play', playing: false });
        return;
      }
      dispatch({ type: 'tick', at: next, revision: state.seekRevision });
      raf = requestAnimationFrame(tick);
    };
    void Promise.all([video, audio]).then(() => {
      if (session.signal.aborted) return;
      last = performance.now();
      raf = requestAnimationFrame(tick);
    }).catch(stopWithError);
    return () => {
      clearTimeout(timeout);
      session.abort();
      cancelAnimationFrame(raf);
      setVideoRunning(false);
      if (sound) previewAudio.stop();
    };
  }, [state.playing, state.seekRevision, placements, drift.cameras, state.soundOn, state.tab, state.previewOn, state.viewMode]);

  // Подгрузка звука — в строку над предпросмотром.
  useEffect(() => {
    previewAudio.onLoading = (loading) => dispatch({ type: 'sound-loading', loading });
    return () => {
      previewAudio.onLoading = null;
    };
  }, []);

  // Mute и Solo на ходу.
  useEffect(() => {
    if (!previewAudio.running) return;
    const ch = audioByChannel(drift.cameras, placements);
    previewAudio.update(ch.cameras, ch.placements, (id) => audible(state.mix, id));
  }, [state.mix, drift.cameras, placements]);

  // Клавиши как в монтажке: пробел, стрелки (Shift — по секунде), Home/End.
  // На Mac без клавиш Home/End то же делают ⌘ + ← →.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'SELECT') return;
      const s = stateRef.current;
      if (s.tab !== 'sync') return;
      const home = e.code === 'Home' || (isMac && e.metaKey && e.code === 'ArrowLeft');
      const end = e.code === 'End' || (isMac && e.metaKey && e.code === 'ArrowRight');
      if (home || end) {
        e.preventDefault();
        if (!placements.length) return;
        dispatch({ type: 'playhead', at: home ? Math.min(...placements.map((p) => p.start)) : Math.max(...placements.map((p) => p.end)) });
      } else if (e.code === 'Space') {
        e.preventDefault();
        if (s.playhead !== null) dispatch({ type: 'play', playing: !s.playing });
      } else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
        e.preventDefault();
        if (s.playhead === null) return;
        const step = (e.shiftKey ? 1 : 1 / fps) * (e.code === 'ArrowLeft' ? -1 : 1);
        dispatch({ type: 'play', playing: false });
        // Не дальше начала и конца съёмки.
        const lo = Math.min(...placements.map((p) => p.start));
        const hi = Math.max(...placements.map((p) => p.end));
        dispatch({ type: 'playhead', at: placements.length ? Math.min(Math.max(s.playhead + step, lo), hi) : s.playhead + step });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fps, placements]);

  const setMaterialOrder = useCallback((on: boolean) => {
    dispatch({ type: 'material-order', on });
    try {
      localStorage.setItem(ORDER_KEY, on ? '1' : '0');
    } catch {
      // запоминать необязательно
    }
  }, []);
  const ctx: Ctx = { drift, videoRunning, state, dispatch, placements, synced, issues, fps, addFolders, doSync, setMaterialOrder };
  const scanning = isScanning(state);
  const wantSync = needsSync(state) && !scanning;
  const exportOk = canExport(state);
  // Пока программа читает клипы, экран синхронизации или сверяет звук — кнопка светится и заполняется по ходу работы.
  const busy = scanning || !!state.audioRun || !!state.qrRun;
  const scanDone = state.cameras.reduce((n, c) => n + (c.scanning?.done ?? 0), 0);
  const scanTotal = state.cameras.reduce((n, c) => n + (c.scanning?.total ?? 0), 0);
  const progress = state.qrRun
    ? state.qrRun.done / Math.max(1, state.qrRun.total)
    : scanning && scanTotal ? scanDone / scanTotal : 0;
  const counts = { error: 0, warning: 0, info: 0 };
  for (const i of issues) counts[i.severity] += 1;
  // На вкладке — только то, что стоит открыть: исправить (красное) или проверить (жёлтое). Сведения число не показывают.
  const badge = counts.error ? 'danger' : 'warning';
  const badgeCount = counts.error + counts.warning;

  const exportTitle = scanning
    ? 'Дождитесь, пока программа дочитает клипы'
    : state.qrRun
      ? 'Дождитесь, пока программа прочитает экран синхронизации'
    : state.audioRun
      ? 'Дождитесь окончания сверки по звуку'
    : !state.sync
      ? 'Сначала синхронизируйте камеры'
      : needsSync(state)
        ? 'Камеры изменились — синхронизируйте ещё раз'
        : 'Сохранить таймлинию для Premiere Pro и DaVinci Resolve';

  return (
    <AppContext.Provider value={ctx}>
      <div className="app">
        <header className="topbar">
          <nav className="tabs">
            <button className={`tab ${state.tab === 'sync' ? 'on' : ''}`} onClick={() => dispatch({ type: 'tab', tab: 'sync' })}>Синхронизация</button>
            <button className={`tab ${state.tab === 'errors' ? 'on' : ''}`} onClick={() => dispatch({ type: 'tab', tab: 'errors' })}>
              Замечания {badgeCount > 0 && <span className={`badge ${badge}`}>{badgeCount}</span>}
            </button>
            <button className={`tab ${state.tab === 'faq' ? 'on' : ''}`} onClick={() => dispatch({ type: 'tab', tab: 'faq' })}>Настройка камер</button>
            <button className="tab tab-qr" onClick={() => dispatch({ type: 'qr-screen', open: true })} title="QR-код с точным временем — снимите его каждой камерой 5–10 секунд">
              <IconQr className="icon" /> Экран синхронизации
            </button>
            <button className="tab tab-support" onClick={() => void api.openLink('support')} title="Откроется страница CloudTips в браузере">
              <IconHeart className="icon" /> Поддержать проект
            </button>
            <button className="tab tab-telegram" onClick={() => void api.openLink('telegram')} title="Новости, новые версии и вопросы. Откроется t.me/timesyncam">
              <IconTelegram className="icon" /> Telegram
            </button>
          </nav>
          <span className="spacer" />
          <div className="sync-wrap">
            {state.audioRun ? <SyncDetails run={state.audioRun} mode={state.syncMode} /> : <button
              className={`btn ${wantSync && !busy ? 'primary pulse' : ''} ${busy ? 'busy' : ''}`}
              style={busy ? ({ '--progress': `${Math.round(progress * 100)}%` } as React.CSSProperties) : undefined}
              aria-busy={busy}
              onClick={() => !busy && dispatch({ type: 'sync-menu', open: !state.syncMenuOpen })}
              title={scanning ? 'Дождитесь, пока программа дочитает клипы' : busy ? 'Идёт синхронизация' : wantSync ? 'Есть новые клипы — разложите их по времени' : 'Пересчитать синхронизацию'}
            >
              <IconSync className={`icon ${busy ? 'spin' : ''}`} />
              <span>
                {scanning
                  ? 'Читаю клипы…'
                  : state.qrRun
                    ? `Читаю экран синхронизации ${state.qrRun.done} из ${state.qrRun.total}`
                  : 'Синхронизировать'}
              </span>
            </button>}
            {state.audioRun && (
              <button className="btn ghost sync-stop" title="Остановить сверку по звуку — камеры останутся по тайм-коду и часам" onClick={() => void api.cancelSync()}>
                <IconX /> Остановить
              </button>
            )}
            {state.syncMenuOpen && <SyncMenu />}
          </div>
          <span className="export-wrap">
            <button
              className={`btn ${exportOk ? 'primary' : 'locked'}`}
              onClick={() => (exportOk ? dispatch({ type: 'export-open', open: true }) : dispatch({ type: 'toast', text: exportTitle }))}
              title={exportTitle}
            >
              {exportOk ? <IconExport /> : <IconLock />} Экспорт
            </button>
            {state.exportHint && exportOk && <ExportHint />}
          </span>
        </header>

        {state.tab === 'sync' && <SyncWorkspace />}
        {state.tab === 'errors' && <ErrorsPage saved={issueView} />}
        {state.tab === 'faq' && <FaqPage />}
        <footer className="statusbar">
          <LogoMark className="statusbar-logo" />
          <span className="statusbar-name">TimesynCam {__APP_VERSION__}</span>
          {/* Долгая работа в фоне видна с любой вкладки и при закрытом окне экспорта. */}
          {state.reportRun && (
            <span className="statusbar-run" role="status">
              <IconSync className="icon spin" />
              {`Собираю расширенный отчёт: ${state.reportRun!.done} из ${state.reportRun!.total}`}
            </span>
          )}
          {synced && !busy && drift.available.length > 0 && (
            <label className="drift-switch" title="Переключает звук в предпросмотре и при экспорте. Исходные файлы остаются на месте.">
              <input type="checkbox" checked={state.useDrift} onChange={e => dispatch({ type: 'use-drift', enabled: e.target.checked })} />
              Коррекция дрейфа · {state.useDrift ? drift.active.length + ' из ' + state.audio!.driftReview!.length : 'оригиналы'}
            </label>
          )}
          {synced && !busy && !!state.audio?.driftReview?.length && !drift.available.length && (
            <span className="drift-switch" title={state.audio.driftReview.find(r => r.reason)?.reason ?? 'Расстановка изменилась. Повторите синхронизацию.'}>
              Дрейф не исправлен · оригиналы
            </span>
          )}
        </footer>
        {state.exportOpen && <ExportDialog />}
        {state.qrScreenOpen && <QrScreen />}
        {state.update && <UpdatePopup version={state.update.version} />}

        <div className="toasts">
          {state.toasts.map((t) => (
            <Toast key={t.id} {...t} />
          ))}
        </div>
      </div>
    </AppContext.Provider>
  );
}

// Синхронизация закончилась — подсказка под кнопкой «Экспорт»: дальше результат сохраняют для монтажки.
// Уходит сама через 20 секунд, по крестику или когда открыли экспорт.
function ExportHint() {
  const { dispatch, state } = useApp();
  useEffect(() => {
    const t = setTimeout(() => dispatch({ type: 'export-hint', show: false }), 20000);
    return () => clearTimeout(t);
  }, [dispatch]);
  if (state.tab !== 'sync') return null;
  return (
    <div className="export-hint" role="status">
      <span className="export-hint-icon"><IconExport /></span>
      <div className="export-hint-text">
        <b>Синхронизация готова</b>
        <span>Проверьте стыки и сохраните таймлинию для монтажа.</span>
        <div className="control-hint-actions">
          <button className="btn small primary" onClick={() => dispatch({ type: 'export-open', open: true })}>Экспорт</button>
        </div>
      </div>
      <button className="btn small ghost control-hint-close" aria-label="Закрыть подсказку" onClick={() => dispatch({ type: 'export-hint', show: false })}><IconX /></button>
    </div>
  );
}

function Toast({ id, text, revealPath, supportLabel }: { id: number; text: string; revealPath?: string; supportLabel?: string }) {
  const { dispatch } = useApp();
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return;
    const t = setTimeout(() => dispatch({ type: 'toast-dismiss', id }), supportLabel || revealPath ? 9000 : 4000);
    return () => clearTimeout(t);
  }, [id, revealPath, supportLabel, paused, dispatch]);
  const close = () => dispatch({ type: 'toast-dismiss', id });
  return (
    <div className="toast" onMouseEnter={() => supportLabel && setPaused(true)} onMouseLeave={(e) => {
      if (supportLabel && !e.currentTarget.contains(document.activeElement)) setPaused(false);
    }} onFocus={() => supportLabel && setPaused(true)} onBlur={(e) => {
      if (supportLabel && !e.currentTarget.contains(e.relatedTarget) && !e.currentTarget.matches(':hover')) setPaused(false);
    }}>
      <span style={{ flex: 1 }} role={supportLabel ? 'status' : undefined}>{text}</span>
      {revealPath && <button className="btn small" onClick={() => void api.reveal(revealPath)}>Показать в папке</button>}
      {supportLabel && <button className="btn small" onClick={() => { void api.openLink('support'); close(); }}>{supportLabel}</button>}
      <button className="btn small ghost" aria-label="Закрыть" onClick={close}><IconX /></button>
    </div>
  );
}

// Вышла новая версия: окошко под верхней панелью справа. Щелчок открывает страницу релиза в браузере,
// крестик прячет окошко до следующего запуска.
function UpdatePopup({ version }: { version: string }) {
  const { dispatch } = useApp();
  return (
    <div className="update-pop" role="status" onClick={() => void api.openLink('release')} title="Откроется страница релиза в браузере">
      <span className="update-pop-icon"><IconExport /></span>
      <div className="update-pop-body">
        <b>Вышла TimesynCam {version}</b>
        <span>Скачайте новую версию со страницы релиза — установщик для Windows или .dmg для Mac.</span>
        <div className="update-pop-actions">
          <button className="btn small primary">Скачать</button>
        </div>
      </div>
      <button
        className="btn small ghost update-pop-close"
        aria-label="Закрыть"
        onClick={(e) => {
          e.stopPropagation();
          dispatch({ type: 'update', update: null });
        }}
      >
        <IconX />
      </button>
    </div>
  );
}

// Напоминание, когда на таймлинии появилась вторая (и каждая следующая) камера.
// Стоит слева внизу над таймлинией, чтобы не закрывать начало дорожек — там обычно и лежит клип с экраном.
function ControlHint() {
  const { dispatch } = useApp();
  useEffect(() => {
    const t = setTimeout(() => dispatch({ type: 'control-hint-close' }), 25000);
    return () => clearTimeout(t);
  }, [dispatch]);
  return (
    <div className="control-hint" role="status">
      <span className="control-hint-icon"><IconQr /></span>
      <div className="control-hint-body">
        <b>Не забудьте отметить контрольный кадр</b>
        <span>
          Это кадр с QR-кодом экрана синхронизации, снятый до или после съёмки всеми камерами или несколькими из них.
          Найдите его в клипе и нажмите правой кнопкой → «Выбрать контрольным кадром».
        </span>
        <div className="control-hint-actions">
          <button className="btn small" onClick={() => dispatch({ type: 'tab', tab: 'faq', faqAnchor: 'qr-screen' })}>Как снять экран</button>
          <button className="btn small ghost" onClick={() => dispatch({ type: 'control-hint-close' })}>Понятно</button>
        </div>
      </div>
      <button className="btn small ghost control-hint-close" aria-label="Закрыть" onClick={() => dispatch({ type: 'control-hint-close' })}><IconX /></button>
    </div>
  );
}

function SyncWorkspace() {
  const { state } = useApp();
  const wrapRef = useRef<HTMLDivElement>(null);
  const onSplitter = (e: React.MouseEvent) => {
    const el = wrapRef.current;
    if (!el) return;
    const startY = e.clientY;
    const startH = el.querySelector<HTMLElement>('.timeline')?.offsetHeight ?? 300;
    const move = (ev: MouseEvent) => {
      const h = Math.min(Math.max(160, startH - (ev.clientY - startY)), el.offsetHeight - 260);
      el.style.setProperty('--timeline-h', `${h}px`);
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };
  return (
    <div className="workspace" ref={wrapRef}>
      <div className="upper">
        <CameraPanel />
        <Viewer />
        {state.controlHint !== null && <ControlHint key={state.controlHint} />}
        {state.splitOffer && !state.cameras.find((c) => c.id === state.splitOffer)?.scanning && <SplitDialog cameraId={state.splitOffer} />}
        {state.orderAsk && <OrderDialog mode={state.orderAsk} />}
      </div>
      <div className="splitter" onMouseDown={onSplitter} />
      <Timeline />
    </div>
  );
}
