import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSync } from '../src/core/sync.ts';
import { buildFcpxml } from '../src/core/fcpxml.ts';
import { buildFcp7Xml, timelineOrigin, TIMELINE_PRESETS } from '../src/core/fcp7.ts';
import type { Camera, SyncResult } from '../src/core/types.ts';
import { camera, clip, T16 } from './fixtures.ts';

// «N/Ds» → секунды.
const sec = (v: string) => {
  const m = /^(-?\d+)(?:\/(\d+))?s$/.exec(v)!;
  return Number(m[1]) / Number(m[2] ?? 1);
};
const attr = (xml: string, tag: string, name: string) => [...xml.matchAll(new RegExp(`<${tag} [^>]*name="${name.replace('.', '\\.')}"[^>]*>`, 'g'))].map((m) => m[0]);
const get = (el: string, a: string) => new RegExp(` ${a}="([^"]+)"`).exec(el)![1];
// Нулевой кадр таймлинии: первый клип съёмки, сдвинутый на долю кадра для согласованного округления.
const originOf = (cams: Camera[], r: SyncResult, fps: number) => {
  const video = new Set(cams.flatMap((c) => c.clips.filter((k) => k.hasVideo).map((k) => k.id)));
  return timelineOrigin(r.placements.map((p) => ({ start: p.start, weight: p.end - p.start, exact: !video.has(p.clipId) })), fps);
};

test('FCPXML для Resolve сохраняет первый кадр и тайм-код камеры при всех сочетаниях FPS', () => {
  for (const { rate } of TIMELINE_PRESETS) {
    const nominal = Math.round(rate.num / rate.den);
    const seconds = (5025 * nominal + 7) * rate.den / rate.num;
    const durationSec = 235 * rate.den / rate.num;
    const shot = clip({ start: T16, rate, frames: 235, durationSec, recordedSec: durationSec,
      tc: { text: '01:23:45:07', seconds, countRate: nominal, drop: false, source: 'container' } });
    const cameras = [camera('Камера', [shot])];
    const result = runSync(cameras);
    for (const { rate: seq } of TIMELINE_PRESETS) {
      const xml = buildFcpxml(cameras, result, { name: 'FPS', rate: seq, width: 1280, height: 720 });
      const local = rate.num / rate.den === seq.num / seq.den ? seconds : 0;
      const parts = [...xml.matchAll(/(<clip [^>]+>)(<(?:video|audio) [^>]+>)/g)];
      assert.equal(parts.length, 2);
      for (const [, body, source] of parts) {
        assert.equal(sec(get(body, 'start')), local);
        assert.equal(sec(get(source, 'offset')), local);
        assert.equal(sec(get(source, 'start')), seconds);
        assert.equal(get(source, 'duration'), get(body, 'duration'));
      }
      assert.equal(get(parts[0][1], 'offset'), '0s');
      assert.equal(sec(get(parts[0][1], 'duration')), Math.floor(235 * rate.den * seq.num / (rate.num * seq.den)) * seq.den / seq.num);
      assert.equal(sec(get(parts[1][1], 'offset')), local);
      assert.equal(sec(get(xml.match(/<asset [^>]+>/)![0], 'start')), seconds);
      const spine = xml.split('<spine>')[1].split('</spine>')[0];
      assert.deepEqual([...spine.matchAll(/<keyword [^>]+>/g)].map(m => sec(get(m[0], 'start'))), [local, local]);
    }
  }
});

test('При разных FPS вторая камера, её звук и рекордер остаются на своих местах внутри V1', () => {
  const tc = { text: '22:27:26:04', seconds: 80846.16, countRate: 25, drop: false, source: 'container' as const };
  const a = clip({ start: T16, tc });
  const b = clip({ start: T16 + 2, tc });
  const mic = clip({ start: T16 + 3, hasVideo: false, rate: null, frames: null });
  const cameras = [camera('A', [a]), camera('B', [b]), camera('Микрофон', [mic])];
  const sync = runSync(cameras);
  const start = new Map([[a.id, T16], [b.id, T16 + 2], [mic.id, T16 + 3]]);
  const placements = sync.placements.map(p => ({ ...p, start: start.get(p.clipId)!, end: start.get(p.clipId)! + 10 }));
  const xml = buildFcpxml(cameras, { ...sync, placements }, {
    name: 'FPS', rate: { num: 24, den: 1 }, width: 1280, height: 720, materialOrder: false, origin: T16,
  });
  const spine = xml.split('<spine>')[1].split('</spine>')[0];
  assert.deepEqual(attr(spine, 'clip', b.name).map(el => get(el, 'offset')), ['2s', '2s']);
  assert.equal(get(attr(spine, 'asset-clip', mic.name)[0], 'offset'), '3s');
});

