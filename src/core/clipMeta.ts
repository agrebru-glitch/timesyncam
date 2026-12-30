// Сводит данные ffprobe, сайдкаров и имени файла в одно описание клипа.
// Камеры пишут время по-разному, поэтому источники проверяются по порядку надёжности.
import type { ClipMeta, ClipTimecode, ClipClock, Rate } from './types.ts';
import { parseRate, rateValue, parseTc, tcToSeconds, isNtscRate, secondsToTcText } from './timecode.ts';
import type { SonyXmlMeta } from './sonyXml.ts';
import { friendlyModel, friendlyGamma } from './sonyXml.ts';

export interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  pix_fmt?: string;
  bits_per_raw_sample?: string;
  bits_per_sample?: number;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  nb_frames?: string;
  start_time?: string;
  duration?: string;
  channels?: number;
  sample_rate?: string;
  tags?: Record<string, string>;
}

export interface FfprobeResult {
  streams?: FfprobeStream[];
  format?: { format_name?: string; start_time?: string; duration?: string; tags?: Record<string, string> };
}

export interface ClipInput {
  id: string;
  path: string;
  name: string;
  sizeBytes: number;
  mtimeMs: number;
  probe: FfprobeResult | null;
  sony: SonyXmlMeta | null;
  proxyPath: string | null;
}

export type Vendor =
  | 'sony' | 'canon' | 'panasonic' | 'fujifilm' | 'nikon' | 'blackmagic'
  | 'gopro' | 'dji' | 'insta360' | 'apple' | 'android' | 'recorder';

const VENDOR_NAMES: Record<Vendor, string> = {
  sony: 'Sony', canon: 'Canon', panasonic: 'Panasonic', fujifilm: 'Fujifilm', nikon: 'Nikon',
  blackmagic: 'Blackmagic', gopro: 'GoPro', dji: 'DJI', insta360: 'Insta360', apple: 'iPhone',
  android: 'Android', recorder: 'Рекордер',
};

function tagsLower(tags: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags ?? {})) out[k.toLowerCase()] = v;
  return out;
}

// Файл записан модулем записи MP4 самого Android (камера телефона, MediaRecorder, MediaMuxer): он всегда
// оставляет метку com.android.version, а производителя и модель — по выбору прошивки.
function androidWriter(fmt: Record<string, string>): boolean {
  return Object.keys(fmt).some((k) => k.startsWith('com.android.'));
}

// XAVC S и XAVC HS — форматы Sony: XML NonRealTimeMeta лежит не только рядом с клипом, но и внутри MP4.
export function isXavc(probe: FfprobeResult | null): boolean {
  const t = probe?.format?.tags ?? {};
  return /XAVC/.test(`${t.major_brand ?? ''} ${t.compatible_brands ?? ''}`);
}

export function detectVendor(name: string, probe: FfprobeResult | null, sony: SonyXmlMeta | null): Vendor | null {
  if (sony) return 'sony';
  const fmt = tagsLower(probe?.format?.tags);
  // Раньше марок: телефон Sony Xperia — это Android, а не камера Sony.
  if (androidWriter(fmt)) return 'android';
  const streamTags = (probe?.streams ?? []).map((s) => Object.values(s.tags ?? {}).join(' ')).join(' ');
  const hay = `${Object.values(fmt).join(' ')} ${streamTags}`.toLowerCase();
  const n = name.toUpperCase();

  if (/gopro/.test(hay) || /^(G[HXSL]\d{6}|GOPR\d{4}|GP\d{6})\./.test(n)) return 'gopro';
  if (/\bdji\b|dji\./.test(hay) || n.startsWith('DJI_')) return 'dji';
  if (/insta360/.test(hay) || /\.INSV$/.test(n)) return 'insta360';
  if (fmt['com.apple.quicktime.make']?.toLowerCase().includes('apple') || /^IMG_\d{4}\.(MOV|MP4)$/.test(n)) return 'apple';
  if (/blackmagic/.test(hay)) return 'blackmagic';
  if (/canon/.test(hay) || fmt.major_brand === 'CAEP') return 'canon';
  // XAVC — формат Sony: камера узнаётся и без XML, если его потеряли при копировании.
  if (isXavc(probe)) return 'sony';
  if (/panasonic|lumix/.test(hay)) return 'panasonic';
  if (/fujifilm/.test(hay)) return 'fujifilm';
  if (/nikon/.test(hay)) return 'nikon';
  if (/sony/.test(hay)) return 'sony';
  if (/^(PXL|VID)_\d{8}/.test(n) || /android/.test(hay)) return 'android';
  if (/zoom|tascam|sound devices|zaxcom|rode|deity/.test(hay)) return 'recorder';
  return null;
}

