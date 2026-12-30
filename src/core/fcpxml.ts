// Экспорт таймлинии в FCPXML 1.10 — для DaVinci Resolve.
// В отличие от FCP7 XML, звук без видео (рекордер) ставится точно до сэмпла: клип встаёт на ближайший кадр,
// а доля кадра срезается с его начала. Оригинальные файлы не меняются.
import type { Camera, ClipMeta, Rate, SyncResult } from './types.ts';
import { trackOrder } from './trackOrder.ts';
import { laneName } from './channels.ts';
import { bwfOrigin, nominalRate, parseTc, rateValue, sameRate, tcToFrameCount } from './timecode.ts';
import type { ExportOptions } from './fcp7.ts';
import { timelineOrigin } from './fcp7.ts';

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function fileUrl(p: string): string {
  const norm = p.replace(/\\/g, '/');
  const withRoot = /^[A-Za-z]:\//.test(norm) ? `/${norm}` : norm;
  return `file://${encodeURI(withRoot).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;
}

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return Math.abs(a);
}

// Время FCPXML — дробь секунд: «1001/30000s», «3/2s», «0s».
function t(num: number, den: number): string {
  if (num === 0) return '0s';
  const g = gcd(num, den);
  const n = num / g;
  const d = den / g;
  return d === 1 ? `${n}s` : `${n}/${d}s`;
}
const frames = (n: number, r: Rate) => t(n * r.den, r.num);
const samples = (n: number, sr: number) => t(n, sr);

function addFrames(start: string, count: number, rate: Rate): string {
  const [num, den = '1'] = start.slice(0, -1).split('/');
  return t(Number(num) * rate.num + count * rate.den * Number(den), Number(den) * rate.num);
}

// Начало видео — в кадрах клипа.
function assetStartFrames(c: ClipMeta, r: Rate): number {
  if (!c.tc || c.tc.source === 'bwf') return 0;
  const parts = parseTc(c.tc.text);
  const nominal = nominalRate(rateValue(r));
  return parts && parts.f < nominal ? tcToFrameCount(parts, nominal) : 0;
}

// Эти же границы использует проверка до сохранения.
export function recorderFrames(exact: number, duration: number, fps: number, sr: number) {
  const offset = Math.ceil(exact - 1e-9);
  const trim = Math.round(((offset - exact) / fps) * sr);
  return { offset, trim, frames: Math.max(1, Math.floor((duration - trim / sr) * fps + 1e-6)) };
}

export function buildFcpxml(cameras: Camera[], result: SyncResult, opts: ExportOptions): string {
  const seq = opts.rate;
  const seqFps = rateValue(seq);
  // Дробную часть начала BWF Resolve принимает за дополнительную обрезку.
  // На границе ровно в полкадра сохраняем исходную метку в описании файла.
  // Вхождение на таймлинии отсчитываем от начала кадра, срез — в отсчётах.
  const audioStart = (c: ClipMeta, trim?: number) => {
    const sr = c.audioSampleRate ?? 48000;
    if (c.tc?.source !== 'bwf') return samples(trim ?? 0, sr);
    const origin = bwfOrigin(c.tc.seconds, sr, seq);
    if (trim === undefined && origin.halfFrame) return samples(origin.samples, sr);
    return addFrames(samples(trim ?? 0, sr), origin.frame, seq);
  };
  const clipsById = new Map<string, ClipMeta>();
  for (const cam of cameras) for (const c of cam.clips) clipsById.set(c.id, c);

  // Таймлиния начинается с 00:00:00:00 — с первого клипа съёмки, остальные стоят от него на своих местах.
  // С тайм-кодом времени суток клипы оказывались за много часов от начала, и DaVinci зависал на импорте.
  const seqStartEpoch = opts.origin ?? timelineOrigin(result.placements.map((p) => ({ start: p.start, shift: opts.appliedShifts?.get(p.clipId), weight: p.end - p.start, exact: !clipsById.get(p.clipId)?.hasVideo })), seqFps);

  const formats = new Map<string, string>();
  const formatXml: string[] = [`<format id="r0" frameDuration="${frames(1, seq)}" width="${opts.width}" height="${opts.height}"/>`];
  const formatOf = (c: ClipMeta): string => {
    const r = c.rate ?? seq;
    const key = `${r.num}/${r.den} ${c.width ?? opts.width}x${c.height ?? opts.height}`;
    let id = formats.get(key);
    if (!id) {
      id = `r${formats.size + 1}`;
      formats.set(key, id);
      formatXml.push(`<format id="${id}" frameDuration="${frames(1, r)}" width="${c.width ?? opts.width}" height="${c.height ?? opts.height}"/>`);
    }
    return id;
  };

  const assets = new Map<string, string>();
  const assetXml: string[] = [];
  const assetOf = (c: ClipMeta): string => {
    let id = assets.get(c.id);
    if (id) return id;
    id = `a${assets.size + 1}`;
    assets.set(c.id, id);
    const sr = c.audioSampleRate ?? 48000;
    const audio = c.audioChannels > 0 ? ` hasAudio="1" audioSources="1" audioChannels="${c.audioChannels}" audioRate="${sr}"` : '';
    let timing: string;
    if (c.hasVideo) {
      const r = c.rate ?? seq;
      const dur = c.frames ?? Math.round(c.durationSec * rateValue(r));
      timing = `start="${frames(assetStartFrames(c, r), r)}" duration="${frames(dur, r)}" hasVideo="1" format="${formatOf(c)}"`;
    } else {
      timing = `start="${audioStart(c)}" duration="${samples(Math.round(c.durationSec * sr), sr)}"`;
    }
    assetXml.push(`<asset id="${id}" name="${esc(c.name)}" ${timing}${audio}><media-rep kind="original-media" src="${esc(fileUrl(c.path))}"/></asset>`);
    return id;
  };

  // Дорожки: видео камер — над основной (lane 1, 2, …), звук без видео — под ней (lane −1, −2, …).
  const laneOf = new Map<string, number>();
  let nextUp = 1;
  let nextDown = -1;
  const lane = (camId: string, camLane: number, video: boolean): number => {
    const key = `${camId}|${camLane}|${video}`;
    let l = laneOf.get(key);
    if (l === undefined) {
      l = video ? nextUp++ : nextDown--;
      laneOf.set(key, l);
    }
    return l;
  };

  // Папки — ключевыми словами: DaVinci не переносит из FCPXML корзины, но по ключевым словам сам собирает
  // смарт-корзины (Media Pool → Smart Bins → Keywords). Слово — имя дорожки (её папка), а если клипы дорожки
  // из разных подпапок — ещё и имя подпапки.
  const keywordsOf = new Map<string, string>();
  for (const cam of cameras) {
    const placed = cam.clips.filter((c) => result.placements.some((p) => p.clipId === c.id && p.cameraId === cam.id));
    const folder = (c: ClipMeta) => c.path.replace(/\\/g, '/').replace(/\/[^/]*$/, '');
    const single = placed.every((c) => folder(c) === folder(placed[0]));
    for (const c of placed) keywordsOf.set(c.id, single ? cam.name : `${cam.name}, ${folder(c).split('/').pop()}`);
  }
  const keyword = (c: ClipMeta, start: string, duration: string) => {
    const words = keywordsOf.get(c.id);
    return words ? `<keyword start="${start}" duration="${duration}" value="${esc(words)}"/>` : '';
  };

  const entries: { lane: number; offset: number; dur: number; c: ClipMeta; start: string; track: string }[] = [];
  const lastOf = new Map<number, (typeof entries)[number]>();
  let endFrame = 0;
  // Порядок дорожек (core/trackOrder.ts): при расстановке по материалу ближе к основной — камера с наибольшим
  // количеством материала, выше — те, где его меньше; без неё — первая камера lane 1 (V1), вторая lane 2 (V2).
  // Звук без видео — под основной, сверху вниз по порядку дорожек.
  const byMaterial = opts.materialOrder ?? true;
  const ordered = opts.preordered ? cameras : trackOrder(cameras, byMaterial);
  const videoOrder = byMaterial ? [...ordered].reverse() : ordered;
  for (const cam of videoOrder) {
    const own = result.placements.filter((p) => p.cameraId === cam.id && clipsById.get(p.clipId)?.hasVideo);
    for (const l of [...new Set(own.map((p) => p.lane))].sort((a, b) => a - b)) lane(cam.id, l, true);
  }
  for (const cam of ordered) {
    const list = result.placements.filter((p) => p.cameraId === cam.id).sort((a, b) => a.start - b.start);
    for (const p of list) {
      const c = clipsById.get(p.clipId);
      if (!c) continue;
      const l = lane(cam.id, p.lane, c.hasVideo);
      const exact = (p.start - seqStartEpoch) * seqFps; // позиция в кадрах таймлинии, с долями
      let offset: number;
      let start: string;
      let durFrames: number;
      if (c.hasVideo) {
        // Видео встаёт на ближайший кадр — точнее кадра картинку не поставить.
        offset = Math.round(exact);
        const r = c.rate ?? seq;
        start = frames(assetStartFrames(c, r), r);
        durFrames = Math.max(1, Math.floor(c.durationSec * seqFps + 1e-6));
      } else {
        // Звук: клип встаёт на следующий кадр, а пропущенная доля кадра срезается с начала — сэмпл в сэмпл.
        const sr = c.audioSampleRate ?? 48000;
        const range = recorderFrames(exact, c.durationSec, seqFps, sr);
        offset = range.offset;
        start = audioStart(c, range.trim);
        durFrames = range.frames;
      }
      // Клипы одной дорожки не должны накладываться — из-за округления до кадра или хода часов. Укорачивается
      // хвост предыдущего: место следующего найдено по звуку, сдвигать его нельзя.
      const prev = lastOf.get(l);
      if (prev && offset < prev.offset + prev.dur) prev.dur = Math.max(1, offset - prev.offset);
      const entry = { lane: l, offset, dur: durFrames, c, start, track: laneName(cam, result.placements, p.lane) ?? (p.lane ? `${cam.name} (${p.lane + 1})` : cam.name) };
      lastOf.set(l, entry);
      entries.push(entry);
    }
  }
  const cameraAudio = opts.cameraAudio !== false;
  const clipXml = (e: (typeof entries)[number], offset = frames(e.offset, seq), lane = 0) => {
    const dur = frames(e.dur, seq);
    const position = lane ? ` lane="${lane}"` : '';
    return `<asset-clip ref="${assetOf(e.c)}"${position} offset="${offset}" start="${e.start}" duration="${dur}" name="${esc(e.c.name)}"${e.c.hasVideo ? ` format="${formatOf(e.c)}"` : ''} tcFormat="NDF">${keyword(e.c, e.start, dur)}</asset-clip>`;
  };
  for (const e of entries) endFrame = Math.max(endFrame, e.offset + e.dur);

  // Клипы события — как в браузере Final Cut: целиком, со своими ключевыми словами. Отсюда DaVinci их и берёт.
  const browser = [...keywordsOf.keys()].map((id) => {
    const c = clipsById.get(id)!;
    const sr = c.audioSampleRate ?? 48000;
    const r = c.rate ?? seq;
    const [start, duration] = c.hasVideo
      ? [frames(assetStartFrames(c, r), r), frames(c.frames ?? Math.round(c.durationSec * rateValue(r)), r)]
      : [audioStart(c), samples(Math.round(c.durationSec * sr), sr)];
    return `<asset-clip ref="${assetOf(c)}" start="${start}" duration="${duration}" name="${esc(c.name)}"${c.hasVideo ? ` format="${formatOf(c)}"` : ''} tcFormat="NDF">${keyword(c, start, duration)}</asset-clip>`;
  });

  const total = frames(Math.max(1, endFrame), seq);

  // Мультикам: каждая дорожка — ракурс, клипы в нём подряд на своих местах, пустоты — промежутками. На таймлинии —
  // один мультикам-клип: картинка с первой камеры, звук — с первого рекордера (если его нет — с той же камеры).
  let multicamXml = '';
  let spineXml: string;
  let browserMc = '';
  if (opts.multicam && entries.length) {
    // Ракурсы: камеры сверху вниз, потом звук без видео.
    const lanes = [...new Set(entries.map((e) => e.lane))].sort((a, b) => ((a > 0) === (b > 0) ? Math.abs(a) - Math.abs(b) : b - a));
    const angleId = (l: number) => `angle-${l > 0 ? 'v' : 'a'}${Math.abs(l)}`;
    const angles = lanes.map((l) => {
      const list = entries.filter((e) => e.lane === l).sort((a, b) => a.offset - b.offset);
      const parts: string[] = [];
      let pos = 0;
      for (const e of list) {
        if (e.offset > pos) parts.push(`<gap name="Gap" offset="${frames(pos, seq)}" start="0s" duration="${frames(e.offset - pos, seq)}"/>`);
        parts.push(clipXml(e));
        pos = e.offset + e.dur;
      }
      return `<mc-angle name="${esc(list[0].track)}" angleID="${angleId(l)}">\n${parts.join('\n')}\n</mc-angle>`;
    });
    const video = lanes.find((l) => l > 0);
    const audioLane = lanes.find((l) => l < 0) ?? video!;
    const sources = video === undefined
      ? `<mc-source angleID="${angleId(audioLane)}" srcEnable="audio"/>`
      : video === audioLane
        ? `<mc-source angleID="${angleId(video)}" srcEnable="all"/>`
        : `<mc-source angleID="${angleId(video)}" srcEnable="video"/><mc-source angleID="${angleId(audioLane)}" srcEnable="audio"/>`;
    const mcName = esc(`${opts.name} — мультикам`);
    multicamXml = `\n<media id="mc1" name="${mcName}">\n<multicam format="r0" tcStart="0s" tcFormat="NDF">\n${angles.join('\n')}\n</multicam>\n</media>`;
    spineXml = `<mc-clip ref="mc1" offset="0s" start="0s" duration="${total}" name="${mcName}">${sources}</mc-clip>`;
    browserMc = `\n<mc-clip ref="mc1" start="0s" duration="${total}" name="${mcName}">${sources}</mc-clip>`;
  } else {
    type Entry = (typeof entries)[number];
    type Connected = { entry: Entry; lane: number; media: 'video' | 'audio' };
    // При разных FPS тайм-код камеры может попадать между кадрами таймлинии.
    // Resolve принимает эту дробь за обрезку. Отсчитываем вложения от нуля,
    // оставляя исходный тайм-код у файла и у точек входа video/audio.
    const localStart = (e: Entry) => {
      const r = e.c.rate;
      return r && !sameRate(r, seq) ? '0s' : e.start;
    };
    const body = (e: Entry, media: Connected['media'], offset: string, lane = 0, children = '') => {
      if (!e.c.hasVideo) return clipXml(e, offset, lane);
      const start = localStart(e);
      const duration = frames(e.dur, seq);
      const position = lane ? ` lane="${lane}"` : '';
      // Длительность clip измерена в кадрах таймлинии. FPS камеры остаётся у asset.
      // Иначе Resolve обрезает видео при 23,976 → 25, оставляя звук полной длины.
      const format = media === 'video' ? ' format="r0"' : '';
      const source = `<${media} ref="${assetOf(e.c)}" offset="${start}" start="${e.start}" duration="${duration}"/>`;
      return `<clip name="${esc(e.c.name)}"${position} offset="${offset}" start="${start}" duration="${duration}"${format} tcFormat="NDF">${source}${children}${keyword(e.c, start, duration)}</clip>`;
    };
    // Задаём V1 на основной линии, звук — по номерам камер, затем рекордеры.
    // При импорте Resolve может уплотнять дорожки и менять их нумерацию.
    const connected: Connected[] = [];
    for (const e of entries) {
      if (e.lane > 1) connected.push({ entry: e, lane: e.lane - 1, media: 'video' });
      if (e.lane > 0 && e.c.audioChannels > 0 && cameraAudio) connected.push({ entry: e, lane: -e.lane, media: 'audio' });
      if (e.lane < 0) connected.push({ entry: e, lane: e.lane - (cameraAudio ? nextUp - 1 : 0), media: 'audio' });
    }
    connected.sort((a, b) => a.entry.offset - b.entry.offset || b.lane - a.lane);
    let cursor = 0;
    const childrenOf = (start: string, offset: number, end: number) => {
      const children: string[] = [];
      while (cursor < connected.length && connected[cursor].entry.offset < end) {
        const { entry, lane, media } = connected[cursor++];
        children.push(body(entry, media, addFrames(start, entry.offset - offset, seq), lane));
      }
      return children.join('\n');
    };
    const gap = (offset: number, end: number) =>
      `<gap offset="${frames(offset, seq)}" start="0s" duration="${frames(end - offset, seq)}">${childrenOf('0s', offset, end)}</gap>`;
    const primary = entries.filter((e) => e.lane === 1).sort((a, b) => a.offset - b.offset);
    const spine: string[] = [];
    let end = 0;
    for (const e of primary) {
      if (e.offset > end) spine.push(gap(end, e.offset));
      end = e.offset + e.dur;
      spine.push(body(e, 'video', frames(e.offset, seq), 0, childrenOf(localStart(e), e.offset, end)));
    }
    if (end < endFrame || !spine.length) spine.push(gap(end, Math.max(1, endFrame)));
    spineXml = spine.join('\n');
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
<resources>
${formatXml.join('\n')}
${assetXml.join('\n')}${multicamXml}
</resources>
<library>
<event name="TimesynCam">
<project name="${esc(opts.name)}">
<!-- Таймлиния начинается с 00:00:00:00 — с первого клипа съёмки -->
<sequence format="r0" tcStart="0s" tcFormat="NDF" duration="${total}" audioLayout="stereo" audioRate="48k">
<spine>
${spineXml}
</spine>
</sequence>
</project>
${browser.join('\n')}${browserMc}
</event>
</library>
</fcpxml>
`;
}