function scene() {
  const video = clip({ start: T16 + 181, tcSeconds: 0 });
  video.path = 'D:\\Съёмка 27_10\\C0001.MP4';
  video.name = 'C0001.MP4';
  const wav = clip({ start: T16 + 170 });
  Object.assign(wav, {
    name: 'ZOOM0001.WAV', path: 'D:\\Звук\\ZOOM0001.WAV', hasVideo: false, rate: null, frames: null, width: null, height: null,
    durationSec: 60, recordedSec: 60, audioChannels: 2, audioSampleRate: 48000,
    tc: { text: '15:16:40:12', seconds: 55000.5, countRate: 25, drop: false, source: 'bwf' },
  });
  const cams = [camera('Камера 1', [video]), camera('Рекордер', [wav])];
  const r = runSync(cams);
  // Точные места после сверки по звуку — с долями кадра.
  const exact: Record<string, number> = { [video.id]: T16 + 181.0731, [wav.id]: T16 + 172.41177 };
  const placements = r.placements.map((p) => ({ ...p, start: exact[p.clipId], end: exact[p.clipId] + (p.end - p.start) }));
  return { cams, r: { ...r, placements, start: Math.min(...placements.map((p) => p.start)) }, video, wav };
}

test('FCPXML: звук рекордера встаёт на таймлинию сэмпл в сэмпл', () => {
  const { cams, r, wav } = scene();
  const xml = buildFcpxml(cams, r, { name: 'Тест & проверка', rate: { num: 25, den: 1 }, width: 3840, height: 2160 });
  const origin = originOf(cams, r, 25);
  assert.ok(Math.abs(origin - r.start) < 1 / 25, 'нулевой кадр — у первого клипа, не дальше кадра');
  const fromStart = (epoch: number) => epoch - origin; // таймлиния начинается с первого клипа

  const [clipEl] = attr(xml, 'asset-clip', 'ZOOM0001.WAV');
  const [assetEl] = attr(xml, 'asset', 'ZOOM0001.WAV');
  assert.equal(get(clipEl, 'lane'), '-2');
  const offset = sec(get(clipEl, 'offset'));
  assert.ok(Number.isInteger(Math.round(offset * 25 * 1e6) / 1e6), 'клип стоит на кадре таймлинии');
  // 55000,5 с — ровно между кадрами 1375012 и 1375013. Resolve берёт
  // первый из них за начало файла, даже если в описании точное время BWF.
  const trim = sec(get(clipEl, 'start')) - 1375012 / 25;
  assert.ok(trim >= 0 && trim < 1 / 25, `срез ${trim}`);
  // Нулевой сэмпл файла на таймлинии — там, где его нашла синхронизация.
  const zero = offset - trim;
  const expected = fromStart(r.placements.find((p) => p.clipId === wav.id)!.start);
  assert.ok(Math.abs(zero - expected) <= 0.5 / 48000 + 1e-9, `ошибка ${((zero - expected) * 1e6).toFixed(1)} мкс`);
  assert.equal(sec(get(assetEl, 'start')), 55000.5);
});

