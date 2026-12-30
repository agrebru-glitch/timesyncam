import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, shell } from 'electron';
import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, sep } from 'node:path';
import { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { AUDIO_EXT, collectPaths, scanPaths, VIDEO_EXT } from './scan.ts';
import { cancelVideo, requestVideo } from './video.ts';
import type { VideoRequest } from '../core/preview.ts';
import { grabFrame, killActiveTools, toolPath, toolsAvailable } from './ffmpeg.ts';
import { audioPreview, audioWaveform, clearAudioCaches } from './audio.ts';
import type { AudioJob, AudioSyncResult, SyncProgress } from '../core/audioSync.ts';
import { fileStamp } from './drift.ts';
import { saveTimeline } from './recorderExport.ts';
import type { TimelineExport } from '../core/recorderExport.ts';
import { scanQr } from './qr.ts';
import { extendedReport } from './materials.ts';
import type { MaterialClip } from './materials.ts';
import { checkForUpdate } from './update.ts';

// Ход фоновой работы — в окно, только пока оно живо: окно могли закрыть посреди экспорта или отчёта, а поток ещё
// присылает ход — отправка в закрытое окно роняла главный процесс («Object has been destroyed»).
function notify(sender: Electron.WebContents, channel: string, data: unknown): void {
  if (!sender.isDestroyed()) sender.send(channel, data);
}

// Что сейчас делается в фоне — чтобы не закрыть программу посреди работы случайно.
const running = { scans: 0, report: false };
let exporting: { controller: AbortController; done: ReturnType<typeof saveTimeline> } | null = null;

// Встроенный плеер получает доступ только к файлам, которые программа сама нашла при сканировании.
const allowedMedia = new Set<string>();
const verifiedCopies = new Map<string, string>();
const writingDrift = new WeakSet<Worker>();
let projectGen = 0;

protocol.registerSchemesAsPrivileged([
  { scheme: 'media', privileges: { stream: true, supportFetchAPI: true, bypassCSP: true, standard: true, secure: true } },
]);

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.lrv': 'video/mp4', '.lrf': 'video/mp4',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.wav': 'audio/wav',
};

