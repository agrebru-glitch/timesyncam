import type { Camera, ClipMeta, Placement, SyncResult } from './types.ts';
import { buildFcp7Xml, timelineOrigin, type ExportOptions } from './fcp7.ts';
import { buildFcpxml, recorderFrames } from './fcpxml.ts';
import { rateValue } from './timecode.ts';
import { trackOrder } from './trackOrder.ts';

export interface TimelineExport {
  cameras: Camera[];
  sync: SyncResult;
  opts: ExportOptions;
  fcpxml: boolean;
  precise: boolean;
}

export const WAVE_FOLDER = 'TimesynCam Audio ';
export const isWaveFolder = (name: string) => name.startsWith(WAVE_FOLDER) && /^[a-z0-9]{6}$/i.test(name.slice(WAVE_FOLDER.length));
export type ExportProgress = { checking: boolean; percent: number };
export type SavedTimeline = { path: string; reused: number; created: number };
export type WaveNotice = { reused: number; created: number; bytes: number; directories: string[] };
type Part = { id: string; path: string; at: number; length: number; take: number };
export interface WaveTrack {
  name: string;
  lane: number;
  frame: number;
  rate: number;
  channels: number;
  samples: number;
  parts: Part[];
  codec: string;
}

export const sampleBytes = (codec: string) => codec === 's24le' ? 3 : codec === 's16le' ? 2 : 4;
export const trackBytes = (w: WaveTrack) => w.samples * w.channels * sampleBytes(w.codec);

// Сравниваем только одновременно звучащие дорожки. Общий перенос начала таймлинии не меняет синхрон.
export function planExport({ cameras, sync, opts, fcpxml }: TimelineExport) {
  const fps = rateValue(opts.rate);
  const clips = new Map(cameras.flatMap(cam => cam.clips.map(c => [c.id, c] as const)));
  const list = [...sync.placements].sort((a, b) => a.start - b.start);
  const origin = timelineOrigin(sync.placements.map(p => ({
    start: p.start, weight: p.end - p.start, shift: opts.appliedShifts?.get(p.clipId),
    exact: fcpxml && !clips.get(p.clipId)!.hasVideo,
  })), fps);
  // При округлении вниз первый WAV может оказаться до нулевого кадра. Сдвигаем всё на целое число кадров.
  const firstWave = list.find(p => !clips.get(p.clipId)!.hasVideo);
  const pad = Math.max(0, -Math.floor(((firstWave?.start ?? origin) - origin) * fps));
  const waves: WaveTrack[] = [];
  const nextLane = new Map<string, number>();
  const names = new Map(cameras.map(cam => [cam.id, cam.name]));
  for (const p of list) nextLane.set(p.cameraId, Math.max(nextLane.get(p.cameraId) ?? 0, p.lane + 1));
  const available = new Map<string, { lane: number; endFrame: number }[]>();
  const lanes = new Map<string, { wave: WaveTrack; end: number; endFrame: number }>();
  const risks: { name: string; at: number; ms: number }[] = [];
  let playing: { key: string; end: number; error: number; video: boolean }[] = [];
  let pairMs = 0, cameraMs = 0, preciseCameraMs = 0, gapMs = 0, extraLanes = 0, blocked = '';
  for (const p of list) {
    const c = clips.get(p.clipId)!;
    if (c.hasVideo && (opts.cameraAudio === false || !c.audioChannels)) continue;
    const sr = c.audioSampleRate ?? 48000;
    const exact = (p.start - origin) * fps;
    const range = fcpxml && !c.hasVideo ? recorderFrames(exact, c.durationSec, fps, sr)
      : { offset: Math.round(exact), trim: 0, frames: Math.max(1, Math.round(c.durationSec * fps)) };
    const error = ((range.offset - exact) / fps - range.trim / sr) * 1000;
    const key = JSON.stringify([p.cameraId, p.lane]);
    playing = playing.filter(x => x.end > p.start);
    for (const other of playing) {
      if ((c.hasVideo && other.video) || key === other.key) continue;
      const delta = Math.abs(error - other.error);
      if (c.hasVideo || other.video) {
        cameraMs = Math.max(cameraMs, delta);
        preciseCameraMs = Math.max(preciseCameraMs, Math.abs(c.hasVideo ? error : other.error));
      } else pairMs = Math.max(pairMs, delta);
    }
    playing.push({ key, end: p.end, error, video: c.hasVideo });
    if (c.hasVideo) continue;
    const prev = lanes.get(key);
    const pause = prev ? p.start - prev.end : Infinity;
    if (prev && pause >= -.001 && pause < 1 / fps) {
      const hole = (range.offset - prev.endFrame) / fps - Math.max(0, pause);
      if (hole > 1 / sr) {
        risks.push({ name: names.get(p.cameraId)!, at: prev.endFrame / fps, ms: 1000 * hole });
        gapMs = Math.max(gapMs, 1000 * hole);
      }
    }
    if (!c.audioSampleRate || !Number.isInteger(sr) || sr < 8000 || sr > 384000 ||
        !Number.isInteger(c.audioChannels) || c.audioChannels < 1 || c.audioChannels > 8 || c.audioStartSec) {
      blocked = 'Проверьте частоту, начало и число каналов звуковых файлов.';
    }
    // Не скрываем настоящие наложения и не заполняем длительные паузы гигабайтами тишины.
    const codec = /^pcm_(s16le|s24le|s32le|f32le)$/.exec(c.codec ?? '')?.[1] ?? 's24le';
    let wave = prev?.wave;
    const tracks = available.get(key) ?? [{ lane: p.lane, endFrame: -Infinity }];
    available.set(key, tracks);
    if (!wave || pause > 1 || pause < -.001 || wave.rate !== sr || wave.channels !== c.audioChannels || wave.codec !== codec) {
      const label = Array.from(names.get(p.cameraId)!.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')).slice(0, 40).join('');
      const frame = Math.floor(exact) + pad;
      let track = tracks.find(t => t.endFrame <= frame);
      if (!track) {
        const lane = nextLane.get(p.cameraId)!;
        nextLane.set(p.cameraId, lane + 1);
        track = { lane, endFrame: -Infinity };
        tracks.push(track);
        extraLanes++;
      }
      wave = { name: String(waves.length + 1).padStart(3, '0') + ' ' + label + '.wav',
        frame, lane: track.lane, rate: sr, channels: c.audioChannels, samples: 0, parts: [], codec };
      waves.push(wave);
    }
    const at = Math.round(((exact + pad - wave.frame) / fps) * sr);
    const length = Math.round(c.durationSec * sr);
    const last = wave.parts.at(-1);
    // В пределах погрешности измерения бережём начало следующего файла. Все времена абсолютные.
    if (last) last.take = Math.min(last.length, at - last.at);
    if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(length) || length < 1 || (last && last.take < 1)) {
      blocked = 'Не удалось определить границы записи.';
    }
    wave.parts.push({ id: c.id, path: c.path, at, length, take: length });
    // Дополняем тишиной лишь последний неполный кадр, чтобы импорт не обрезал конец.
    const frames = Math.ceil((at + length) * fps / sr - 1e-9);
    wave.samples = Math.ceil(frames * sr / fps - 1e-8);
    tracks.find(t => t.lane === wave.lane)!.endFrame = wave.frame + frames;
    lanes.set(key, { wave, end: p.end, endFrame: range.offset + range.frames });
  }
  return { origin, pad, waves, blocked, gaps: risks.length, risks, gapMs, pairMs, cameraMs, preciseCameraMs, extraLanes,
    bytes: waves.reduce((s, w) => s + trackBytes(w), 0) };
}

