import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alignByAudio } from '../src/core/align.ts';
import { runSync } from '../src/core/sync.ts';
import { bandFeatures, FEAT_SR, FINE_SR, pickChannel } from '../src/core/audioFeatures.ts';
import { peakDb, SILENCE_DB } from '../src/core/audioSync.ts';
import type { AudioFetch } from '../src/core/audioSync.ts';
import type { ClipMeta } from '../src/core/types.ts';
import { audioFeatures, audioSamples, audioWaveform, audioWholeFeatures, clearAudioCaches, sampleKey, syncSamples } from '../src/main/audio.ts';
import { runTool } from '../src/main/ffmpeg.ts';
import { camera, clip, T16 } from './fixtures.ts';
import { BURSTS, record, rng } from './sound.ts';
import type { Burst } from './sound.ts';

const ffmpeg = async (args: string[]) => {
  const r = await runTool('ffmpeg', ['-v', 'error', '-y', ...args], 60000);
  assert.equal(r.code, 0, r.stderr);
};

// Сырые сэмплы → WAV через ffmpeg (каналы чередуются).
async function wav(path: string, channels: Float32Array[]) {
  const n = channels[0].length;
  const inter = new Float32Array(n * channels.length);
  for (let i = 0; i < n; i++) for (let c = 0; c < channels.length; c++) inter[i * channels.length + c] = channels[c][i];
  const raw = path + '.f32';
  await writeFile(raw, Buffer.from(inter.buffer));
  await ffmpeg(['-f', 'f32le', '-ar', String(FEAT_SR), '-ac', String(channels.length), '-i', raw, '-c:a', 'pcm_s16le', path]);
}

test('Ошибку чтения отличаем от тишины, выключенную камеру не проверяем', async () => {
  const cams = ['Файл', 'Тишина', 'Отключена'].map((name) =>
    camera(name, [clip({ name: name + '.wav', audioChannels: 1, durationSec: 5, recordedSec: 5, start: T16 })]));
  const reads: string[] = [];
  const result = await alignByAudio(cams, runSync(cams), {
    features: async (c) => {
      reads.push(c.name);
      if (c.name !== 'Тишина.wav') return null;
      return { feat: bandFeatures(new Float32Array(FEAT_SR * 5), FEAT_SR).feat, peakDb: -120, channel: 0 };
    },
    samples: async () => null,
  }, { searchSec: 30, maxAnchors: 8, isEnabled: (id) => id !== cams[2].id });
  assert.deepEqual(reads.sort(), ['Тишина.wav', 'Файл.wav']);
  assert.deepEqual(result.cameras.map((r) => r.status), ['unreadable', 'silent', 'disabled']);
  const issues = result.issues.filter((i) => i.cameraId === cams[0].id);
  assert.equal(issues.length, 1);
  assert.match(issues[0].title, /не удалось прочитать звук/);
  assert.match(issues[0].details ?? '', /Файл\.wav/);
  assert.deepEqual(issues[0].actions, [{ kind: 'show-clip', clipId: cams[0].clips[0].id }]);
});

// Рекордер с разным звуком в каналах: первую половину общий звук с камерами слышит только левый канал, вторую —
// только правый, а в правом в первой половине громкий посторонний звук (банкет за стеной).
const D = 300;
const HALF = T16 + D / 2;
const party: Burst[] = [];
{
  const r = rng(99);
  for (let t = T16; t < HALF; t += 0.15 + r() * 0.5) party.push({ t, amp: 1.5 + r(), freqs: Array.from({ length: 6 }, () => 200 + r() * 6000), phases: Array.from({ length: 6 }, () => r() * Math.PI * 2) });
}
const leftBursts = BURSTS.filter((b) => b.t < HALF);
const rightBursts = [...BURSTS.filter((b) => b.t >= HALF), ...party];

