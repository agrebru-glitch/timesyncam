// Экспорт таймлинии в Final Cut Pro 7 XML (xmeml) — его открывают Premiere Pro и DaVinci Resolve.
// Оригинальные файлы не меняются: в XML только ссылки на них и позиции на таймлинии.
import { trackOrder } from './trackOrder.ts';
import type { Camera, ClipMeta, Placement, Rate, SyncResult } from './types.ts';
import { bwfOrigin, isNtscRate, ndfTimecode, nominalRate, parseTc, rateValue, tcToFrameCount, secondsToTcText } from './timecode.ts';

export interface ExportOptions {
  name: string;
  rate: Rate;
  width: number;
  height: number;
  // Звук камер на таймлинии. false — остаётся только звук рекордеров и других записей без видео: так монтажёр
  // сразу работает с чистым звуком. Файлы не меняются, звук камер можно включить в монтажке.
  cameraAudio?: boolean;
  multicam?: boolean; // FCPXML: вместо дорожек — один мультикам-клип, камеры и звук — ракурсами
  // XML для DaVinci: звук — парами к видео (A1 — звук камеры на V1, дальше вверх по видео), рекордеры — ниже всех.
  // По умолчанию (Premiere) — сверху вниз от меньшего количества материала к большему, как на таймлинии программы.
  audioOrder?: 'video';
  // Mixed frame rate format в проекте Resolve. Для Premiere не используется.
  mixedFrameRateFormat?: 'resolve' | 'fcp7';
  // Дорожки по количеству материала (как на таймлинии программы); false — в порядке добавления.
  materialOrder?: boolean;
  // Применённые предложения не должны менять округление остальных клипов.
  appliedShifts?: ReadonlyMap<string, number>;
  // После подготовки WAV позиции уже отсчитаны от выбранной сетки кадров.
  origin?: number;
  // Длительность дополненных тишиной WAV не должна менять порядок рекордеров.
  preordered?: boolean;
}

export interface TimelinePreset {
  rate: Rate;
  label: string;
}

export const TIMELINE_PRESETS: TimelinePreset[] = [
  { rate: { num: 24000, den: 1001 }, label: '23,976' },
  { rate: { num: 24, den: 1 }, label: '24' },
  { rate: { num: 25, den: 1 }, label: '25' },
  { rate: { num: 30000, den: 1001 }, label: '29,97' },
  { rate: { num: 30, den: 1 }, label: '30' },
  { rate: { num: 50, den: 1 }, label: '50' },
  { rate: { num: 60000, den: 1001 }, label: '59,94' },
  { rate: { num: 60, den: 1 }, label: '60' },
];

