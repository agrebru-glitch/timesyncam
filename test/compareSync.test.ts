import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare } from '../scripts/compare-sync.mts';

test('Историческое сравнение не зависит от порядка и общего переноса, не прячет ухудшения за медианой', () => {
  const pos = (a: number, b: number, c: number) => [a,b,c].map((start,i) => ({ start, clipId: String(i) }));
  const checks = ['1','2'].map(clipId => ({ clipId, refId:'0', offsetSec:Number(clipId), toleranceSec:.04 }));
  const before = pos(0,1.9,2);
  const after = pos(100,101,102.2).reverse();
  const r = compare(before, after, checks);
  assert.deepEqual(r.better, ['1']);
  assert.deepEqual(r.worse, ['2']);
  assert.equal(r.medianMs,100);
  assert.throws(() => compare(before, after.slice(1), checks));
  assert.throws(() => compare(before, after, [...checks,checks[0]]));
  assert.throws(() => compare(before, after, []));
});