// Дата с поясом: 2026-06-12T16:03:01+0300 (Apple) или +03:00
function parseDateWithTz(text: string): { epochSec: number; tzOffsetMin: number | null } | null {
  const norm = text.trim().replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(norm);
  if (Number.isNaN(ms)) return null;
  const tz = /([+-])(\d{2}):(\d{2})$/.exec(norm);
  return {
    epochSec: ms / 1000,
    tzOffsetMin: tz ? (tz[1] === '-' ? -1 : 1) * (Number(tz[2]) * 60 + Number(tz[3])) : /z$/i.test(norm) ? 0 : null,
  };
}

function localEpoch(y: number, mo: number, d: number, h: number, mi: number, s: number, ms = 0): number {
  return new Date(y, mo - 1, d, h, mi, s, ms).getTime() / 1000;
}

// Время из имени файла: DJI_20260612183015_0001_D.MP4, PXL_20260612_183015123.mp4, 20260612_183015.mp4.
// Местное время, кроме Pixel: он называет файлы по UTC.
export function timeFromFilename(name: string): number | null {
  const m = /(20\d{2})[-.]?(\d{2})[-.]?(\d{2})[ _T-]?(\d{2})[-.]?(\d{2})[-.]?(\d{2})(\d{3})?/.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const ms = m[7] ? Number(m[7]) : 0;
  if (/^PXL_/i.test(name)) return Date.UTC(y, mo - 1, d, h, mi, s, ms) / 1000;
  return localEpoch(y, mo, d, h, mi, s, ms);
}

// Только время суток в имени файла — так называют записи петлички и часть рекордеров: «18-52-06.wav».
// Разделители обязательны, чтобы не спутать с номером клипа.
export function timeOfDayFromFilename(name: string): number | null {
  const m = /(?:^|[^\d])([01]\d|2[0-3])[-_.](\d{2})[-_.](\d{2})(?=[^\d]|$)/.exec(name.replace(/\.[^.]+$/, ''));
  if (!m) return null;
  const [h, mi, s] = m.slice(1, 4).map(Number);
  return mi > 59 || s > 59 ? null : h * 3600 + mi * 60 + s;
}

// Дата, минута начала и номер записи в имени: 20260612_1918_0353_32Float_ABCD.wav (так называет файлы Rode Wireless).
// Номер обязателен: 20260612_0001.mp4 — это дата и счётчик, а не время.
export function recordingFromName(name: string): { epochSec: number; seq: number; source: string } | null {
  const m = /^(20\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})_(\d{3,})(?:_(.*))?\.[^.]+$/.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1, 6).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  return { epochSec: localEpoch(y, mo, d, h, mi, 0, 0), seq: Number(m[6]), source: m[7] ?? '' };
}

// Время только до минуты (из имени файла) — места по нему не определить, как и по дате файла.
export const roughClock = (clock: { source: string; precisionSec: number } | null | undefined): boolean =>
  !!clock && (clock.source === 'file' || (clock.source === 'filename' && clock.precisionSec >= 60));

