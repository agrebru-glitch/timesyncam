import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trackOrder } from '../src/core/trackOrder.ts';
import { runSync } from '../src/core/sync.ts';
import { buildFcp7Xml } from '../src/core/fcp7.ts';
import { buildFcpxml } from '../src/core/fcpxml.ts';
import type { ClipMeta } from '../src/core/types.ts';
import { camera, clip, T16 } from './fixtures.ts';

const named = (name: string, over: Parameters<typeof clip>[0]): ClipMeta => Object.assign(clip(over), { name });
const sound = (name: string, start: number, dur: number) =>
  Object.assign(named(name, { start, durationSec: dur, recordedSec: dur, hasVideo: false, rate: null, width: null, height: null }), { audioChannels: 1, audioSampleRate: 48000 });

// Лекция: основная камера пишет почти всё время, вторая — вставки, рекордер и петличка — звук.
function scene() {
  const main = camera('Основная', [named('MAIN1.MP4', { start: T16, durationSec: 600, recordedSec: 600 })]);
  const side = camera('Вставки', [named('SIDE1.MP4', { start: T16 + 60, durationSec: 40, recordedSec: 40 }), named('SIDE2.MP4', { start: T16 + 300, durationSec: 30, recordedSec: 30 })]);
  const rec = camera('Рекордер', [sound('REC.WAV', T16 - 10, 700)]);
  const lav = camera('Петличка', [sound('LAV.WAV', T16 + 100, 200)]);
  const empty = camera('Пустая', []);
  return { cams: [rec, main, empty, lav, side], main, side, rec, lav, empty };
}

test('Порядок дорожек: сверху — меньше материала, звук — под камерами по тому же правилу, пустые — внизу', () => {
  const s = scene();
  assert.deepEqual(trackOrder(s.cams).map((c) => c.name), ['Вставки', 'Основная', 'Петличка', 'Рекордер', 'Пустая']);
  // Исключённые клипы не считаются: у основной камеры осталось 0 с — она выше вставок.
  const main = { ...s.main, excludedClipIds: [s.main.clips[0].id] };
  assert.deepEqual(trackOrder([main, s.side]).map((c) => c.name), ['Основная', 'Вставки']);
  // При равном количестве — порядок проекта.
  const a = camera('А', [named('A.MP4', { start: T16, durationSec: 10, recordedSec: 10 })]);
  const b = camera('Б', [named('B.MP4', { start: T16, durationSec: 10, recordedSec: 10 })]);
  assert.deepEqual(trackOrder([b, a]).map((c) => c.name), ['Б', 'А']);
});

