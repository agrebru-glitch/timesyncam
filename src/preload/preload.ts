import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { Medium } from '../core/readQueue.ts';
import type { SyncProgress } from '../core/audioSync.ts';

const previewMedia = new Map<string, Medium>();

const api = {
  pickFolders: (): Promise<string[] | null> => ipcRenderer.invoke('dialog:pick-folder'),
  pickFiles: (): Promise<string[] | null> => ipcRenderer.invoke('dialog:pick-files'),
  scanPaths: async (scanId: string, paths: string[]) => {
    const { media, ...result } = await ipcRenderer.invoke('scan:paths', scanId, paths);
    for (const [path, medium] of media) previewMedia.set(path, medium);
    return result;
  },
  medium: (path: string) => previewMedia.get(path),
  trackFolders: (paths: string[]): Promise<{ folder: string; files: string[] }[]> => ipcRenderer.invoke('scan:track-folders', paths),
  onScanProgress: (cb: (p: { scanId: string; done: number; total: number }) => void) => {
    const listener = (_e: unknown, p: { scanId: string; done: number; total: number }) => cb(p);
    ipcRenderer.on('scan:progress', listener);
    return () => ipcRenderer.removeListener('scan:progress', listener);
  },
  onAutoload: (cb: (p: { folders: string[]; sync: boolean; tab?: string; at?: string; menu?: boolean; order?: boolean; view?: string; control?: string; mode?: string; qr?: boolean; preview?: string }) => void) => {
    ipcRenderer.on('app:autoload', (_e, p) => cb(p));
  },
  videoPart: (request: import('../core/preview.ts').VideoRequest) => ipcRenderer.invoke('video:part', request),
  cancelVideo: (id: string) => ipcRenderer.send('video:cancel', id),
  grabFrame: (path: string, seconds: number): Promise<string | null> => ipcRenderer.invoke('media:grab', path, seconds),
  syncAudio: (job: unknown) => ipcRenderer.invoke('sync:audio', job),
  cancelSync: () => ipcRenderer.invoke('sync:cancel'),
  pauseSync: (paused: boolean) => ipcRenderer.invoke('sync:pause', paused),
  clearProject: () => {
    previewMedia.clear();
    return ipcRenderer.invoke('app:clear');
  },
  onSyncProgress: (cb: (p: SyncProgress) => void) => {
    const listener = (_e: unknown, p: SyncProgress) => cb(p);
    ipcRenderer.on('sync:progress', listener);
    return () => ipcRenderer.removeListener('sync:progress', listener);
  },
  waveform: (path: string, audioStartSec: number): Promise<Uint8Array | null> => ipcRenderer.invoke('audio:waveform', path, audioStartSec),
  previewAudio: (path: string, startSec: number, durSec: number, audioStartSec: number): Promise<Float32Array | null> =>
    ipcRenderer.invoke('audio:preview', path, startSec, durSec, audioStartSec),
  scanQr: (path: string, localSec: number, fps: number, width: number, height: number, durationSec: number) =>
    ipcRenderer.invoke('qr:scan', path, localSec, fps, width, height, durationSec),
  saveExport: (defaultName: string, job: import('../core/recorderExport.ts').TimelineExport, copies: string[]): Promise<import('../core/recorderExport.ts').SavedTimeline | null> =>
    ipcRenderer.invoke('export:save', defaultName, job, copies),
  cancelExport: () => ipcRenderer.send('export:cancel'),
  onExportProgress: (cb: (state: import('../core/recorderExport.ts').ExportProgress) => void) => {
    const listener = (_e: unknown, p: import('../core/recorderExport.ts').ExportProgress) => cb(p);
    ipcRenderer.on('export:progress', listener);
    return () => ipcRenderer.removeListener('export:progress', listener);
  },
  saveExtendedReport: (defaultName: string, clips: { camera: string; path: string; audioChannels: number }[], report: string): Promise<string | null> =>
    ipcRenderer.invoke('report:extended', defaultName, clips, report),
  onReportProgress: (cb: (p: { done: number; total: number }) => void) => {
    const listener = (_e: unknown, p: { done: number; total: number }) => cb(p);
    ipcRenderer.on('report:progress', listener);
    return () => ipcRenderer.removeListener('report:progress', listener);
  },
  reveal: (path: string) => ipcRenderer.invoke('shell:reveal', path),
  openLink: (name: 'support' | 'github' | 'release' | 'telegram') => ipcRenderer.invoke('shell:open-link', name),
  tools: (): Promise<{ ffprobe: boolean; ffmpeg: boolean }> => ipcRenderer.invoke('app:tools'),
  checkUpdate: (): Promise<{ version: string } | null> => ipcRenderer.invoke('app:update'),
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
};

contextBridge.exposeInMainWorld('api', api);

export type Api = typeof api;
