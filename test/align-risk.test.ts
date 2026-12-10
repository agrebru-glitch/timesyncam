import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pairRiskLimit } from '../src/core/align.ts';

test('Слабые совпадения делят общий бюджет случайности между всеми парами съёмки', () => {
  assert.equal(pairRiskLimit(0), 0.01);
  assert.equal(pairRiskLimit(1), 0.01);
  const small = pairRiskLimit(21);
  const large = pairRiskLimit(3563);
  assert.ok(Math.abs(small * 21 - 0.01) < 1e-15);
  assert.ok(Math.abs(large * 3563 - 0.01) < 1e-15);
  // Реальная связь TDV6281: на маленькой съёмке такая вероятность допустима,
  // а среди тысяч пар она должна уйти во второй проход или в пометку.
  assert.ok(4.9e-6 < small);
  assert.ok(4.9e-6 > large);
  assert.ok(large < 2.81e-6 && large > 2.8e-6);
});