export function timelineXml(job: TimelineExport, paths?: string[], plan = planExport(job)) {
  const { fcpxml, precise } = job;
  let { cameras, sync, opts } = job;
  const fps = rateValue(opts.rate);
  if (precise) {
    if (plan.blocked || !paths?.length || paths.length !== plan.waves.length) throw new Error(plan.blocked || 'Не все WAV подготовлены.');
    const first = new Map(plan.waves.map((w, i) => [w.parts[0].id, { w, path: paths[i] }]));
    const merged = new Set(plan.waves.flatMap(w => w.parts.slice(1).map(part => part.id)));
    const keep = (id: string) => !merged.has(id);
    cameras = trackOrder(cameras, opts.materialOrder ?? true).map(cam => ({ ...cam, clips: cam.clips.filter(c => keep(c.id)).map((c): ClipMeta => {
      const item = first.get(c.id);
      if (!item) return c;
      const { w, path } = item;
      const durationSec = w.samples / w.rate;
      return { ...c, path, name: w.name, tc: null, audioStartSec: 0, durationSec, recordedSec: durationSec,
        proxyPath: null, codec: 'pcm_' + w.codec, sizeBytes: trackBytes(w) };
    }) }));
    const placements = sync.placements.filter(p => keep(p.clipId)).map((p): Placement => {
      const w = first.get(p.clipId)?.w;
      const start = w ? w.frame / fps : p.start - plan.origin + plan.pad / fps;
      return { ...p, lane: w?.lane ?? p.lane, start, end: start + (w ? w.samples / w.rate : p.end - p.start) };
    });
    sync = { ...sync, placements, start: 0, end: Math.max(...placements.map(p => p.end)) };
    opts = { ...opts, origin: 0, preordered: true };
  }
  return fcpxml ? buildFcpxml(cameras, sync, opts) : buildFcp7Xml(cameras, sync, opts);
}