test('Кэш звука различает близкие окна, замену и исчезновение исходника', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'timesyncam-cache-'));
  const path = join(dir, 'clip.wav');
  const read = () => Promise.all([audioFeatures(path, 0, 1), audioWaveform(path), audioWholeFeatures(path, 2)]);
  try {
    const samples = Float32Array.from({ length: 2 * FEAT_SR }, (_, i) => 0.6 * Math.sin(i / 5));
    await wav(path, [samples]);
    const [piece, wave, whole] = await read();
    assert.ok(piece && wave && whole && wave.some(Boolean) && piece.peakDb > SILENCE_DB);
    const hit = await read();
    assert.ok(hit[0] === piece && hit[1] === wave && hit[2] === whole);
    const next = await audioFeatures(path, 0.004, 1);
    assert.ok(next && next !== piece, 'другое начало окна');
    const raw = await syncSamples(path, 0, 1, 0);
    assert.ok(raw?.some(Boolean));
    raw!.fill(0);
    assert.deepEqual(await syncSamples(path, 0, 1, 0), await audioSamples(path, 0, 1, 0));
    assert.deepEqual(await syncSamples(path, .004, 1, 0), await audioSamples(path, .004, 1, 0));
    assert.deepEqual(await syncSamples(path, 0, 1, 0, { start: .19 }), await audioSamples(path, 0, 1, 0, { start: .19 }));
    const key = (t: number, first = 0, copy = false) => sampleKey(path, t, .25, 0, { start: first, copy });
    assert.equal(await key(1.125), await key(1.12500001));
    assert.notEqual(await key(1.125049), await key(1.125051));
    assert.notEqual(await key(.1, .19), await key(.10003, .19));
    assert.notEqual(await key(.25, .19), await key(.25, .19, true));
    for (const t of [1.125, 1.12500001, 1.125049, 1.125051, .1, .10003]) {
      const timing = { start: .19 };
      assert.deepEqual(await syncSamples(path, t, .25, 0, timing), await audioSamples(path, t, .25, 0, timing));
    }
    await wav(path, [samples.fill(0)]);
    assert.equal((await syncSamples(path, 0, 1, 0))?.some(Boolean), false);
    const [quiet, flat, silent] = await read();
    assert.ok(quiet && quiet.peakDb < SILENCE_DB && flat && !flat.some(Boolean) && silent && silent.peakDb < SILENCE_DB);
    await rm(path);
    assert.equal(await syncSamples(path, 0, 1, 0), null);
    assert.deepEqual(await read(), [null, null, null]);
  } finally {
    clearAudioCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Пауза посреди чтения не меняет ни один канал аудиоотпечатка', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'timesyncam-pause-'));
  try {
    const path = join(dir, 'stereo.wav');
    await wav(path, [
      record(T16, D, FEAT_SR, 0.5, 11, { bursts: leftBursts }),
      record(T16, D, FEAT_SR, 0.5, 12, { bursts: rightBursts }),
    ]);
    const uninterrupted = await audioWholeFeatures(path, D);
    assert.ok(uninterrupted?.alt);
    clearAudioCaches();
    let control: ((paused: boolean) => void) | undefined;
    let held = false, resumed = false, advanced = false;
    const actual = await audioWholeFeatures(path, D, undefined, seconds => {
      if (held && !resumed) advanced = true;
      if (!held && control && seconds > 0 && seconds < D - 1) {
        held = true;
        control(true);
        setTimeout(() => { resumed = true; control?.(false); }, 80);
      }
    }, notify => {
      control = notify;
      return () => { control = undefined; };
    });
    assert.ok(held && resumed && !advanced);
    assert.equal(control, undefined);
    assert.deepEqual(actual, uninterrupted);
  } finally {
    clearAudioCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Отпечаток всего стереофайла: при разном звуке в каналах второй канал хранится запасным, при одинаковом — нет', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsc-ch-'));
  try {
    const left = record(T16, D, FEAT_SR, 0.5, 11, { bursts: leftBursts });
    const right = record(T16, D, FEAT_SR, 0.5, 12, { bursts: rightBursts });
    const rec = join(dir, 'rec.wav');
    await wav(rec, [left, right]);
    for (const channel of [0, 1, 0]) {
      assert.deepEqual(await syncSamples(rec, 1.125, 3, channel), await audioSamples(rec, 1.125, 3, channel));
    }
    const a = (await audioWholeFeatures(rec, D))!;
    assert.ok(a.alt, 'запасного канала нет');
    assert.notEqual(a.alt!.channel, a.channel);

    // Одинаковые каналы (моно, разложенное на два) — отпечаток прежний, запасного нет.
    const s = record(T16, 60, FEAT_SR, 0.5, 21);
    const mono = join(dir, 'mono.wav');
    const stereo = join(dir, 'stereo.wav');
    await wav(mono, [s]);
    await wav(stereo, [s, s]);
    const m = (await audioWholeFeatures(mono, 60))!;
    const st = (await audioWholeFeatures(stereo, 60))!;
    assert.strictEqual(await audioWholeFeatures(mono, 60), m);
    assert.equal(st.alt, undefined);
    assert.equal(st.channel, 0);
    assert.equal(m.feat.frames, st.feat.frames);
    let worst = 0;
    for (let i = 0; i < m.feat.data.length; i++) worst = Math.max(worst, Math.abs(m.feat.data[i] - st.feat.data[i]));
    assert.ok(worst < 1e-3, `расхождение ${worst}`);
    await wav(mono, [record(T16, 60, FEAT_SR, 0.25, 82)]);
    const updated = await audioWholeFeatures(mono, 60);
    assert.ok(updated);
    assert.notEqual(updated.peakDb, m.peakDb);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

// На съёмке тестера: отпечаток всего файла брал один канал на 7,7 ч — тот, что «чётче в целом», а церемонию слышал
// только другой. Камеры церемонии не находились по звуку и вставали по своим часам — на 0,3–0,5 с мимо.
test('Камера, общий звук с которой слышит только второй канал рекордера, встаёт по звуку', async () => {
  const truth = new Map<string, number>();
  const rec = Object.assign(clip({ start: T16, durationSec: D, recordedSec: D, hasVideo: false, rate: null, width: null, height: null }), { name: 'REC.WAV', audioChannels: 2, audioSampleRate: 48000 });
  truth.set(rec.id, T16);
  // Часы камеры точны до секунды: доли секунды у клипов разные — по часам первый клип встал бы на 0,7 с мимо.
  const mk = (real: number, dur: number) => {
    const c = Object.assign(clip({ start: Math.floor(real + 5.3), durationSec: dur, recordedSec: dur }), { audioChannels: 1 });
    truth.set(c.id, real);
    return c;
  };
  const early = mk(T16 + 20.6, 100);
  const late = mk(T16 + 170.9, 100);
  const cams = [camera('Рекордер', [rec]), camera('Камера', [early, late])];

  const recCh = (sr: number, from: number, dur: number) => [record(from, dur, sr, 0.5, 11, { bursts: leftBursts }), record(from, dur, sr, 0.5, 12, { bursts: rightBursts })];
  const camSnd = (c: ClipMeta, sr: number, start: number, dur: number) => record(truth.get(c.id)! + start, Math.min(dur, c.durationSec - start), sr, 0.6, 31 + Math.round(start));
  const audio: AudioFetch & { whole: (c: ClipMeta) => Promise<any> } = {
    features: async (c, start, dur) => {
      const len = Math.min(dur, c.durationSec - start);
      const chs = c.id === rec.id ? recCh(FEAT_SR, T16 + start, len) : [camSnd(c, FEAT_SR, start, len)];
      const p = pickChannel(chs, FEAT_SR, peakDb, SILENCE_DB);
      return { feat: p.feat, peakDb: p.peakDb, channel: p.channel };
    },
    samples: async (c, start, dur, ch) => (c.id === rec.id ? recCh(FINE_SR, T16 + start, Math.min(dur, D - start))[ch] : camSnd(c, FINE_SR, start, dur)),
    // Отпечаток всего файла, как у рекордера тестера: основной — правый канал, левый — запасной.
    whole: async (c) => {
      if (c.id !== rec.id) {
        const s = camSnd(c, FEAT_SR, 0, c.durationSec);
        return { feat: bandFeatures(s, FEAT_SR).feat, peakDb: peakDb(s), channel: 0 };
      }
      const [l, r] = recCh(FEAT_SR, T16, D);
      return { feat: bandFeatures(r, FEAT_SR).feat, peakDb: Math.max(peakDb(l), peakDb(r)), channel: 1, alt: { feat: bandFeatures(l, FEAT_SR).feat, channel: 0 } };
    },
  };
  const result = await alignByAudio(cams, runSync(cams), audio, { searchSec: 30, maxAnchors: 8, isEnabled: () => true });
  const final = runSync(cams, result.corrections);
  const at = (c: ClipMeta) => final.placements.find((p) => p.clipId === c.id)!.start;
  for (const c of [early, late]) {
    const err = at(c) - at(rec) - (truth.get(c.id)! - T16);
    assert.ok(Math.abs(err) < 0.005, `${c.id}: ${(err * 1000).toFixed(1)} мс`);
    assert.equal(result.unsure?.[c.id], undefined, `${c.id} помечен: ${result.unsure?.[c.id]}`);
  }
  assert.ok((result.log ?? []).some((l) => /по запасному каналу/.test(l)), 'запасной канал не пробовался');
});