test('Порядок дорожек в экспорте: V1 — камера с наибольшим количеством материала, везде A1=V1, рекордеры под видео', () => {
  const s = scene();
  const sync = runSync(s.cams);
  const opts = { name: 'T', rate: { num: 25, den: 1 }, width: 1920, height: 1080 };

  // XML (Premiere, Resolve): V1 — нижняя дорожка, A1=V1, рекордеры только-аудио всегда ниже.
  const x7 = buildFcp7Xml(s.cams, sync, opts);
  // Дорожки таймлинии — в <sequence>; выше, в корзинах, у каждого клипа свои <video> и <audio>.
  const seq = x7.slice(x7.indexOf('<sequence'));
  const section = (tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(seq)![1];
  const tracks = (xml: string) => [...xml.matchAll(/<track[ >][\s\S]*?<\/track>/g)].map((m) => [...new Set([...m[0].matchAll(/<name>([^<]+\.(?:MP4|WAV))<\/name>/g)].map((n) => n[1]))].join(','));
  assert.deepEqual(tracks(section('video')), ['MAIN1.MP4', 'SIDE1.MP4,SIDE2.MP4']);
  const audio = tracks(section('audio'));
  const first = (name: string) => audio.findIndex((t) => t.includes(name));
  assert.ok(first('MAIN1.MP4') < first('SIDE1.MP4') && first('SIDE1.MP4') < first('LAV.WAV') && first('LAV.WAV') < first('REC.WAV'), audio.join(' | '));

  // FCPXML: первая камера занимает основную линию, рекордеры идут после звука камер.
  const fx = buildFcpxml(s.cams, sync, opts);
  const lanesOf = (name: string) => [...fx.matchAll(new RegExp(`<clip name="${name.replace('.', '\\.')}"(?: lane="(-?\\d+)")? `, 'g'))]
    .map((m) => Number(m[1] ?? 0));
  assert.deepEqual(lanesOf('MAIN1.MP4'), [0, -1]);
  assert.deepEqual(lanesOf('SIDE1.MP4'), [1, -2]);
  assert.deepEqual(lanesOf('SIDE2.MP4'), [1, -2]);
  assert.match(fx, /<asset-clip [^>]*lane="-3"[^>]*name="LAV\.WAV"/);
  assert.match(fx, /<asset-clip [^>]*lane="-4"[^>]*name="REC\.WAV"/);
});

test('XML для DaVinci и Premiere: везде A1=V1, дальше вверх по видео, рекордеры ниже всех', () => {
  const s = scene();
  const sync = runSync(s.cams);
  const opts = { name: 'T', rate: { num: 25, den: 1 }, width: 1920, height: 1080 };
  const audioOf = (xml: string) => {
    const seq = xml.slice(xml.indexOf('<sequence'));
    const audio = /<audio>([\s\S]*?)<\/audio>\s*<\/media>/.exec(seq)![1];
    return [...audio.matchAll(/<track[ >][\s\S]*?<\/track>/g)].map((m) => [...new Set([...m[0].matchAll(/<name>([^<]+\.(?:MP4|WAV))<\/name>/g)].map((n) => n[1]))].join(','));
  };
  const premiere = audioOf(buildFcp7Xml(s.cams, sync, opts));
  const resolve = audioOf(buildFcp7Xml(s.cams, sync, { ...opts, audioOrder: 'video' }));
  const first = (list: string[], name: string) => list.findIndex((t) => t.includes(name));
  assert.equal(first(resolve, 'MAIN1.MP4'), 0, resolve.join(' | '));
  assert.ok(first(resolve, 'MAIN1.MP4') < first(resolve, 'SIDE1.MP4') && first(resolve, 'SIDE1.MP4') < first(resolve, 'LAV.WAV') && first(resolve, 'LAV.WAV') < first(resolve, 'REC.WAV'), resolve.join(' | '));
  assert.deepEqual(premiere, resolve);
});

test('Без расстановки по продолжительности (ответ «Нет» перед синхронизацией) — порядок добавления: V1=A1, рекордеры ниже всех', () => {
  const s = scene();
  assert.deepEqual(trackOrder(s.cams, false).map((c) => c.name), ['Рекордер', 'Основная', 'Петличка', 'Вставки', 'Пустая']);
  const sync = runSync(s.cams);
  const x7 = buildFcp7Xml(s.cams, sync, { name: 'T', rate: { num: 25, den: 1 }, width: 1920, height: 1080, materialOrder: false });
  const seq = x7.slice(x7.indexOf('<sequence'));
  const tracks = (tag: string) => [...new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(seq)![1].matchAll(/<track[ >][\s\S]*?<\/track>/g)]
    .map((m) => [...new Set([...m[0].matchAll(/<name>([^<]+\.(?:MP4|WAV))<\/name>/g)].map((n) => n[1]))].join(','));
  // Снизу вверх (V1 -> V2): «Основная», затем «Вставки».
  assert.deepEqual(tracks('video'), ['MAIN1.MP4', 'SIDE1.MP4,SIDE2.MP4']);
  // Звук A1=V1 («Основная»), затем «Вставки», а рекордеры ниже источников видео+звук (в своём порядке: Рекордер, Петличка).
  const audio = tracks('audio');
  const first = (name: string) => audio.findIndex((t) => t.includes(name));
  assert.ok(first('MAIN1.MP4') < first('SIDE1.MP4') && first('SIDE1.MP4') < first('REC.WAV') && first('REC.WAV') < first('LAV.WAV'), audio.join(' | '));
});
