import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFcp7Xml, needsResolveTimecode, TIMELINE_PRESETS } from '../src/core/fcp7.ts';
import { buildFcpxml } from '../src/core/fcpxml.ts';
import { frameWarnings, hasMixedFrameRates, problemClips } from '../src/core/exportOptions.ts';
import { runSync } from '../src/core/sync.ts';
import type { AudioSyncResult } from '../src/core/audioSync.ts';
import { camera, clip, T16 } from './fixtures.ts';

for (const { rate, label } of TIMELINE_PRESETS) {
  test('Точность и экспорт при ' + label + ' кадрах/с', () => {
    const frame = rate.den / rate.num;
    const shots = [0, 10, 20, 30, 40].map((at) => clip({ start: T16 + at, durationSec: 5, recordedSec: 5 }));
    const cams = [camera('Камера', shots)];
    const sync = runSync(cams);
    const audio = {
      accuracy: Object.fromEntries(shots.map((c, i) => [c.id, [frame - 1e-7, frame, frame + 1e-7, 1, 1][i]])),
      unsure: { [shots[1].id]: 'rough', [shots[3].id]: 'neighbours' },
      alone: [shots[4].id],
    } as AudioSyncResult;
    assert.equal(frameWarnings(sync, audio, rate), 2);
    assert.equal(frameWarnings(sync, undefined, rate), 0);
    assert.equal(problemClips(cams, audio).size, 0);
    const options = { rate, width: 1920, height: 1080, name: 'Проба & тест' };
    const fcp7 = buildFcp7Xml(cams, sync, options);
    const fcpx = buildFcpxml(cams, sync, options);
    const starts = [...fcp7.split('<sequence id=')[1].split('</video>')[0].matchAll(/<start>(\d+)<\/start>/g)].map((m) => Number(m[1]));
    assert.equal(starts.length, shots.length);
    assert.equal(starts[0], 0);
    for (const [i, t] of starts.entries()) assert.ok(Math.abs(t * frame - i * 10) < frame);
    const match = /<format id="r0"[^>]*frameDuration="(\d+)(?:\/(\d+))?s"/.exec(fcpx)!;
    assert.equal(Number(match[1]) / Number(match[2] ?? 1), frame);
    assert.ok(fcpx.includes('Проба &amp; тест'));
  });
}

test('Для смешанных FPS учитываются только размещённые видео с известной частотой', () => {
  const shot = clip({ start: T16, rate: { num: 25, den: 1 } });
  const mic = clip({ start: T16, hasVideo: false, rate: { num: 30, den: 1 } });
  const unknown = clip({ start: T16, rate: null });
  const cams = [camera('Камера', [shot]), camera('Звук', [mic]), camera('Без FPS', [unknown])];
  const sync = runSync(cams);
  cams[0].clips.push(clip({ rate: { num: 50, den: 1 } }));
  assert.equal(hasMixedFrameRates(cams, sync, { num: 50, den: 2 }), false);
  assert.equal(hasMixedFrameRates(cams, sync, { num: 50, den: 1 }), true);
  shot.rate = { num: 24, den: 1 };
  assert.equal(hasMixedFrameRates(cams, sync, { num: 24000, den: 1001 }), true);
});

test('XML Resolve сохраняет вход видео и обоих каналов на дробной таймлинии', () => {
  for (const fps of [24, 30, 60]) {
    const count = 5025 * fps + 7;
    const shot = clip({ start: T16, rate: { num: fps, den: 1 }, frames: fps * 10,
      tc: { text: '01:23:45:07', seconds: count / fps, countRate: fps, drop: false, source: 'container' } });
    const cams = [camera('Камера', [shot])];
    const result = runSync(cams);
    for (const target of [24, 30, 60]) {
      const rate = { num: target * 1000, den: 1001 };
      const opts = { name: 'Проба', width: 1280, height: 720, rate };
      const xml = buildFcp7Xml(cams, result, { ...opts, audioOrder: 'video' });
      const file = xml.match(/<file id="file-1">([\s\S]*?)<\/file>/)![1];
      assert.match(file, /<ntsc>FALSE<\/ntsc>/);
      const tc = file.match(/<timecode>(.*?)<\/timecode>/)![1];
      assert.match(tc, /<ntsc>TRUE<\/ntsc>/);
      const stamp = Number(tc.match(/<frame>(\d+)<\/frame>/)![1]);
      const actual = count / fps;
      const sourceFrame = 1001 / (1000 * fps);
      assert.ok(stamp * sourceFrame >= actual && (stamp - 1) * sourceFrame < actual);
      const trim = Math.round((stamp * sourceFrame - actual) * rate.num / rate.den);
      const items = [...xml.split('<sequence id=')[1].matchAll(/<clipitem [^>]+>(.*?)<\/clipitem>/g)];
      assert.equal(items.length, 3);
      for (const [, item] of items) {
        const offset = Number(item.match(/<mixedratesoffset>(-?\d+)/)?.[1] ?? 0);
        assert.ok(trim + offset * target / fps <= 0);
        assert.ok(trim + (offset + 1) * target / fps > 0);
        assert.match(item, /<start>0<\/start>.*<in>0<\/in>/);
      }
      const legacy = buildFcp7Xml(cams, result, { ...opts, audioOrder: 'video', mixedFrameRateFormat: 'fcp7' });
      const premiere = buildFcp7Xml(cams, result, opts);
      for (const other of [legacy, premiere]) {
        assert.ok(other.includes('<string>01:23:45:07</string><frame>' + count + '</frame>'));
        assert.doesNotMatch(other, /<mixedratesoffset>/);
      }
    }
  }
});