// Дата файла — время записи, если начало по ней попадает в минуту из имени (пояс имени неизвестен — по модулю 15 минут,
// и не дальше суток). Иначе это время копирования, а верное время — в имени.
export function nameCorrectsDate(name: string, dateStart: number): number | null {
  const rec = recordingFromName(name);
  if (!rec) return null;
  const off = dateStart - rec.epochSec;
  const r = ((off % 900) + 900) % 900;
  return Math.abs(off) <= 86400 && (r <= 63 || r >= 897) ? null : rec.epochSec;
}

// Следующий файл той же записи: то же устройство, следующий номер, начало — там, где кончился предыдущий (с точностью до минуты в имени).
// Только когда время взято из имени: верная дата файла видит и настоящую паузу в секунду-две между записями.
export function continuesByName(a: { name: string; recordedSec: number; clock?: ClipClock | null }, b: { name: string; clock?: ClipClock | null }): boolean {
  if (a.clock?.source !== 'filename' || b.clock?.source !== 'filename' || a.clock.precisionSec < 60 || b.clock.precisionSec < 60) return false;
  const ra = recordingFromName(a.name);
  const rb = recordingFromName(b.name);
  return !!ra && !!rb && ra.source === rb.source && rb.seq === ra.seq + 1 && Math.abs(rb.epochSec - ra.epochSec - a.recordedSec) <= 61;
}

// Время в имени файла — начало записи. Время создания в файле согласно с ним, если оно тоже начало, и отстоит
// на длину записи, если это конец. Пояс имени неизвестен, поэтому сравнение — по модулю 15 минут. Конец — только
// с запасом: иначе, как и раньше, начало.
function endByName(created: number, nameTime: number | null, recordedSec: number): boolean {
  if (nameTime === null || recordedSec < 5) return false;
  const off = (d: number) => Math.abs(d - 900 * Math.round(d / 900));
  const asStart = off(nameTime - created);
  const asEnd = off(nameTime - (created - recordedSec));
  return asEnd <= 2 && asStart >= asEnd + 3;
}