test('Resolve XML и FCPXML: BWF считается в реальных кадрах, срез остаётся с точностью до отсчёта', () => {
  for (const [num, den, clock, frame] of [
    [24000, 1001, 71025, 1702897],
    [24000, 1001, 70122, 1681247],
    [30000, 1001, 3603.6, 108000],
    [60000, 1001, 3603.6, 216000],
    [25, 1, 300.013, 7500],
    [25, 1, 300.031, 7501],
    [25, 1, 86399.996, 2160000],
    [24, 1, 0, 0],
  ]) {
    const { cams, r, wav } = scene();
    wav.tc!.seconds = clock;
    const opts = { name: 'BWF', rate: { num, den }, width: 1920, height: 1080, audioOrder: 'video' as const };
    const xml = buildFcp7Xml(cams, r, opts);
    const file = xml.match(/<file id="[^"]+"><name>ZOOM0001\.WAV<\/name>[\s\S]*?<\/file>/)![0];
    assert.ok(file.includes(`<frame>${frame}</frame>`), `${clock} при ${num}/${den}`);
    if (clock === 71025) assert.match(file, /<string>19:42:34:01<\/string>/);
    if (clock === 86399.996) assert.match(file, /<string>24:00:00:00<\/string>/);
    const fcpxml = buildFcpxml(cams, r, opts);
    const [asset] = attr(fcpxml, 'asset', wav.name);
    const [item, browser] = attr(fcpxml, 'asset-clip', wav.name);
    const zero = frame * den / num;
    assert.equal(sec(get(asset, 'start')), zero);
    assert.equal(sec(get(browser, 'start')), zero);
    const actual = sec(get(item, 'offset')) - (sec(get(item, 'start')) - zero);
    const expected = r.placements.find(p => p.clipId === wav.id)!.start - originOf(cams, r, num / den);
    assert.ok(Math.abs(actual - expected) <= 0.5 / 48000 + 1e-9);
  }
});

test('Отсчёт до, на и после половины кадра BWF при 44,1 и 48 кГц', () => {
  for (const sr of [44100, 48000]) {
    const { cams, r, wav } = scene();
    wav.audioSampleRate = sr;
    for (const delta of [-1, 0, 1]) {
      wav.tc!.seconds = (sr * 0.06 + delta) / sr;
      const opts = { name: 'BWF', rate: { num: 25, den: 1 }, width: 1920, height: 1080, audioOrder: 'video' as const };
      const frame = delta > 0 ? 2 : 1;
      const xml = buildFcp7Xml(cams, r, opts);
      const file = xml.match(/<file id="[^"]+"><name>ZOOM0001\.WAV<\/name>[\s\S]*?<\/file>/)![0];
      assert.ok(file.includes(`<frame>${frame}</frame>`));
      const fcpxml = buildFcpxml(cams, r, opts);
      const [asset] = attr(fcpxml, 'asset', wav.name);
      const [item] = attr(fcpxml, 'asset-clip', wav.name);
      assert.equal(sec(get(asset, 'start')), delta === 0 ? 0.06 : frame / 25);
      const start = sec(get(item, 'offset')) - (sec(get(item, 'start')) - frame / 25);
      assert.ok(Math.abs(start - (r.start - originOf(cams, r, 25))) <= 0.5 / sr + 1e-9);
    }
  }
});

test('Начало BWF в XML для Premiere сохраняет прежнюю шкалу времени', () => {
  const { cams, r, wav } = scene();
  wav.tc!.seconds = 71025;
  const xml = buildFcp7Xml(cams, r, { name: 'Premiere', rate: { num: 24000, den: 1001 }, width: 1920, height: 1080 });
  assert.match(xml, /<string>19:43:45:00<\/string><frame>1704600<\/frame>/);
});

test('FCPXML: видео на кадре, таймлиния с 00:00:00:00 и первым клипом в начале, путь с кириллицей', () => {
  const { cams, r, video } = scene();
  const xml = buildFcpxml(cams, r, { name: 'Тест & проверка', rate: { num: 25, den: 1 }, width: 3840, height: 2160 });
  assert.match(xml, /<fcpxml version="1\.10">/);
  assert.match(xml, /Тест &amp; проверка/);
  assert.match(xml, /src="file:\/\/\/D:\/%D0%A1%D1%8A%D1%91%D0%BC%D0%BA%D0%B0%2027_10\/C0001\.MP4"/);
  assert.equal(/tcStart="([^"]+)"/.exec(xml)![1], '0s');
  // Первый клип съёмки (здесь рекордер) — в самом начале таймлинии.
  assert.equal(sec(get(attr(xml, 'asset-clip', 'ZOOM0001.WAV')[0], 'offset')), 0);
  const [clipEl] = attr(xml, 'clip', 'C0001.MP4');
  assert.doesNotMatch(clipEl, / lane=/);
  const offset = sec(get(clipEl, 'offset'));
  const expected = r.placements.find((p) => p.clipId === video.id)!.start - originOf(cams, r, 25);
  assert.ok(Math.abs(offset - expected) <= 0.5 / 25 + 1e-9);
  assert.equal(get(clipEl, 'duration'), '10s');
});

