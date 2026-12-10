import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignByAudio } from '../src/core/align.ts';
import { runSync } from '../src/core/sync.ts';
import type { ClipMeta } from '../src/core/types.ts';
import { FEAT_SR, FINE_SR, pickChannel } from '../src/core/audioFeatures.ts';
import { peakDb, SILENCE_DB } from '../src/core/audioSync.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { record, rng } from './sound.ts';
import type { Burst } from './sound.ts';

// Сетка хлопков на 360 с с плотным спектром.
const BURSTS: Burst[] = [];
{
  const r = rng(19);
  for (let t = T16 - 40; t < T16 + 360; t += 0.35 + r() * 1.1) {
    BURSTS.push({ t, amp: 0.4 + r() * 0.5, freqs: Array.from({ length: 6 }, () => 300 + r() * 5500), phases: Array.from({ length: 6 }, () => r() * Math.PI * 2) });
  }
}

test('Пункт 3: пограничная короткая пара восстанавливается при согласии с часами камеры, а ложный повтор в -80 с отклоняется', async () => {
  // 65 коротких (<12 с, шаг 15 с > CHAIN_GAP) клипов на камерах B и C дают масштаб большой съёмки (~4600 пар,
  // riskLimit ~2.1e-6), при этом xcorrFeatures отсекает их мгновенно по MIN_OVERLAP = 12 с.
  const camBClips = Array.from({ length: 65 }, (_, i) => clip({ start: T16 + i * 15, durationSec: 10, recordedSec: 10 }));
  const camCClips = Array.from({ length: 65 }, (_, i) => clip({ start: T16 + i * 15, durationSec: 10, recordedSec: 10 }));

  const clockErr = 5.4;
  // Два опорных клипа CamA задают точную ошибку часов (+5.4 с) и связывают CamA с длинным Rec.
  const aRef1 = clip({ start: Math.floor(T16 + 10 + clockErr), durationSec: 45, recordedSec: 45 });
  const aRef2 = clip({ start: Math.floor(T16 + 70 + clockErr), durationSec: 45, recordedSec: 45 });
  // Короткий клип CamA (34 с, слабый чистый звук зала gain=0.22): в verify 20-с окно даёт балл < 0.25
  // (не проходит short), а fieldVote на 5 окнах по 10 с даёт 5 из 5 (риск ~4.9e-6 > riskLimit ~2.1e-6, < 1e-4).
  const tShort = T16 + 130;
  const aShort = clip({ start: Math.floor(tShort + clockErr), durationSec: 34, recordedSec: 34 });
  // Ложный клип CamA (36 с): часы ставят его в зону Rec (tNoise), но звук взят на 80 с раньше (-80 с)
  // с 5 из 6 пограничных окон — обязан быть отклонён по часам CamA и помечен not-found.
  const tNoise = T16 + 205;
  const aNoise = clip({ start: Math.floor(tNoise + clockErr), durationSec: 36, recordedSec: 36 });

  const rec = Object.assign(clip({ start: T16, durationSec: 270, recordedSec: 270, hasVideo: false, rate: null, width: null, height: null }), { audioChannels: 2 });

  const render = (c: ClipMeta, start: number, dur: number, sr: number) => {
    const len = Math.min(dur, c.durationSec - start);
    if (c === aRef1) return record(T16 + 10 + start, len, sr, 0.6, 101, { bursts: BURSTS });
    if (c === aRef2) return record(T16 + 70 + start, len, sr, 0.6, 102, { bursts: BURSTS });
    if (c === rec) return record(T16 + start, len, sr, 0.8, 103, { bursts: BURSTS });
    if (c === aShort) return record(tShort + start, len, sr, 0.11, 201, { bursts: BURSTS, noise: 0.02 });
    if (c === aNoise) {
      const base = tNoise - 80;
      const buf = record(base + start, len, sr, 0.22, 202, { bursts: BURSTS, noise: 0.02, muteUntil: base + 9.8 });
      const decoy = record(T16 + 290 + start, len, sr, 0.45, 302, { bursts: BURSTS, noise: 0 });
      for (let i = 0; i < buf.length && start + i / sr < 9.8; i++) buf[i] += decoy[i];
      return buf;
    }
    return record(T16 + 300 + start, len, sr, 0.5, 99, { bursts: BURSTS });
  };

  const cams = [
    camera('A', [aRef1, aRef2, aShort, aNoise]),
    camera('B', camBClips),
    camera('C', camCClips),
    camera('Rec', [rec], { audioAssist: true }),
  ];
  const coarse = runSync(cams);
  const res = await alignByAudio(
    cams,
    coarse,
    {
      features: async (c, start, dur) => {
        const s = render(c, start, dur, FEAT_SR);
        const picked = pickChannel([s, s], FEAT_SR, peakDb, SILENCE_DB);
        return { feat: picked.feat, peakDb: picked.peakDb, channel: picked.channel };
      },
      samples: async (c, start, dur) => render(c, start, dur, FINE_SR),
    },
    { searchSec: 30, maxAnchors: 8, isEnabled: () => true, onProgress: () => {} },
  );

  const final = runSync(cams, res.corrections);
  const posOf = (id: string) => final.placements.find((p) => p.clipId === id)!.start;
  const errShort = posOf(aShort.id) - posOf(rec.id) - (tShort - T16);
  const errNoise = posOf(aNoise.id) - posOf(rec.id) - (tNoise - T16);
  const diag = res.log?.filter((l) => /бюджет|погранично|подтверждено|точность|поле|итог/.test(l)).join(' | ') ?? '';
  assert.ok(res.log?.some((l) => /погранично:/.test(l)), `короткие клипы должны пройти через пограничную стадию: ${diag}`);
  assert.ok(res.log?.some((l) => /подтверждено по часам камеры:/.test(l)), `ожидалось подтверждение по часам: ${diag}`);
  assert.ok(Math.abs(errShort) < 0.01, `короткий честный клип должен восстановиться по часам, ошибка ${errShort.toFixed(3)} с`);
  assert.ok(res.unsure?.[aShort.id] === undefined || res.unsure[aShort.id] === 'rough', `восстановленный по часам короткий клип не должен помечаться not-found/neighbours/apart: ${res.unsure?.[aShort.id]}; ${diag}`);
  assert.ok(Math.abs(errNoise) < 2, `ложный повтор (-80 с) не должен уводить клип от часов камеры: err=${errNoise.toFixed(3)} с`);
  assert.equal(res.unsure?.[aNoise.id], 'neighbours', 'неподтверждённый ложный клип найденной камеры при перекрытии с Rec помечается neighbours');
});
