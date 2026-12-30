import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bandEvidence, consistentVotes, BAND_MARGIN } from '../src/core/bandRecovery.ts';
import { FINE_SR } from '../src/core/audioFeatures.ts';
import { rng } from './sound.ts';

test('Частотный поиск требует три близких голоса, два пика и разделение 2:2 недостаточны', () => {
  assert.ok(consistentVotes([0.002, 0.003, 0.0025, -0.009]));
  assert.ok(!consistentVotes([0, 0]));
  assert.ok(!consistentVotes([0, 0, 0.006, 0.006]));
  assert.ok(!consistentVotes([]));
});

test('Уровень микрофона не меняет задержку, тишина и обрыв не дают голосов', () => {
  const rand = rng(919);
  const x = Float32Array.from({ length: 2 * FINE_SR }, () => rand() - 0.5);
  const y = new Float32Array(x.length + 2 * BAND_MARGIN * FINE_SR);
  assert.deepEqual(bandEvidence(x, y), []);
  y.set(x.map(v => v * 0.05), BAND_MARGIN * FINE_SR + 144);
  const votes = bandEvidence(x, y);
  assert.equal(votes.length, 2);
  assert.ok(votes.every(v => Math.abs(v - 0.003) < 0.0001));
  assert.deepEqual(bandEvidence(x, y.subarray(0, x.length)), []);
});