test('FCPXML: клип V2/A2 пересекает конец клипа V1 с ненулевым исходным тайм-кодом', () => {
  const primary = clip({ start: T16, tcSeconds: 3600, durationSec: 8 });
  primary.tc!.text = '01:00:00:00';
  const second = clip({ start: T16 + 6, durationSec: 5 });
  const cams = [camera('Камера 1', [primary]), camera('Камера 2', [second])];
  const coarse = runSync(cams);
  const placements = coarse.placements.map((p) => {
    const item = p.clipId === primary.id ? primary : second;
    const start = item.clock!.epochSec;
    return { ...p, start, end: start + item.durationSec };
  });
  const xml = buildFcpxml(cams, { ...coarse, placements }, {
    name: 'Порядок', rate: { num: 25, den: 1 }, width: 1920, height: 1080, materialOrder: false,
  });
  const [base] = attr(xml, 'clip', primary.name);
  assert.equal(get(base, 'offset'), '0s');
  assert.equal(get(base, 'start'), '3600s');
  const pair = attr(xml, 'clip', second.name);
  assert.deepEqual(pair.map((el) => get(el, 'lane')), ['1', '-2']);
  assert.deepEqual(pair.map((el) => get(el, 'offset')), ['3606s', '3606s']);
  assert.deepEqual(pair.map((el) => get(el, 'duration')), ['5s', '5s']);
});

test('FCPXML: 29,97 — время в долях 1001/30000', () => {
  const { cams, r } = scene();
  const xml = buildFcpxml(cams, r, { name: 'NTSC', rate: { num: 30000, den: 1001 }, width: 1920, height: 1080 });
  assert.match(xml, /<format id="r0" frameDuration="1001\/30000s"/);
  const offsets = [...xml.matchAll(/<(?:clip|gap|asset-clip) [^>]*offset="([^"]+)"/g)];
  assert.ok(offsets.length >= 4);
  for (const m of offsets) {
    const frames = (sec(m[1]) * 30000) / 1001;
    assert.ok(Math.abs(frames - Math.round(frames)) < 1e-6, m[1]);
  }
});

test('FCPXML: V1 на основной линии, звук камер явно на A1/A2, рекордер на A3', () => {
  // Камера 2 включилась раньше камеры 1, рекордер — раньше всех.
  const a1 = clip({ start: T16 + 100 });
  const a2 = clip({ start: T16 + 300 });
  const b1 = clip({ start: T16 + 50 });
  const rec = clip({ start: T16 + 10 });
  Object.assign(rec, { name: 'ZOOM0001.WAV', hasVideo: false, rate: null, frames: null, width: null, height: null, durationSec: 600, recordedSec: 600 });
  const cams = [camera('Камера 2', [b1]), camera('Камера 1', [a1, a2]), camera('Рекордер', [rec])];
  const r = runSync(cams);
  const xml = buildFcpxml(cams, r, { name: 'Порядок', rate: { num: 25, den: 1 }, width: 3840, height: 2160 });
  const lanes = (xml: string, name: string) => attr(xml, 'clip', name)
    .map((el) => / lane="([^"]+)"/.exec(el)?.[1] ?? 'primary');
  assert.deepEqual(lanes(xml, a1.name), ['primary', '-1']);
  assert.deepEqual(lanes(xml, a2.name), ['primary', '-1']);
  assert.deepEqual(lanes(xml, b1.name), ['1', '-2']);
  assert.equal(get(attr(xml, 'asset-clip', 'ZOOM0001.WAV')[0], 'lane'), '-3');

  // Без сортировки по длительности: V1=A1 — первая видео-камера в проекте («Камера 2»), затем «Камера 1», рекордер снизу.
  const xmlProj = buildFcpxml(cams, r, { name: 'ПорядокПроекта', rate: { num: 25, den: 1 }, width: 3840, height: 2160, materialOrder: false });
  assert.deepEqual(lanes(xmlProj, b1.name), ['primary', '-1']);
  assert.deepEqual(lanes(xmlProj, a1.name), ['1', '-2']);
  assert.equal(get(attr(xmlProj, 'asset-clip', 'ZOOM0001.WAV')[0], 'lane'), '-3');
});