test('XML меняется только при переходе между целой и дробной шкалами 24/30/60 с тайм-кодом', () => {
  const tc = { text: '12:00:00:00', seconds: 43200, countRate: 24, drop: false, source: 'container' as const };
  for (const { rate } of TIMELINE_PRESETS) {
    const shot = clip({ start: T16, rate, tc });
    const cams = [camera('Камера', [shot])];
    const result = runSync(cams);
    for (const { rate: seq } of TIMELINE_PRESETS) {
      const affected = ([24, 30, 60].includes(rate.num) && seq.den === 1001)
        || (rate.den === 1001 && seq.den === 1);
      const opts = { rate: seq, width: 640, height: 360, name: 'Проба', audioOrder: 'video' as const };
      const legacy = buildFcp7Xml(cams, result, { ...opts, mixedFrameRateFormat: 'fcp7' });
      assert.equal(needsResolveTimecode(shot, seq), affected);
      assert.equal(buildFcp7Xml(cams, result, opts) !== legacy, affected);
    }
  }
  const seq = { num: 30000, den: 1001 };
  const rate = { num: 24, den: 1 };
  for (const shot of [clip({ rate }), clip({ rate, tc, hasVideo: false }),
    clip({ rate, tc: { ...tc, source: 'bwf' } }), clip({ rate, tc: { ...tc, drop: true } }),
    clip({ rate, tc: { ...tc, text: '00:00:00:00' } }), clip({ rate, tc: { ...tc, text: '00:00:00:24' } })]) {
    assert.equal(needsResolveTimecode(shot, seq), false);
  }
});

test('XML Resolve не уводит вход раньше короткого клипа и не срезает каналы длинного', () => {
  const seq = { num: 24000, den: 1001 };
  for (const [fps, text, frame] of [[24, '00:00:00:01', 1], [30, '17:57:11:09', 1937002]] as const) {
    const rate = { num: fps, den: 1 };
    const seconds = text.startsWith('17') ? 64631 + 9 / fps : 1 / fps;
    const shot = clip({ start: T16, rate, tc: { text, countRate: fps, seconds, drop: false, source: 'container' } });
    const cams = [camera('Камера', [shot])];
    const xml = buildFcp7Xml(cams, runSync(cams), { name: 'Проба', rate: seq, width: 640, height: 360, audioOrder: 'video' });
    assert.ok(xml.includes('<frame>' + frame + '</frame>'));
    assert.doesNotMatch(xml, /<mixedratesoffset>/);
  }
});

test('Обратный переход 23,976 → 30 сохраняет вход обоих каналов у границы полукадра', () => {
  const rate = { num: 24000, den: 1001 };
  const tc = { text: '01:23:45:07', seconds: 120607 * 1001 / 24000, countRate: 24, drop: false, source: 'container' as const };
  const shot = clip({ start: T16, rate, tc });
  const cams = [camera('Камера', [shot])];
  const result = runSync(cams);
  const opts = { name: 'Проба', width: 640, height: 360, rate: { num: 30, den: 1 }, audioOrder: 'video' as const };
  const xml = buildFcp7Xml(cams, result, opts);
  assert.ok(xml.includes('<string>01:23:50:08</string><frame>120728</frame>'));
  assert.equal(xml.match(/<mixedratesoffset>-1<\/mixedratesoffset>/g)?.length, 3);
  assert.equal(buildFcp7Xml(cams, result, { ...opts, cameraAudio: false }).match(/<mixedratesoffset>/g)?.length, 1);
  assert.equal(shot.tc?.text, '01:23:45:07');
});

test('Смена FPS пересчитывает предупреждения без сдвига клипов', () => {
  const shot = clip({ start: T16 });
  const result = runSync([camera('Камера', [shot])]);
  const before = structuredClone(result.placements);
  const audio = { accuracy: { [shot.id]: 0.021 } } as AudioSyncResult;
  assert.equal(frameWarnings(result, audio, { num: 25, den: 1 }), 0);
  assert.equal(frameWarnings(result, audio, { num: 50, den: 1 }), 1);
  assert.deepEqual(result.placements, before);
});

test('Resolve при смешанных FPS использует шкалу таймлинии для clip и исходную частоту для asset', () => {
  const rates = [{ num: 25, den: 1 }, { num: 30000, den: 1001 }, { num: 24000, den: 1001 }];
  const cams = rates.map((rate, i) => camera(String(i), [clip({ start: T16 + 2 * i, rate, durationSec: 55, recordedSec: 55 })]));
  for (const rate of rates) {
    const xml = buildFcpxml(cams, runSync(cams), { name: 'FPS', width: 640, height: 360, rate, cameraAudio: true });
    const video = [...xml.matchAll(/<clip ([^>]+)><video /g)];
    assert.equal(video.length, 3);
    for (const [, attrs] of video) assert.match(attrs, /format="r0"/);
    const formats = new Map([...xml.matchAll(/<format id="([^"]+)" frameDuration="([^"]+)"/g)].map(m => [m[1], m[2]]));
    const native = [...xml.matchAll(/<asset [^>]+format="([^"]+)"/g)].map(m => formats.get(m[1]));
    assert.deepEqual(native.sort(), ['1/25s', '1001/24000s', '1001/30000s']);
  }
});
