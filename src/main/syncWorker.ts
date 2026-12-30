// Сверка по звуку — в отдельном потоке, чтобы окно программы не замирало, пока она считает.
// Поток читает звук через ffmpeg, хранит недавние отпечатки и окна в пределах
// бюджета памяти. Остановка сверки завершает поток и освобождает кэш.
import { parentPort, workerData } from 'node:worker_threads';
import { prepareDrift } from './drift.ts';
import { heardCameras } from '../core/audioSync.ts';
import { runSync } from '../core/sync.ts';
import { alignByAudio } from '../core/align.ts';
import type { AudioJob, SyncPhase } from '../core/audioSync.ts';
import type { ClipMeta } from '../core/types.ts';
import { spectralSamples, audioFeatures, sampleKey, syncSamples, audioWholeFeatures, clipTiming, type WatchPause } from './audio.ts';
import { MediaQueue } from '../core/readQueue.ts';
import { detectMedia } from './volumes.ts';
import { killActiveTools, useToolPaths } from './ffmpeg.ts';

useToolPaths(workerData.tools);

let aborted = false;
let detection: AbortController | undefined;
let setPaused: ((pause: boolean) => void) | undefined;

parentPort!.on('message', async (msg: AudioJob | { type: 'cancel' } | { type: 'pause'; paused: boolean }) => {
  if ('type' in msg) {
    if (msg.type === 'pause') {
      setPaused?.(msg.paused);
      return;
    }
    aborted = true;
    setPaused?.(false);
    detection?.abort();
    killActiveTools();
    return;
  }
  const job = msg as AudioJob;
  aborted = false;
  try {
    const enabled = new Set(job.enabled);
    const files = new MediaQueue(8, 1);
    const active = new Set<{ file: string; seconds?: number; duration: number }>();
    const streams = new Set<(paused: boolean) => void>();
    let waiting = 0, fast = 0, cautious = 0, done = 0, total = 0, last = 0;
    let phase: SyncPhase = 'disks', completed = 0, count = 0;
    let pause: Promise<void> | undefined;
    let resume: (() => void) | undefined;
    const report = (force = false) => {
      if (aborted || (!force && Date.now() - last < 200)) return;
      last = Date.now();
      const current = active.values().next().value;
      const running = pause && phase === 'drift' ? 0 : active.size - (pause ? streams.size : 0);
      parentPort!.postMessage({ type: 'progress', done, total, activity: {
        phase, completed, count, active: running, waiting, fast, cautious,
        pause: pause ? (running || detection ? 'pausing' : 'paused') : undefined,
        file: current?.file, fileSeconds: current?.seconds, duration: current?.duration,
      } });
    };
    const watchPause: WatchPause = notify => {
      streams.add(notify);
      if (pause) {
        notify(true);
        report(true);
      }
      return () => { streams.delete(notify); };
    };
    // Короткие измерения завершаются штатно, потоки целых файлов
    // приостанавливаются на месте. Новые чтения и пары ждут продолжения.
    setPaused = value => {
      if (value === !!pause) return;
      if (value) pause = new Promise<void>(resolve => { resume = resolve; });
      else {
        pause = undefined;
        resume?.();
        resume = undefined;
      }
      for (const notify of streams) notify(value);
      report(true);
    };
    report(true);
    detection = new AbortController();
    const paths = job.cameras.filter(c => enabled.has(c.id)).flatMap(c => c.clips
      .filter(k => k.audioChannels > 0 && k.captureFps === null).map(k => k.path));
    const media = await detectMedia(paths, detection.signal);
    detection = undefined;
    if (aborted) return;
    for (const path of new Set(paths)) {
      if (media.get(path)?.kind === 'ssd') fast++;
      else cautious++;
    }
    if (pause) {
      report(true);
      await pause;
      if (aborted) return;
    }
    const read = async <T>(clip: ClipMeta, fn: (progress: (s: number) => void) => Promise<T | null>) => {
      if (aborted) return null;
      waiting++;
      return files.run(media.get(clip.path), async () => {
        if (pause) await pause;
        waiting--;
        if (aborted) return null;
        const item = { file: clip.name, duration: clip.durationSec, seconds: undefined as number | undefined };
        active.add(item);
        report();
        try {
          return await fn(s => { item.seconds = s; report(); });
        } finally {
          active.delete(item);
          report(!!pause && active.size === streams.size);
          if (pause) await pause;
        }
      });
    };
    // Сверка всех дорожек со всеми: каждая пара — по всей длине записи, с проверкой по всей общей части.
    const result = await alignByAudio(job.cameras, job.coarse, {
      spectral: (c, s, d, stereo) => read(c, () => spectralSamples(c.path, s, d, clipTiming(c), stereo)),
      features: (clip, start, dur) => read(clip, () => audioFeatures(clip.path, start, dur, clipTiming(clip))),
      sampleKey: (clip, start, dur, ch) => read(clip, () => sampleKey(clip.path, start, dur, ch, clipTiming(clip))),
      samples: (clip, start, dur, ch) => read(clip, () => syncSamples(clip.path, start, dur, ch, clipTiming(clip))),
      whole: (clip) => read(clip, progress => audioWholeFeatures(clip.path, clip.durationSec, clipTiming(clip), progress, watchPause)),
    }, {
      searchSec: job.searchSec,
      maxAnchors: job.maxAnchors,
      isEnabled: (id) => enabled.has(id),
      pre: job.pre,
      fixed: new Set(job.fixed),
      controlClips: new Set(job.controlClips),
      shouldAbort: () => aborted,
      waitIfPaused: () => pause,
      readOrder: c => media.get(c.path)?.id ?? '?',
      onProgress: (n, size) => { done = n; total = size; report(n === size); },
      onPhase: (name, n = 0, size = 0) => {
        const changed = name !== phase;
        phase = name;
        completed = n;
        count = size;
        report(changed);
      },
    });
    if (job.correctDrift && !aborted && result.drift?.some(d => d.apply)) {
      const sync = runSync(job.cameras, result.corrections, new Set([...heardCameras(result), ...job.fixed]), result.channelPairs);
      result.driftReview = await prepareDrift(job.cameras, sync, result, job.fixed, (n, size, file) => {
        const entering = phase !== 'drift';
        phase = 'drift';
        completed = n;
        count = size;
        active.clear();
        if (file) active.add({ file, duration: 0 });
        report(entering || (Number.isInteger(n) && !file));
      }, async () => {
        if (pause) await pause;
        if (aborted) throw new Error('Сверка остановлена');
      });
    }
    if (!aborted) parentPort!.postMessage({ type: 'done', result });
  } catch (e) {
    if (!aborted) parentPort!.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  } finally {
    setPaused = undefined;
    detection = undefined;
    if (aborted) parentPort!.close();
  }
});