test('Папки — ключевыми словами для смарт-корзин DaVinci: у клипа в таймлинии и в событии — имя дорожки', () => {
  const { cams, r } = scene();
  const xml = buildFcpxml(cams, r, { name: 'Ключи', rate: { num: 25, den: 1 }, width: 3840, height: 2160 });
  assert.match(xml, /<clip name="C0001\.MP4"[^>]*><video [^>]*\/>[\s\S]*?<keyword [^>]*value="Камера 1"\/><\/clip>/);
  // Клипы события — целиком, после проекта, со своими ключевыми словами: отсюда DaVinci собирает смарт-корзины.
  const event = xml.slice(xml.indexOf('</project>'));
  assert.match(event, /<asset-clip ref="[^"]+" start="[^"]+" duration="[^"]+" name="ZOOM0001\.WAV"[^>]*><keyword [^>]*value="Рекордер"\/><\/asset-clip>/);
  assert.match(event, /name="C0001\.MP4"[^>]*><keyword [^>]*value="Камера 1"\/>/);
});

test('Клипы дорожки, наползающие на ход часов: следующий остаётся на своём месте, укорачивается хвост предыдущего', () => {
  const files = [0, 1800].map((t, i) => {
    const c = clip({ start: T16 + t, durationSec: 1800.12, recordedSec: 1800.12, hasVideo: false, rate: null, width: null, height: null, audioSampleRate: 48000 });
    Object.assign(c, { name: `REC000${i + 1}.WAV`, path: `D:\Звук\REC000${i + 1}.WAV` });
    return c;
  });
  const cams = [camera('Петличка', files)];
  const r = runSync(cams, { [files[0].id]: 0, [files[1].id]: -0.03 });
  const xml = buildFcpxml(cams, r, { name: 'Тест', rate: { num: 25, den: 1 }, width: 1920, height: 1080 });
  const [first] = attr(xml, 'asset-clip', 'REC0001.WAV');
  const [second] = attr(xml, 'asset-clip', 'REC0002.WAV');
  const start2 = r.placements.find((p) => p.clipId === files[1].id)!.start - r.start;
  assert.ok(Math.abs(sec(get(second, 'offset')) - start2) < 1 / 25, `второй сдвинут: ${sec(get(second, 'offset'))} вместо ${start2}`);
  assert.ok(sec(get(first, 'offset')) + sec(get(first, 'duration')) <= sec(get(second, 'offset')) + 1e-9, 'клипы накладываются');
});

test('Сдвиг на половину кадра не меняет сетку остальных клипов с целыми кадрами', () => {
  for (const fps of [25, 50, 30]) {
    const items = [[0, 200], [20 + .5 / fps, 60], [40, 12], [100, 20], [120.2, 15]]
      .map(([t, weight], i) => ({ start: T16 + t, weight, exact: false, shift: i === 1 ? .5 / fps : 0 }));
    const origin = timelineOrigin(items, fps);
    for (const i of [0,2,3,4]) {
      assert.equal(Math.round((items[i].start - origin) * fps), Math.round((items[i].start - T16) * fps));
    }
  }
});

test('Две ручные поправки сохраняют сетку остальных клипов при разных FPS', () => {
  for (const fps of [24, 25, 30, 50, 30000/1001]) {
    const base = [0, 20.013, 40.017, 100.005, 120.2]
      .map((t, i) => ({ start: T16 + t, weight: 20 + i, exact: i === 3 }));
    const original = timelineOrigin(base, fps);
    for (const shifts of [[0, .5, 0, 0, 0], [0, .5, 0, 0, -.425], [0, 0, 0, 0, -.425]]) {
      const updated = base.map((v, i) => ({ ...v, start: v.start + shifts[i], shift: shifts[i] }));
      assert.equal(timelineOrigin(updated, fps), original);
    }
  }
});