// Частота таймлинии по умолчанию — базовая частота самого частого семейства (25/50 → 25, 29,97/59,94 → 29,97).
export function defaultTimelineRate(cameras: Camera[]): Rate {
  const weight = new Map<string, number>();
  for (const cam of cameras) {
    for (const c of cam.clips) {
      if (!c.rate) continue;
      let fps = rateValue(c.rate);
      while (fps > 31) fps /= 2;
      const key = isNtscRate(fps) ? `${Math.round(fps)}n` : String(Math.round(fps));
      weight.set(key, (weight.get(key) ?? 0) + c.durationSec);
    }
  }
  const best = [...weight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '25';
  const ntsc = best.endsWith('n');
  const n = Number(best.replace('n', ''));
  return ntsc ? { num: n * 1000, den: 1001 } : { num: n, den: 1 };
}

export function defaultResolution(cameras: Camera[]): { width: number; height: number } {
  const count = new Map<string, number>();
  for (const cam of cameras) for (const c of cam.clips) {
    if (c.width && c.height) count.set(`${c.width}x${c.height}`, (count.get(`${c.width}x${c.height}`) ?? 0) + 1);
  }
  const best = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '1920x1080';
  const [width, height] = best.split('x').map(Number);
  return { width, height };
}

// Согласованное округление до кадра. Клип встаёт на кадр таймлинии, и если округлять каждый сам по себе от первого
// клипа, камеры с разной долей кадра расходятся между собой почти на кадр (до 40 мс при 25 к/с). Важно не место
// каждого клипа, а взаимное: начало таймлинии сдвигается на долю кадра так, чтобы ошибки округления у всех клипов
// были как можно ближе друг к другу (наименьший разброс, вес — длина клипа). У камеры с непрерывным тайм-кодом доля
// кадра у всех клипов одна. exact — клип ставится точно (звук в FCPXML: доля кадра срезается с его начала): его
// ошибка — ноль, и видео камер сетка подтягивает к нему. Первый клип съёмки — на нулевом кадре.
export function timelineOrigin(items: { start: number; weight: number; exact: boolean; shift?: number }[], fps: number): number {
  if (!items.length) return 0;
  // Фазу выбираем по исходным позициям. Нулевой кадр ниже определяем
  // по фактическим, чтобы не обрезать клип при сдвиге к началу.
  const grid = items.map(i => ({ ...i, start: i.start - (i.shift ?? 0) }));
  const first = Math.min(...grid.map(i => i.start));
  let best = 0;
  let bestCost = Infinity;
  for (let k = 0; k < 64; k++) {
    const d = k / 64;
    let sw = 0;
    let s1 = 0;
    let s2 = 0;
    for (const it of grid) {
      const x = (it.start - first) * fps + d;
      const e = it.exact ? 0 : x - Math.round(x);
      const w = Math.max(1e-3, it.weight);
      sw += w;
      s1 += w * e;
      s2 += w * e * e;
    }
    const cost = s2 / sw - (s1 / sw) ** 2;
    if (cost < bestCost - 1e-12) {
      bestCost = cost;
      best = d;
    }
  }
  const origin = first - best / fps;
  const firstFrame = Math.min(...items.map((it) => {
    const x = (it.start - origin) * fps;
    return it.exact ? Math.ceil(x - 1e-9) : Math.round(x);
  }));
  return origin + firstFrame / fps;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function pathToUrl(p: string): string {
  const norm = p.replace(/\\/g, '/');
  const withRoot = /^[A-Za-z]:\//.test(norm) ? `/${norm}` : norm;
  return `file://localhost${encodeURI(withRoot).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;
}

function rateXml(r: Rate): string {
  const ntsc = isNtscRate(rateValue(r));
  return `<rate><timebase>${nominalRate(rateValue(r))}</timebase><ntsc>${ntsc ? 'TRUE' : 'FALSE'}</ntsc></rate>`;
}

function clipRate(c: ClipMeta, fallback: Rate): Rate {
  return c.rate ?? fallback;
}

function fileTimecode(c: ClipMeta, r: Rate, forResolve: boolean): { text: string; frame: number; drop: boolean } {
  const fps = rateValue(r);
  const nominal = nominalRate(fps);
  if (c.tc && c.tc.source !== 'bwf') {
    const parts = parseTc(c.tc.text);
    if (parts && parts.f < nominal) return { text: c.tc.text, frame: tcToFrameCount(parts, nominal), drop: parts.drop };
  }
  if (c.tc?.source === 'bwf') {
    // В NDF номинальная частота нужна только для записи номера кадра как ЧЧ:ММ:СС:КК.
    if (forResolve) {
      const { frame } = bwfOrigin(c.tc.seconds, c.audioSampleRate ?? 48000, r);
      return { text: ndfTimecode(frame, nominal), frame, drop: false };
    }
    const text = secondsToTcText(c.tc.seconds, fps);
    const parts = parseTc(text)!;
    return { text, frame: tcToFrameCount(parts, nominal), drop: false };
  }
  return { text: '00:00:00:00', frame: 0, drop: false };
}

// В режиме Resolve импортёр xmeml применяет признак NTSC таймлинии к
// тайм-коду файла с базой 24/30/60. Частоты файла и воспроизведения оставляем.
function resolveTimecode(c: ClipMeta, seq: Rate) {
  if (!c.hasVideo || !c.rate || !c.tc || c.tc.source === 'bwf') return null;
  const fps = nominalRate(rateValue(c.rate));
  const target = nominalRate(rateValue(seq));
  if (![24, 30, 60].includes(fps)) return null;
  const toNtsc = c.rate.num === fps * c.rate.den && [24, 30, 60].includes(target)
    && seq.num * 1001 === seq.den * target * 1000;
  const fromNtsc = c.rate.num * 1001 === c.rate.den * fps * 1000 && [24, 25, 30, 50, 60].includes(target)
    && seq.num === target * seq.den;
  if (!toNtsc && !fromNtsc) return null;
  const parts = parseTc(c.tc.text);
  if (!parts || parts.f >= fps || ((parts.drop || c.tc.drop) && (!fromNtsc || fps === 24))) return null;
  const count = tcToFrameCount(parts, fps);
  if (!count) return null;

  // Метка раньше первого кадра может сделать клип недоступным при рендере.
  // Переводим абсолютное время в первую допустимую метку без дробных кадров.
  const numerator = count * (toNtsc ? 1000 : 1001);
  const denominator = toNtsc ? 1001 : 1000;
  const frame = Math.ceil(numerator / denominator);
  const remainder = frame * denominator - numerator;
  // Проверено по рендерам Resolve 21.2. На целой сетке аудиоканал может
  // начать следующий кадр раньше видео. Учитываем всю дробную часть.
  // mixedratesoffset измеряется в исходных кадрах и общий для всех каналов.
  const fraction = remainder * target / (denominator * fps);
  const trim = toNtsc ? Math.round(fraction) : Math.ceil(fraction);
  const offset = -Math.ceil(trim * fps / target);
  const rate = toNtsc ? { num: fps * 1000, den: 1001 } : { num: fps, den: 1 };
  return { frame, text: ndfTimecode(frame, fps), drop: false, rate, offset };
}

export function needsResolveTimecode(c: ClipMeta, seq: Rate): boolean {
  return resolveTimecode(c, seq) !== null;
}

interface TrackItem {
  placement: Placement;
  clip: ClipMeta;
  id: string;
  frames?: number; // длина на таймлинии, если хвост укорочен под следующий клип
}

export function buildFcp7Xml(cameras: Camera[], result: SyncResult, opts: ExportOptions): string {
  const seqFps = rateValue(opts.rate);
  const clipsById = new Map<string, ClipMeta>();
  for (const cam of cameras) for (const c of cam.clips) clipsById.set(c.id, c);

  // Таймлиния начинается с 00:00:00:00 — с первого клипа съёмки, остальные стоят от него на своих местах.
  // С тайм-кодом времени суток клипы оказывались за много часов от начала, и DaVinci зависал на импорте.
  const seqStartEpoch = opts.origin ?? timelineOrigin(result.placements.map((p) => ({ start: p.start, shift: opts.appliedShifts?.get(p.clipId), weight: p.end - p.start, exact: false })), seqFps);
  const toFrame = (epoch: number) => Math.round((epoch - seqStartEpoch) * seqFps);

  const videoTracks: { cameraName: string; items: TrackItem[] }[] = [];
  // stereo — камера пишет два канала: Premiere склеит пару дорожек в одну стереодорожку.
  const audioTracks: { cameraName: string; channel: number; stereo: boolean; items: TrackItem[]; rank: number[] }[] = [];
  const fileIds = new Map<string, string>();
  let clipCounter = 0;
  let fileCounter = 0;

  // Порядок дорожек (core/trackOrder.ts): при расстановке по материалу V1 — камера с наибольшим количеством материала,
  // выше — те, где его меньше; без неё — от центра слоями: первая камера V1, вторая V2. Звук всегда совпадает с видео
  // (A1 — звук V1, дальше вверх по видео), а источники только со звуком (рекордеры) — ниже всех.
  const byMaterial = opts.materialOrder ?? true;
  const ordered = opts.preordered ? cameras : trackOrder(cameras, byMaterial);
  const withVideo = ordered.filter((cam) => result.placements.some((p) => p.cameraId === cam.id && clipsById.get(p.clipId)!.hasVideo));
  const audioOnly = ordered.filter((cam) => !withVideo.includes(cam));
  const videoOrder = byMaterial ? [...withVideo].reverse() : withVideo;
  for (const cam of [...videoOrder, ...audioOnly]) {
    const camPlacements = result.placements.filter((p) => p.cameraId === cam.id).sort((a, b) => a.start - b.start);
    if (camPlacements.length === 0) continue;
    const lanes = Math.max(...camPlacements.map((p) => p.lane)) + 1;
    const maxCh = Math.min(8, Math.max(0, ...camPlacements.map((p) => clipsById.get(p.clipId)!.audioChannels)));
    for (let lane = 0; lane < lanes; lane++) {
      const inLane = camPlacements.filter((p) => p.lane === lane);
      const vItems: TrackItem[] = [];
      for (const p of inLane) {
        const clip = clipsById.get(p.clipId)!;
        if (!clip.hasVideo) continue;
        vItems.push({ placement: p, clip, id: `clipitem-${++clipCounter}` });
      }
      if (vItems.length) videoTracks.push({ cameraName: lane === 0 ? cam.name : `${cam.name} (${lane + 1})`, items: vItems });
      for (let ch = 1; ch <= maxCh; ch++) {
        const aItems: TrackItem[] = [];
        for (const p of inLane) {
          const clip = clipsById.get(p.clipId)!;
          if (clip.audioChannels < ch || (clip.hasVideo && opts.cameraAudio === false)) continue;
          aItems.push({ placement: p, clip, id: `clipitem-${++clipCounter}` });
        }
        if (aItems.length) audioTracks.push({ cameraName: cam.name, channel: ch, stereo: maxCh === 2, items: aItems, rank: [] });
      }
    }
  }

  // Связи видео и звука одного клипа, чтобы в монтажке они двигались вместе.
  const linkKey = (clipId: string, lane: number) => `${clipId}\0${lane}`;
  const linksByClip = new Map<string, { id: string; mediatype: 'video' | 'audio'; track: number; index: number }[]>();
  videoTracks.forEach((t, ti) => t.items.forEach((it, ii) => {
    const k = linkKey(it.clip.id, it.placement.lane);
    const arr = linksByClip.get(k) ?? [];
    arr.push({ id: it.id, mediatype: 'video', track: ti + 1, index: ii + 1 });
    linksByClip.set(k, arr);
  }));
  audioTracks.forEach((t, ti) => t.items.forEach((it, ii) => {
    const k = linkKey(it.clip.id, it.placement.lane);
    const arr = linksByClip.get(k) ?? [];
    arr.push({ id: it.id, mediatype: 'audio', track: ti + 1, index: ii + 1 });
    linksByClip.set(k, arr);
  }));

  const mixedOffsets = new Map<string, number>();
  const fileXml = (clip: ClipMeta): string => {
    const existing = fileIds.get(clip.id);
    if (existing) return `<file id="${existing}"/>`;
    const id = `file-${++fileCounter}`;
    fileIds.set(clip.id, id);
    const r = clipRate(clip, opts.rate);
    const mixed = opts.audioOrder === 'video' && opts.mixedFrameRateFormat !== 'fcp7'
      ? resolveTimecode(clip, opts.rate) : null;
    if (mixed?.offset) mixedOffsets.set(clip.id, mixed.offset);
    const tc = mixed ?? fileTimecode(clip, r, opts.audioOrder === 'video');
    const durFrames = clip.frames ?? Math.round(clip.durationSec * rateValue(r));
    const video = clip.hasVideo
      ? `<video><samplecharacteristics>${rateXml(r)}<width>${clip.width ?? opts.width}</width><height>${clip.height ?? opts.height}</height><pixelaspectratio>square</pixelaspectratio></samplecharacteristics></video>`
      : '';
    const audio = clip.audioChannels > 0
      ? `<audio><samplecharacteristics><depth>16</depth><samplerate>${clip.audioSampleRate ?? 48000}</samplerate></samplecharacteristics><channelcount>${clip.audioChannels}</channelcount>${clip.audioChannels === 2 ? '<layout>stereo</layout>' : ''}</audio>`
      : '';
    return `<file id="${id}"><name>${esc(clip.name)}</name><pathurl>${esc(pathToUrl(clip.path))}</pathurl>${rateXml(r)}<duration>${durFrames}</duration>`
      + `<timecode>${rateXml(mixed?.rate ?? r)}<string>${tc.text}</string><frame>${tc.frame}</frame><displayformat>${tc.drop ? 'DF' : 'NDF'}</displayformat></timecode>`
      + `<media>${video}${audio}</media></file>`;
  };

  // Корзины проекта — как папки на диске, по образцу PluralEyes: у каждой дорожки своя корзина с её клипами,
  // клипы из разных подпапок — во вложенных корзинах. Клип описан один раз, мастер-клипом в своей корзине,
  // секвенция ссылается на него — так в монтажке всё лежит на своих местах.
  const masterIds = new Map<string, string>();
  const masterXml = (clip: ClipMeta): string => {
    const id = `masterclip-${masterIds.size + 1}`;
    masterIds.set(clip.id, id);
    const r = clip.hasVideo ? clipRate(clip, opts.rate) : opts.rate;
    const dur = Math.max(1, Math.round(clip.durationSec * rateValue(r)));
    const item = (suffix: string, extra: string) => `<clipitem id="${id}-${suffix}"><masterclipid>${id}</masterclipid><name>${esc(clip.name)}</name><duration>${dur}</duration>${rateXml(r)}<in>0</in><out>${dur}</out>${fileXml(clip)}${extra}</clipitem>`;
    const video = clip.hasVideo ? `<video><track>${item('v', '')}</track></video>` : '';
    const channels = Math.min(8, clip.audioChannels);
    const audio = channels > 0
      ? `<audio>${Array.from({ length: channels }, (_, i) => `<track>${item(`a${i + 1}`, `<sourcetrack><mediatype>audio</mediatype><trackindex>${i + 1}</trackindex></sourcetrack>`)}</track>`).join('')}</audio>`
      : '';
    return `<clip id="${id}" explodedTracks="TRUE"><name>${esc(clip.name)}</name><duration>${dur}</duration>${rateXml(r)}<masterclipid>${id}</masterclipid><ismasterclip>TRUE</ismasterclip><media>${video}${audio}</media></clip>`;
  };
  // Корзины идут раньше секвенции: файлы описаны в мастер-клипах, секвенция ссылается на них по id.
  const folderOf = (path: string) => path.replace(/\\/g, '/').replace(/\/[^/]*$/, '');
  const binsXml = cameras.map((cam) => {
    const placed = cam.clips.filter((c) => result.placements.some((p) => p.clipId === c.id && p.cameraId === cam.id));
    if (!placed.length) return '';
    // Все клипы дорожки из одной папки — лежат прямо в её корзине; из разных — во вложенных, по имени своей папки.
    const folders = placed.map((c) => folderOf(c.path));
    const single = folders.every((f) => f === folders[0]);
    const kids = new Map<string, ClipMeta[]>();
    if (!single) placed.forEach((c, i) => {
      const name = folders[i].split('/').pop() || folders[i];
      kids.set(name, [...(kids.get(name) ?? []), c]);
    });
    const inner = single ? placed.map(masterXml).join('') : [...kids].map(([name, list]) => `<bin><name>${esc(name)}</name><children>${list.map(masterXml).join('')}</children></bin>`).join('');
    return `<bin><name>${esc(cam.name)}</name><children>${inner}</children></bin>`;
  }).join('\n');

  const clipItemXml = (it: TrackItem, mediatype: 'video' | 'audio', channel = 1, stereo = false): string => {
    const start = toFrame(it.placement.start);
    const dur = it.frames ?? Math.max(1, Math.round(it.clip.durationSec * seqFps));
    const links = (linksByClip.get(linkKey(it.clip.id, it.placement.lane)) ?? [])
      .map((l) => `<link><linkclipref>${l.id}</linkclipref><mediatype>${l.mediatype}</mediatype><trackindex>${l.track}</trackindex><clipindex>${l.index}</clipindex><groupindex>1</groupindex></link>`)
      .join('');
    const source = mediatype === 'audio' ? `<sourcetrack><mediatype>audio</mediatype><trackindex>${channel}</trackindex></sourcetrack>` : '';
    const channelType = stereo && it.clip.audioChannels === 2 ? ' premiereChannelType="stereo"' : '';
    const master = masterIds.get(it.clip.id);
    const file = fileXml(it.clip);
    const offset = mixedOffsets.get(it.clip.id);
    const mixed = offset ? `<mixedratesoffset>${offset}</mixedratesoffset>` : '';
    return `<clipitem id="${it.id}"${channelType}>${master ? `<masterclipid>${master}</masterclipid>` : ''}<name>${esc(it.clip.name)}</name><enabled>TRUE</enabled><duration>${dur}</duration>${rateXml(opts.rate)}`
      + `<start>${start}</start><end>${start + dur}</end><in>0</in><out>${dur}</out>${file}${source}${links}${mixed}</clipitem>`;
  };

  // Клипы дорожки не должны накладываться: из-за округления до кадра или хода часов (файлы с часами, спешащими
  // на 17 ppm, по звуку наползают друг на друга на 30 мс за полчаса). Укорачивается хвост предыдущего клипа —
  // место следующего найдено по звуку, сдвигать его нельзя.
  const fixRounding = (items: TrackItem[]) => {
    let prev: TrackItem | null = null;
    for (const it of items) {
      const startF = toFrame(it.placement.start);
      if (prev) {
        const prevStart = toFrame(prev.placement.start);
        const prevDur = Math.max(1, Math.round(prev.clip.durationSec * seqFps));
        if (startF < prevStart + prevDur) prev.frames = Math.max(1, startF - prevStart);
      }
      prev = it;
    }
  };
  videoTracks.forEach((t) => fixRounding(t.items));
  audioTracks.forEach((t) => fixRounding(t.items));

  const endFrame = Math.max(0, ...result.placements.map((p) => toFrame(p.end)));

  const vXml = videoTracks.map((t) => `<track><enabled>TRUE</enabled><locked>FALSE</locked>${t.items.map((it) => clipItemXml(it, 'video')).join('')}</track>`).join('\n');
  // Стерео камеры — пара дорожек с пометками Premiere: он показывает её одной стереодорожкой, а не двумя моно.
  const trackAttrs = (t: (typeof audioTracks)[number]) => (t.stereo ? ` premiereTrackType="Stereo" currentExplodedTrackIndex="${t.channel - 1}" totalExplodedTrackCount="2"` : '');
  const aXml = audioTracks.map((t) => `<track${trackAttrs(t)}><enabled>TRUE</enabled><locked>FALSE</locked><outputchannelindex>${((t.channel - 1) % 2) + 1}</outputchannelindex>${t.items.map((it) => clipItemXml(it, 'audio', t.channel, t.stereo)).join('')}</track>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="4">
<project>
<name>${esc(opts.name)}</name>
<children>
${binsXml}
<sequence id="sequence-1">
<name>${esc(opts.name)}</name>
<duration>${endFrame}</duration>
${rateXml(opts.rate)}
<timecode>${rateXml(opts.rate)}<string>00:00:00:00</string><frame>0</frame><displayformat>NDF</displayformat></timecode>
<media>
<video>
<format><samplecharacteristics>${rateXml(opts.rate)}<width>${opts.width}</width><height>${opts.height}</height><pixelaspectratio>square</pixelaspectratio></samplecharacteristics></format>
${vXml}
</video>
<audio>
<numOutputChannels>2</numOutputChannels>
${aXml}
</audio>
</media>
</sequence>
</children>
</project>
</xmeml>
`;
}