// Многие камеры (GoPro, часть DJI) пишут местное время, но помечают его как UTC.
function reinterpretUtcAsLocal(epochSec: number): number {
  const d = new Date(epochSec * 1000);
  return localEpoch(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

function bitDepth(s: FfprobeStream): number | null {
  const raw = Number(s.bits_per_raw_sample ?? NaN);
  if (Number.isFinite(raw) && raw > 0) return raw;
  const pix = s.pix_fmt ?? '';
  const m = /p(\d{2})(le|be)$/.exec(pix);
  if (m) return Number(m[1]);
  return pix ? 8 : null;
}

function chroma(pix: string | undefined): string | null {
  if (!pix) return null;
  if (pix.includes('444')) return '4:4:4';
  if (pix.includes('422')) return '4:2:2';
  if (pix.includes('420') || pix === 'nv12' || pix === 'p010le') return '4:2:0';
  return null;
}

export function codecLabel(video: FfprobeStream | undefined, audio: FfprobeStream | undefined, formatName?: string): string | null {
  if (video) {
    const c = video.codec_name ?? '';
    const names: Record<string, string> = {
      h264: 'H.264', hevc: 'H.265', prores: 'ProRes', dnxhd: 'DNxHD/HR', mjpeg: 'Motion JPEG',
      mpeg2video: 'MPEG-2', av1: 'AV1', vp9: 'VP9', cfhd: 'CineForm', rawvideo: 'Uncompressed',
    };
    const base = names[c] ?? c.toUpperCase();
    if (c === 'prores') return `ProRes ${video.profile ?? ''}`.trim();
    if (c === 'dnxhd') return video.profile ? `DNx ${video.profile}` : base;
    const parts = [base, chroma(video.pix_fmt), bitDepth(video) ? `${bitDepth(video)}-bit` : null].filter(Boolean);
    return parts.join(' ');
  }
  if (audio) {
    const bits = audio.bits_per_raw_sample ?? (audio.bits_per_sample ? String(audio.bits_per_sample) : undefined);
    // Несжатый звук подписываем по контейнеру: WAV (и RF64), AIFF, CAF, W64.
    const pcmBox = /aiff/.test(formatName ?? '') ? 'AIFF' : /caf/.test(formatName ?? '') ? 'CAF' : /w64/.test(formatName ?? '') ? 'W64' : 'WAV';
    if (audio.codec_name?.startsWith('pcm')) return `${pcmBox}${bits && bits !== '0' ? ` ${bits}-bit` : ''}`;
    return audio.codec_name?.toUpperCase() ?? null;
  }
  return null;
}

export function buildClipMeta(input: ClipInput): ClipMeta {
  const streams = input.probe?.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && s.codec_name !== 'mjpeg' && s.codec_name !== 'png')
    ?? streams.find((s) => s.codec_type === 'video' && Number(s.nb_frames ?? 2) > 1);
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const formatTags = tagsLower(input.probe?.format?.tags);
  const sony = input.sony;
  const vendor = detectVendor(input.name, input.probe, sony);

  let rate: Rate | null = video ? parseRate(video.r_frame_rate) ?? parseRate(video.avg_frame_rate) : null;
  if (rate && rateValue(rate) > 240) rate = parseRate(video?.avg_frame_rate);
  if (sony?.formatFps && (!rate || Math.abs(rateValue(rate) - sony.formatFps) > 0.5)) {
    rate = isNtscRate(sony.formatFps) ? { num: Math.round(sony.formatFps) * 1000, den: 1001 } : { num: sony.formatFps, den: 1 };
  }
  let fps = rate ? rateValue(rate) : null;

  let frames: number | null = sony?.frames ?? (video?.nb_frames ? Number(video.nb_frames) : null);
  if (frames !== null && (!Number.isFinite(frames) || frames <= 0)) frames = null;
  let durationSec = frames !== null && fps ? frames / fps : Number(input.probe?.format?.duration ?? video?.duration ?? audio[0]?.duration ?? 0);
  if (!Number.isFinite(durationSec)) durationSec = 0;

  // Переменная частота (телефоны): r_frame_rate бывает кратен настоящей — тогда длина по кадрам выходит
  // вдвое короче. Если она расходится с длиной видео в файле, верим файлу и средней частоте.
  const streamSec = Number(video?.duration);
  if (!sony && frames !== null && fps && streamSec > 0 && Math.abs(frames / fps - streamSec) > Math.max(0.5, streamSec * 0.02)) {
    const avg = parseRate(video?.avg_frame_rate);
    if (avg) {
      rate = avg;
      fps = rateValue(avg);
    }
    durationSec = streamSec;
  }

  // Замедленная (S&Q 100/120 к/с в файл 25p) или ускоренная съёмка: запись длилась не столько, сколько файл.
  // Частоту съёмки пишут Sony (в XML) и Android (com.android.capture.fps — таймлапс и замедленная съёмка).
  const byAndroid = androidWriter(formatTags);
  const shotFps = sony?.captureFps ?? (byAndroid ? Number(formatTags['com.android.capture.fps']) || null : null);
  const captureFps = shotFps && fps && Math.abs(shotFps - fps) > 0.5 ? shotFps : null;
  const recordedSec = captureFps && frames ? frames / captureFps : durationSec;

  // Тайм-код: Sony XML → дорожка тайм-кода в контейнере → BWF у звуковых рекордеров.
  let containerTcText: string | undefined;
  for (const s of streams) {
    const t = tagsLower(s.tags).timecode;
    if (t) {
      containerTcText = t;
      break;
    }
  }
  containerTcText ??= formatTags.timecode;

  let tc: ClipTimecode | null = null;
  if (sony?.tc) {
    const actual = fps && isNtscRate(fps) ? (sony.tc.countRate * 1000) / 1001 : sony.tc.countRate;
    tc = {
      text: containerTcText ?? sony.tc.text,
      // У 50p и 59,94p второй кадр пары — ещё половина кадра тайм-кода.
      seconds: tcToSeconds(sony.tc, sony.tc.countRate, actual) + (sony.tc.half ? 0.5 / actual : 0),
      countRate: sony.tc.countRate,
      drop: sony.tc.drop,
      source: 'sony-xml',
    };
  } else if (containerTcText && fps) {
    const parts = parseTc(containerTcText);
    const countRate = Math.round(fps);
    if (parts && parts.f < countRate) {
      tc = { text: containerTcText, seconds: tcToSeconds(parts, countRate, fps), countRate, drop: parts.drop, source: 'container' };
    }
  } else if (!video && formatTags.time_reference && audio[0]?.sample_rate) {
    const samples = Number(formatTags.time_reference);
    const sr = Number(audio[0].sample_rate);
    if (Number.isFinite(samples) && sr > 0) {
      const seconds = samples / sr;
      tc = { text: secondsToTcText(seconds, 25), seconds, countRate: 25, drop: false, source: 'bwf' };
    }
  }

  // Часы камеры.
  let clock: ClipClock | null = null;
  const fileNameTime = timeFromFilename(input.name);
  const apple = formatTags['com.apple.quicktime.creationdate'];
  const parsedApple = apple ? parseDateWithTz(apple) : null;
  const created = formatTags.creation_time ? parseDateWithTz(formatTags.creation_time) : null;
  const createdValid = created && created.epochSec > Date.UTC(2000, 0, 1) / 1000 ? created : null;

  if (sony?.creation) {
    clock = { epochSec: sony.creation.epochSec, precisionSec: 1, tzOffsetMin: sony.creation.tzOffsetMin, source: 'sony-xml' };
  } else if (parsedApple) {
    clock = { epochSec: parsedApple.epochSec, precisionSec: 1, tzOffsetMin: parsedApple.tzOffsetMin, source: 'container' };
  } else if (vendor === 'dji' && fileNameTime !== null) {
    clock = { epochSec: fileNameTime, precisionSec: 1, tzOffsetMin: null, source: 'filename', note: 'Время взято из имени файла DJI' };
  } else if (createdValid && (vendor === 'gopro' || vendor === 'dji') && createdValid.tzOffsetMin === 0) {
    clock = {
      epochSec: reinterpretUtcAsLocal(createdValid.epochSec),
      precisionSec: 1,
      tzOffsetMin: null,
      source: 'container',
      note: `${VENDOR_NAMES[vendor]} записывает местное время с пометкой UTC — прочитали как местное`,
    };
  } else if (!video && formatTags.date && /^\d{4}-\d{2}-\d{2}$/.test(formatTags.date) && /^\d{2}:\d{2}:\d{2}$/.test(formatTags.creation_time ?? '')) {
    // BWF у рекордеров: дата и время начала записи по их часам, местное время.
    const [y, mo, d] = formatTags.date.split('-').map(Number);
    const [h, mi, s] = formatTags.creation_time.split(':').map(Number);
    clock = { epochSec: localEpoch(y, mo, d, h, mi, s), precisionSec: 1, tzOffsetMin: null, source: 'container' };
  } else if (createdValid && endByName(createdValid.epochSec, fileNameTime, recordedSec)) {
    // Время создания — конец записи: так пишет стоковый модуль записи Android (ставит время при остановке),
    // а realme и другие — начало. Решает имя файла: его камера даёт в начале записи. Начало — на длину записи
    // раньше; запись файла добавляет задержку, отсюда точность 2 с.
    clock = {
      epochSec: createdValid.epochSec - recordedSec,
      precisionSec: 2,
      tzOffsetMin: null,
      source: 'container',
      note: 'Время в файле — конец записи (видно по имени файла): начало посчитано по длине клипа',
    };
  } else if (createdValid) {
    clock = { epochSec: createdValid.epochSec, precisionSec: 1, tzOffsetMin: createdValid.tzOffsetMin === 0 ? null : createdValid.tzOffsetMin, source: 'container' };
  } else if (fileNameTime !== null) {
    clock = { epochSec: fileNameTime, precisionSec: 1, tzOffsetMin: null, source: 'filename', note: 'Время взято из имени файла' };
  } else if (timeOfDayFromFilename(input.name) !== null && input.mtimeMs > 0) {
    // Время начала — из имени файла (точно до секунды), день — из даты файла: она бывает сбита на минуты
    // при копировании, но день почти всегда верный. Запись, начатая до полуночи, — днём раньше.
    const tod = timeOfDayFromFilename(input.name)!;
    const end = new Date(input.mtimeMs);
    let start = localEpoch(end.getFullYear(), end.getMonth() + 1, end.getDate(), 0, 0, 0) + tod;
    if (start > input.mtimeMs / 1000 + 3600) start -= 86400;
    clock = { epochSec: start, precisionSec: 1, tzOffsetMin: null, source: 'filename', note: 'Время начала взято из имени файла, день — из даты файла' };
  } else if (input.mtimeMs > 0 && nameCorrectsDate(input.name, input.mtimeMs / 1000 - recordedSec) !== null) {
    clock = { epochSec: nameCorrectsDate(input.name, input.mtimeMs / 1000 - recordedSec)!, precisionSec: 60, tzOffsetMin: null, source: 'filename', note: 'Дата файла не совпала с именем — время взято из имени файла, с точностью до минуты' };
  } else if (input.mtimeMs > 0) {
    // Дата изменения файла обычно совпадает с концом записи, но меняется при неаккуратном копировании.
    clock = { epochSec: input.mtimeMs / 1000 - recordedSec, precisionSec: 3, tzOffsetMin: null, source: 'file', note: 'Время взято из даты файла — проверьте, что файлы копировались без изменений' };
  }

  const make = sony?.make ?? formatTags['com.apple.quicktime.make'] ?? formatTags['com.android.manufacturer'] ?? formatTags.make ?? (vendor ? VENDOR_NAMES[vendor] : undefined);
  const model = sony?.model ?? formatTags['com.apple.quicktime.model'] ?? formatTags['com.android.model'] ?? formatTags.model;

  // Это кандидат для встроенного плеера. Реальную поддержку проверяем при декодировании.
  const playable = !!video && /^(h264|hevc|vp8|vp9|av1)$/.test(video.codec_name ?? '') &&
    !/\.(m?ts|m2ts|mxf|avi|mpg)$/i.test(input.path);

  // Звук в файле может начинаться позже начала файла: так пишут часть телефонов (realme — на 0,22 с позже видео),
  // и монтажка ставит звук туда же внутри клипа. Сверка отсчитывает звук от начала файла.
  const audioStart = Number(audio[0]?.start_time) - (Number(input.probe?.format?.start_time) || 0);
  const history = (formatTags.coding_history ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  return {
    id: input.id,
    path: input.path,
    name: input.name,
    sizeBytes: input.sizeBytes,
    durationSec,
    recordedSec,
    captureFps,
    rate,
    frames,
    width: video?.width ?? sony?.width ?? null,
    height: video?.height ?? sony?.height ?? null,
    codec: video?.codec_name ?? audio[0]?.codec_name ?? null,
    codecLabel: codecLabel(video, audio[0], input.probe?.format?.format_name),
    hasVideo: !!video,
    audioChannels: audio.reduce((n, s) => n + (s.channels ?? 0), 0),
    audioSampleRate: audio[0]?.sample_rate ? Number(audio[0].sample_rate) : null,
    audioStartSec: audioStart > 0.0005 ? audioStart : 0,
    ...(history.length ? { bwfHistory: history } : {}),
    tc,
    clock,
    camera: {
      make,
      model: friendlyModel(make, model) ?? (vendor ? VENDOR_NAMES[vendor] : undefined),
      lens: sony?.lens,
      gamma: friendlyGamma(sony?.gamma),
      serial: sony?.serial,
    },
    proxyPath: input.proxyPath,
    playable,
  };
}
