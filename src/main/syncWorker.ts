// Сверка по звуку — в отдельном потоке, чтобы окно программы не замирало, пока она считает.
// Поток сам читает звук через ffmpeg и держит прочитанное в памяти до закрытия программы:
// повторная синхронизация не читает файлы заново. Остановить сверку — значит завершить поток.
import { parentPort, workerData } from 'node:worker_threads';
import { alignByAudio } from '../core/align.ts';
import type { AudioJob } from '../core/audioSync.ts';
import { audioFeatures, audioSamples, audioWholeFeatures, clipTiming } from './audio.ts';
import { killActiveTools, useToolPaths } from './ffmpeg.ts';

useToolPaths(workerData.tools);

let aborted = false;

parentPort!.on('message', async (msg: AudioJob | { type: 'cancel' }) => {
  if (msg && typeof msg === 'object' && 'type' in msg && msg.type === 'cancel') {
    aborted = true;
    killActiveTools();
    return;
  }
  const job = msg as AudioJob;
  aborted = false;
  try {
    const enabled = new Set(job.enabled);
    // Сверка всех дорожек со всеми: каждая пара — по всей длине записи, с проверкой по всей общей части.
    const result = await alignByAudio(job.cameras, job.coarse, {
      features: (clip, start, dur) => audioFeatures(clip.path, start, dur, clipTiming(clip)),
      samples: (clip, start, dur, ch) => audioSamples(clip.path, start, dur, ch, clipTiming(clip)),
      whole: (clip) => audioWholeFeatures(clip.path, clip.durationSec, clipTiming(clip)),
    }, {
      searchSec: job.searchSec,
      maxAnchors: job.maxAnchors,
      isEnabled: (id) => enabled.has(id),
      pre: job.pre,
      fixed: new Set(job.fixed),
      controlClips: new Set(job.controlClips),
      shouldAbort: () => aborted,
      onProgress: (done, total) => parentPort!.postMessage({ type: 'progress', done, total }),
    });
    if (!aborted) parentPort!.postMessage({ type: 'done', result });
  } catch (e) {
    if (!aborted) parentPort!.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
});