function registerMediaProtocol(): void {
  protocol.handle('media', async (request) => {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (!allowedMedia.has(path)) return new Response('Forbidden', { status: 403 });
    // Файл могли переместить или удалить после сканирования.
    const st = await stat(path).catch(() => null);
    if (!st) return new Response('Not found', { status: 404 });
    const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
    const range = request.headers.get('range');
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? Number(m[1]) : 0;
      let end = m && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      // «bytes=-N» — последние N байт файла.
      if (m && !m[1] && m[2]) {
        start = Math.max(0, st.size - Number(m[2]));
        end = st.size - 1;
      }
      if (start > end || start >= st.size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${st.size}` } });
      const stream = Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream;
      return new Response(stream, {
        status: 206,
        headers: {
          'Content-Type': type,
          'Content-Length': String(end - start + 1),
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Accept-Ranges': 'bytes',
        },
      });
    }
    const stream = Readable.toWeb(createReadStream(path)) as ReadableStream;
    return new Response(stream, { headers: { 'Content-Type': type, 'Content-Length': String(st.size), 'Accept-Ranges': 'bytes' } });
  });
}

let win: BrowserWindow | null = null;

function createWindow(): void {
  win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1140,
    minHeight: 700,
    backgroundColor: '#17181b',
    // Меню окна на Windows не нужно: со скрытым меню отпущенный Alt его показывает — а Alt + колесо на таймлинии
    // масштабирует, как в DaVinci. На Mac меню своё, в верхней строке экрана.
    autoHideMenuBar: true,
    title: 'TimesynCam',
    icon: join(__dirname, '../icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Для снимков проверки при выключенном или заблокированном экране: окно рисуется в памяти.
      offscreen: process.env.SYNC_OFFSCREEN === '1',
    },
  });

  if (process.platform !== 'darwin') win.removeMenu();

  const devUrl = process.env.SYNC_DEV_URL;
  // После подтверждения даём потоку закрыть ffmpeg и убрать свою незавершённую копию.
  let closing = false;
  win.on('close', (e) => {
    if (closing) {
      e.preventDefault();
      return;
    }
    const what = [
      running.report && 'расширенный отчёт',
      exporting && 'экспорт таймлинии',
      syncJob && 'сверка по звуку',
      running.scans > 0 && 'чтение клипов',
    ].filter(Boolean) as string[];
    if (!what.length || process.env.SYNC_SHOT) return;
    const r = dialog.showMessageBoxSync(win!, {
      type: 'warning',
      buttons: ['Не закрывать', 'Прервать и закрыть'],
      defaultId: 0,
      cancelId: 0,
      title: 'TimesynCam',
      message: 'Программа ещё работает',
      detail: `Сейчас идёт: ${what.join(', ')}. Если закрыть программу, работа прервётся и её придётся начать заново.`,
    });
    if (r === 0) {
      e.preventDefault();
    } else {
      killActiveTools();
      const worker = syncWorker;
      syncWorker = null;
      if (exporting || (worker && writingDrift.has(worker))) {
        e.preventDefault();
        closing = true;
        const window = win!;
        window.hide();
        exporting?.controller.abort();
        void Promise.allSettled([stopWorker(worker), exporting?.done]).finally(() => {
          finishJob(j => j.resolve(null));
          if (!window.isDestroyed()) window.destroy();
        });
      } else {
        void stopWorker(worker);
      }
    }
  });
  win.on('closed', () => { win = null; });

  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));

  win.webContents.on('did-finish-load', () => {
    const auto = process.env.SYNC_AUTOLOAD;
    if (auto) {
      win?.webContents.send('app:autoload', {
        folders: auto.split('|'),
        sync: process.env.SYNC_AUTOSYNC === '1',
        tab: process.env.SYNC_TAB,
        at: process.env.SYNC_PLAYHEAD,
        menu: process.env.SYNC_MENU === '1',
        order: process.env.SYNC_MENU === 'order', // для снимка окна: открыть вопрос о порядке дорожек
        view: process.env.SYNC_VIEW,
        control: process.env.SYNC_CONTROL,
        mode: process.env.SYNC_MODE,
        qr: process.env.SYNC_QR === '1',
        preview: process.env.SYNC_PREVIEW,
      });
    }
    const shot = process.env.SYNC_SHOT;
    if (shot) {
      const delay = Number(process.env.SYNC_SHOT_DELAY ?? 4000);
      setTimeout(async () => {
        // Для проверки меню: правый щелчок в заданной точке окна перед снимком.
        const rc = /^(\d+),(\d+)$/.exec(process.env.SYNC_RCLICK ?? '');
        if (rc) {
          const x = Number(rc[1]);
          const y = Number(rc[2]);
          win!.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'right', clickCount: 1 });
          win!.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'right', clickCount: 1 });
          await new Promise((r) => setTimeout(r, 600));
        }
        // Для проверки кнопок: левый щелчок в заданной точке окна.
        const lc = /^(\d+),(\d+)$/.exec(process.env.SYNC_CLICK ?? '');
        if (lc) {
          const x = Number(lc[1]);
          const y = Number(lc[2]);
          win!.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
          win!.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
          await new Promise((r) => setTimeout(r, Number(process.env.SYNC_CLICK_WAIT ?? 1500)));
        }
        // Для снимков: прокрутка колёсиком в заданной точке окна («x,y,шаг»).
        const wh = /^(\d+),(\d+),(-?\d+)(,alt)?$/.exec(process.env.SYNC_WHEEL ?? '');
        if (wh) {
          const x = Number(wh[1]);
          const y = Number(wh[2]);
          const modifiers: ('alt')[] = wh[4] ? ['alt'] : [];
          win!.webContents.sendInputEvent({ type: 'mouseMove', x, y, modifiers });
          win!.webContents.sendInputEvent({ type: 'mouseWheel', x, y, deltaX: 0, deltaY: Number(wh[3]), modifiers });
          await new Promise((r) => setTimeout(r, 600));
        }
        const img = await win!.webContents.capturePage();
        await writeFile(shot, img.toPNG());
        app.quit();
      }, delay);
    }
  });
}

// Последняя папка, откуда брали клипы, — чтобы для следующей камеры не идти к ней заново. Хранится между запусками.
const settingsPath = () => join(app.getPath('userData'), 'settings.json');
let lastDir: string | undefined;
async function rememberDir(paths: string[], isFile: boolean): Promise<void> {
  if (!paths.length) return;
  lastDir = isFile ? dirname(paths[0]) : dirname(paths[0].replace(/[\\/]+$/, ''));
  try {
    await writeFile(settingsPath(), JSON.stringify({ lastDir }), 'utf8');
  } catch {
    // запоминать необязательно
  }
}
async function startDir(): Promise<string | undefined> {
  if (lastDir) return lastDir;
  try {
    lastDir = (JSON.parse(await readFile(settingsPath(), 'utf8')) as { lastDir?: string }).lastDir;
  } catch {
    lastDir = undefined;
  }
  return lastDir;
}

ipcMain.handle('dialog:pick-folder', async () => {
  const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'multiSelections'], title: 'Папка с клипами камеры', defaultPath: await startDir() });
  if (r.canceled) return null;
  await rememberDir(r.filePaths, false);
  return r.filePaths;
});

// Отдельные файлы камеры или рекордера — на Windows диалог не умеет выбирать сразу и папки, и файлы.
ipcMain.handle('dialog:pick-files', async () => {
  const r = await dialog.showOpenDialog(win!, {
    properties: ['openFile', 'multiSelections'],
    title: 'Файлы камеры или рекордера',
    defaultPath: await startDir(),
    filters: [
      { name: 'Видео и звук', extensions: [...VIDEO_EXT, ...AUDIO_EXT].map((e) => e.slice(1)) },
      { name: 'Все файлы', extensions: ['*'] },
    ],
  });
  if (r.canceled) return null;
  await rememberDir(r.filePaths, true);
  return r.filePaths;
});

ipcMain.handle('scan:paths', async (event, scanId: string, paths: string[]) => {
  const gen = projectGen;
  running.scans += 1;
  const previewMedia = new Map<string, import('../core/readQueue.ts').Medium>();
  const result = await scanPaths(paths, (done, total) => notify(event.sender, 'scan:progress', { scanId, done, total }),
    () => gen !== projectGen, volumes => {
      for (const [path, medium] of volumes) previewMedia.set(path, medium);
    }).finally(() => {
    running.scans -= 1;
  });
  if (gen === projectGen) {
    for (const c of result.clips) {
      allowedMedia.add(c.path);
      if (c.proxyPath) allowedMedia.add(c.proxyPath);
    }
  }
  return { ...result, media: gen === projectGen ? [...previewMedia] : [] };
});

ipcMain.handle('video:part', (_e, request: VideoRequest) =>
  request && allowedMedia.has(request.path) ? requestVideo(request) : null);
ipcMain.on('video:cancel', (_e, id: string) => {
  if (typeof id === 'string') cancelVideo(id);
});
app.on('before-quit', () => cancelVideo());

ipcMain.handle('media:grab', async (_e, path: string, seconds: number) => {
  if (!allowedMedia.has(path)) return null;
  return grabFrame(path, seconds);
});

// Сверка по звуку — в фоновом потоке. Поток живёт, пока открыта программа, и помнит прочитанный звук;
// «Остановить» завершает его, следующая сверка запустит новый.
let syncWorker: Worker | null = null;
let syncJob: { resolve: (r: AudioSyncResult | null) => void; reject: (e: Error) => void; progress: (p: SyncProgress) => void } | null = null;

function finishJob(fn: (job: NonNullable<typeof syncJob>) => void): void {
  const job = syncJob;
  syncJob = null;
  if (job) fn(job);
}

function workerFor(): Worker {
  if (syncWorker) return syncWorker;
  // В собранной программе поток лежит рядом с архивом app.asar — в app.asar.unpacked.
  const path = join(__dirname, 'syncWorker.cjs').replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);
  const w = new Worker(path, { workerData: { tools: { ffmpeg: toolPath('ffmpeg'), ffprobe: toolPath('ffprobe') } } });
  w.on('message', (m: ({ type: 'progress' } & SyncProgress) | { type: 'done'; result: AudioSyncResult } | { type: 'error'; message: string }) => {
    if (syncWorker !== w) return;
    if (m.type === 'progress') {
      if (m.activity?.phase === 'drift') writingDrift.add(w);
      syncJob?.progress({ done: m.done, total: m.total, activity: m.activity });
    } else if (m.type === 'done') {
      writingDrift.delete(w);
      verifiedCopies.clear();
      for (const r of m.result.driftReview ?? []) {
        if (!r.ok || !r.outPath || !r.stamp) continue;
        allowedMedia.add(r.outPath);
        verifiedCopies.set(r.outPath, r.stamp);
      }
      finishJob((j) => j.resolve(m.result));
    }
    else finishJob((j) => j.reject(new Error(m.message)));
  });
  w.on('error', (e: unknown) => {
    if (syncWorker !== w) return;
    syncWorker = null;
    finishJob((j) => j.reject(e instanceof Error ? e : new Error(String(e))));
  });
  w.on('exit', () => {
    if (syncWorker !== w) return;
    syncWorker = null;
    finishJob((j) => j.resolve(null));
  });
  syncWorker = w;
  return w;
}

ipcMain.handle('sync:audio', (event, job: AudioJob) => {
  // Поток читает только файлы, которые пользователь сам добавил в программу.
  for (const cam of job.cameras) for (const c of cam.clips) if (!allowedMedia.has(c.path)) return null;
  if (syncJob) return null;
  const worker = workerFor();
  return new Promise<AudioSyncResult | null>((resolve, reject) => {
    syncJob = { resolve, reject, progress: p => notify(event.sender, 'sync:progress', p) };
    const start = async () => {
      // Спрашиваем до начала длинной сверки, чтобы не останавливать её на середине.
      if (job.correctDrift && job.cameras.some(c => c.clips.some(k => !k.hasVideo && k.audioChannels))) {
        if (!win || win.isDestroyed()) { finishJob(j => j.resolve(null)); return; }
        const { response } = await dialog.showMessageBox(win, {
          type: 'question', title: 'TimesynCam', message: 'Разрешить создание WAV для коррекции дрейфа?',
          detail: 'Если скорость записей расходится, проверим исправленные копии в подпапках «TimesynCam Drift» рядом с исходниками. Для этого нужно место на диске с записями. Оригиналы останутся без изменений.',
          buttons: ['Разрешить', 'Синхронизировать без коррекции', 'Отмена'], defaultId: 1, cancelId: 2, noLink: true,
        });
        if (syncWorker !== worker || syncJob?.resolve !== resolve) return;
        if (response === 2) { finishJob(j => j.resolve(null)); return; }
        job.correctDrift = response === 0;
      }
      worker.postMessage(job);
    };
    void start().catch(e => {
      if (syncJob?.resolve === resolve) finishJob(j => j.reject(e));
    });
  });
});

async function stopWorker(w: Worker | null): Promise<void> {
  if (!w) return;
  try {
    w.postMessage({ type: 'cancel' });
  } catch {
    // поток уже завершается
  }
  await Promise.race([
    new Promise<void>((r) => w.once('exit', () => r())),
    new Promise<void>((r) => setTimeout(r, writingDrift.has(w) ? 3500 : 80)),
  ]);
  await w.terminate().catch(() => undefined);
}

// Новый проект: всё, что программа прочитала, — из памяти, доступ плеера к файлам старого проекта закрыт.
// Сами файлы не трогаются. Фоновый поток сверки помнит звук — он завершается, следующая сверка запустит новый.
ipcMain.handle('app:clear', async () => {
  projectGen += 1;
  const sw = syncWorker;
  syncWorker = null;
  finishJob((j) => j.resolve(null));
  clearAudioCaches();
  cancelVideo();
  killActiveTools();
  allowedMedia.clear();
  verifiedCopies.clear();
  await stopWorker(sw);
});

ipcMain.handle('sync:pause', (_event, paused: boolean) => {
  if (syncJob && typeof paused === 'boolean') syncWorker?.postMessage({ type: 'pause', paused });
});

ipcMain.handle('sync:cancel', async () => {
  const w = syncWorker;
  syncWorker = null;
  finishJob((j) => j.resolve(null));
  await stopWorker(w);
});

ipcMain.handle('qr:scan', async (_e, path: string, localSec: number, fps: number, width: number, height: number, durationSec: number) => {
  if (!allowedMedia.has(path)) return null;
  return scanQr(path, localSec, fps, width, height, durationSec);
});

ipcMain.handle('audio:waveform', async (_e, path: string, audioStartSec: number) => {
  if (!allowedMedia.has(path)) return null;
  return audioWaveform(path, { start: Number(audioStartSec) || 0 });
});

// Кусок звука для предпросмотра: не длиннее минуты.
ipcMain.handle('audio:preview', async (_e, path: string, startSec: number, durSec: number, audioStartSec: number) => {
  if (!allowedMedia.has(path)) return null;
  return audioPreview(path, Number(startSec) || 0, Math.min(60, Number(durSec) || 0), { start: Number(audioStartSec) || 0 });
});

// Расширенный отчёт для разработчика — ZIP-архив: отчёт, звук клипов без видео, сведения о файлах и системе.
// Проверочный запуск (SYNC_REPORT) пишет архив сразу по пути из переменной, без диалога.
ipcMain.handle('report:extended', async (event, defaultName: string, clips: MaterialClip[], report: string) => {
  if (running.report) return null;
  if (clips.some((c) => !allowedMedia.has(c.path))) return null;
  let out = process.env.SYNC_REPORT ?? null;
  if (!out) {
    const r = await dialog.showSaveDialog(win!, {
      title: 'Сохранить расширенный отчёт для разработчика',
      defaultPath: defaultName,
      filters: [{ name: 'Архив ZIP', extensions: ['zip'] }],
    });
    if (r.canceled || !r.filePath) return null;
    out = r.filePath;
  }
  running.report = true;
  try {
    await extendedReport(out, app.getVersion(), clips, report, (done, total) => notify(event.sender, 'report:progress', { done, total }));
  } finally {
    running.report = false;
  }
  return out;
});

async function chooseExportPath(defaultName: string): Promise<string | null> {
  const r = await dialog.showSaveDialog(win!, {
    title: 'Сохранить таймлинию',
    defaultPath: defaultName,
    filters: defaultName.endsWith('.fcpxml')
      ? [{ name: 'FCPXML (DaVinci Resolve)', extensions: ['fcpxml'] }]
      : [{ name: 'XML (Final Cut Pro 7) — Premiere Pro, DaVinci Resolve', extensions: ['xml'] }],
  });
  return r.canceled || !r.filePath ? null : r.filePath;
}

ipcMain.on('export:cancel', () => exporting?.controller.abort());
ipcMain.handle('export:save', async (event, defaultName: string, job: TimelineExport, copies: string[] = []) => {
  const path = await chooseExportPath(defaultName);
  if (!path) return null;
  if (allowedMedia.has(path)) {
    throw new Error('Выберите отдельный файл для таймлинии.');
  }
  for (const copy of copies) {
    const expected = verifiedCopies.get(copy);
    if (!expected || expected !== await fileStamp(copy).catch(() => null)) {
      throw new Error('Исправленный WAV удалён или изменился. Верните оригиналы или повторите синхронизацию.');
    }
  }
  if (exporting) throw new Error('Дождитесь окончания экспорта.');
  if (job.cameras.some(c => c.clips.some(k => !allowedMedia.has(k.path)))) throw new Error('Обновите список файлов.');
  const controller = new AbortController();
  const done = saveTimeline(path, job, controller.signal, state => notify(event.sender, 'export:progress', state),
    async ({ created, reused, bytes, directories }) => {
      if (!win || win.isDestroyed() || controller.signal.aborted) return false;
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', title: 'TimesynCam', message: 'Создать новые WAV для монтажа?',
        detail: [
          `Новых файлов — ${created}, около ${Math.ceil(bytes / 1e6).toLocaleString('ru-RU')} МБ.`,
          reused ? `Повторно используем готовые WAV — ${reused}.` : '',
          'Исходники и ранее созданные WAV останутся без изменений.',
          'Подпапки «TimesynCam Audio …» появятся рядом с исходными записями. Сохраните их для монтажа.',
          ...directories.slice(0, 5),
          directories.length > 5 ? `И ещё папок — ${directories.length - 5}.` : '',
        ].filter(Boolean).join('\n'),
        buttons: ['Создать WAV и сохранить', 'Отмена'], defaultId: 1, cancelId: 1, noLink: true,
      });
      return response === 0;
    }, new Set(verifiedCopies.keys()));
  exporting = { controller, done };
  try {
    return await done;
  } catch (e) {
    if (controller.signal.aborted) return null;
    throw e;
  } finally {
    exporting = null;
  }
});

// Папка съёмки, перетащенная целиком: каждая папка с видео или звуком — своя дорожка, как их разложил оператор
// («кам 1», «кам 2», «звук», «звук/подкаст»). Служебные папки карт (PRIVATE/M4ROOT/CLIP, DCIM/100MSDCF…) — часть
// своей карты: дорожкой становится папка выше. Прокси достаются своим клипам и дорожек не дают.
const SERVICE_DIR = /^(clip|clips|dcim|private|m4root|avchd|bdmv|stream|xdroot|sub|thmbnl|general|contents|video|audio|\d{3}[a-z_]{1,8})$/i;
ipcMain.handle('scan:track-folders', async (_e, paths: string[]) => {
  const { media } = await collectPaths(paths);
  const roots = paths.map((p) => p.replace(/[\\/]+$/, ''));
  const trackOf = (file: string): string => {
    let dir = dirname(file);
    while (SERVICE_DIR.test(basename(dir)) && !roots.includes(dir) && dirname(dir) !== dir) dir = dirname(dir);
    return dir;
  };
  // Дорожке — только файлы её папки (с прокси): вложенная папка со своими файлами — уже другая дорожка.
  const groups = new Map<string, string[]>();
  for (const m of media) groups.set(trackOf(m.path), [...(groups.get(trackOf(m.path)) ?? []), m.path, ...(m.proxyPath ? [m.proxyPath] : [])]);
  return [...groups].sort((a, b) => a[0].localeCompare(b[0], 'ru', { numeric: true })).map(([folder, files]) => ({ folder, files }));
});

ipcMain.handle('shell:reveal', (_e, path: string) => shell.showItemInFolder(path));

// Внешние ссылки открываются в браузере — только эти, по имени, а не любой адрес из интерфейса.
const LINKS: Record<string, string> = {
  support: 'https://pay.cloudtips.ru/p/17376eab',
  github: 'https://github.com/agrebru-glitch/timesyncam',
  release: 'https://github.com/agrebru-glitch/timesyncam/releases/latest',
  telegram: 'https://t.me/timesyncam',
};
ipcMain.handle('shell:open-link', (_e, name: string) => {
  const url = LINKS[name];
  if (url) void shell.openExternal(url);
});
ipcMain.handle('app:tools', () => toolsAvailable());

// Новая версия: проверка один раз за запуск, в фоне. Без установки (разработка) и в проверке сборки (SYNC_AUTOLOAD) не идёт.
// SYNC_UPDATE_FROM=0.3.1 включает её с подменённой своей версией — чтобы посмотреть окошко о новой версии.
let updateCheck: Promise<{ version: string } | null> = Promise.resolve(null);
ipcMain.handle('app:update', () => updateCheck);

// Если программу запустили из терминала и закрыли его, запись в консоль падает с EPIPE —
// это не повод показывать пользователю окно с ошибкой.
for (const s of [process.stdout, process.stderr]) s?.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code !== 'EPIPE') throw e;
});

// Windows группирует окна на панели задач по этому имени — со значком TimesynCam, а не Electron.
if (process.platform === 'win32') app.setAppUserModelId('io.github.agrebru-glitch.timesyncam');

// На Mac меню программы всегда на виду в верхней строке экрана — делаем его русским.
// Пункт «Правка» нужен и для ⌘C / ⌘V в полях ввода.
function setMacMenu(): void {
  app.setAboutPanelOptions({
    applicationName: 'TimesynCam',
    applicationVersion: app.getVersion(),
    copyright: '© 2026 Andrey Grebenikov · GPL-3.0',
    website: LINKS.github,
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'TimesynCam',
      submenu: [
        { role: 'about', label: 'О программе TimesynCam' },
        { type: 'separator' },
        { role: 'hide', label: 'Скрыть TimesynCam' },
        { role: 'hideOthers', label: 'Скрыть остальные' },
        { role: 'unhide', label: 'Показать все' },
        { type: 'separator' },
        { role: 'quit', label: 'Завершить TimesynCam' },
      ],
    },
    {
      label: 'Правка',
      submenu: [
        { role: 'undo', label: 'Отменить' },
        { role: 'redo', label: 'Повторить' },
        { type: 'separator' },
        { role: 'cut', label: 'Вырезать' },
        { role: 'copy', label: 'Скопировать' },
        { role: 'paste', label: 'Вставить' },
        { role: 'selectAll', label: 'Выбрать все' },
      ],
    },
    {
      label: 'Вид',
      submenu: [{ role: 'togglefullscreen', label: 'Полноэкранный режим' }],
    },
    {
      label: 'Окно',
      submenu: [
        { role: 'minimize', label: 'Свернуть' },
        { role: 'zoom', label: 'Изменить масштаб' },
        { type: 'separator' },
        { role: 'close', label: 'Закрыть окно' },
        { role: 'front', label: 'Все окна — на передний план' },
      ],
    },
    {
      role: 'help',
      label: 'Справка',
      submenu: [{ label: 'TimesynCam на GitHub', click: () => void shell.openExternal(LINKS.github) }],
    },
  ]));
}

app.whenReady().then(() => {
  if (process.platform === 'darwin') {
    setMacMenu();
    // Без установки (npm start) в Dock — значок Electron; ставим свой.
    if (!app.isPackaged) app.dock?.setIcon(join(__dirname, '../icon.png'));
  }
  registerMediaProtocol();
  const from = process.env.SYNC_UPDATE_FROM;
  if (from || (app.isPackaged && !process.env.SYNC_AUTOLOAD)) updateCheck = checkForUpdate(from ?? app.getVersion());
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
