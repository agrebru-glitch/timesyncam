import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, shell } from 'electron';
import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, sep } from 'node:path';
import { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { AUDIO_EXT, collectPaths, scanPaths, VIDEO_EXT } from './scan.ts';
import { grabFrame, killActiveTools, toolPath, toolsAvailable } from './ffmpeg.ts';
import { audioPreview, audioWaveform, clearAudioCaches } from './audio.ts';
import type { AudioJob, AudioSyncResult } from '../core/audioSync.ts';
import type { DriftJob, DriftRendered } from '../core/driftExport.ts';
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
const running = { scans: 0, report: false, drift: false };

// Встроенный плеер получает доступ только к файлам, которые программа сама нашла при сканировании.
const allowedMedia = new Set<string>();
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
  // Закрытие посреди экспорта, отчёта, чтения клипов или сверки по звуку — сначала спросить: работа прервётся,
  // а незаконченный архив или копии звука останутся неполными.
  win.on('close', (e) => {
    const what = [
      running.drift && 'выравнивание звука для экспорта',
      running.report && 'расширенный отчёт',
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
      void stopWorker(syncWorker);
      void stopWorker(driftWorker);
      syncWorker = null;
      driftWorker = null;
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
  const result = await scanPaths(paths, (done, total) => notify(event.sender, 'scan:progress', { scanId, done, total })).finally(() => {
    running.scans -= 1;
  });
  if (gen === projectGen) {
    for (const c of result.clips) {
      allowedMedia.add(c.path);
      if (c.proxyPath) allowedMedia.add(c.proxyPath);
    }
  }
  return result;
});

ipcMain.handle('media:grab', async (_e, path: string, seconds: number) => {
  if (!allowedMedia.has(path)) return null;
  return grabFrame(path, seconds);
});

// Сверка по звуку — в фоновом потоке. Поток живёт, пока открыта программа, и помнит прочитанный звук;
// «Остановить» завершает его, следующая сверка запустит новый.
let syncWorker: Worker | null = null;
let syncJob: { resolve: (r: AudioSyncResult | null) => void; reject: (e: Error) => void; progress: (done: number, total: number) => void } | null = null;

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
  w.on('message', (m: { type: 'progress'; done: number; total: number } | { type: 'done'; result: AudioSyncResult } | { type: 'error'; message: string }) => {
    if (syncWorker !== w) return;
    if (m.type === 'progress') syncJob?.progress(m.done, m.total);
    else if (m.type === 'done') finishJob((j) => j.resolve(m.result));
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
    syncJob = { resolve, reject, progress: (done, total) => notify(event.sender, 'sync:progress', { done, total }) };
    try {
      worker.postMessage(job);
    } catch (e) {
      syncJob = null;
      reject(e);
    }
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
    new Promise<void>((r) => setTimeout(r, 80)),
  ]);
  await w.terminate().catch(() => undefined);
}

// Новый проект: всё, что программа прочитала, — из памяти, доступ плеера к файлам старого проекта закрыт.
// Сами файлы не трогаются. Фоновый поток сверки помнит звук — он завершается, следующая сверка запустит новый.
ipcMain.handle('app:clear', async () => {
  projectGen += 1;
  const sw = syncWorker;
  const dw = driftWorker;
  syncWorker = null;
  driftWorker = null;
  finishJob((j) => j.resolve(null));
  clearAudioCaches();
  killActiveTools();
  allowedMedia.clear();
  await Promise.all([stopWorker(sw), stopWorker(dw)]);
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

ipcMain.handle('export:save', async (_e, defaultName: string, content: string) => {
  const path = await chooseExportPath(defaultName);
  if (!path) return null;
  await writeFile(path, content, 'utf8');
  return path;
});

// Экспорт с выровненным звуком: место для XML выбирается один раз, рядом с ним — папка с копиями.
// Писать программа может только туда, куда пользователь сам указал в окне сохранения.
let exportTarget: string | null = null;
ipcMain.handle('export:choose', async (_e, defaultName: string) => {
  exportTarget = await chooseExportPath(defaultName);
  return exportTarget;
});
ipcMain.handle('export:write', async (_e, path: string, content: string) => {
  if (!exportTarget || path !== exportTarget) return null;
  await writeFile(path, content, 'utf8');
  return path;
});
ipcMain.handle('drift:render', (event, target: string, jobs: DriftJob[]) => {
  if (running.drift || !exportTarget || target !== exportTarget) return null;
  if (jobs.some((j) => !allowedMedia.has(j.path) || j.checks.some((c) => !allowedMedia.has(c.refPath)))) return null;
  // Имя копии — «Дорожка/файл.wav»: не глубже одной папки, без «..» и запрещённых знаков.
  const segment = (x: string) => x.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '_').trim() || '_';
  const safe = jobs.map((j) => ({ ...j, outName: j.outName.split(/[\\/]/).filter(Boolean).slice(-2).map(segment).join(sep) }));
  const outDir = join(dirname(target), `${basename(target).replace(/\.[^.]+$/, '')} — выровненный звук`);
  const path = join(__dirname, 'driftWorker.cjs').replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);
  const w = new Worker(path, { workerData: { tools: { ffmpeg: toolPath('ffmpeg'), ffprobe: toolPath('ffprobe') } } });
  running.drift = true;
  driftWorker = w;
  return new Promise<DriftRendered[] | null>((resolve) => {
    w.on('message', (m: { type: 'progress'; done: number; total: number } | { type: 'done'; results: DriftRendered[] } | { type: 'error'; message: string }) => {
      if (m.type === 'progress') notify(event.sender, 'drift:progress', { done: m.done, total: m.total });
      else {
        resolve(m.type === 'done' ? m.results : null);
        void w.terminate();
      }
    });
    w.on('error', () => resolve(null));
    w.on('exit', () => resolve(null));
    w.postMessage({ outDir, jobs: safe });
  }).finally(() => {
    running.drift = false;
    if (driftWorker === w) driftWorker = null;
  });
});
let driftWorker: Worker | null = null;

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
