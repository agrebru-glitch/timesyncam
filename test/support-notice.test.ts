import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startupSupportNotice } from '../src/renderer/supportNotice.ts';

test('Подсказка о дне рождения действует с 12 по 15 декабря включительно каждый год', () => {
  for (const year of [2026, 2027]) {
    for (const day of [12, 13, 14, 15]) {
      assert.equal(startupSupportNotice(new Date(year, 11, day)).supportLabel, 'Поздравить');
    }
    for (const date of [new Date(year, 11, 11, 23, 59), new Date(year, 11, 16), new Date(year, 0, 12)]) {
      assert.equal(startupSupportNotice(date).text, '🚀 Разработка дорожает! Сделаем Timesyncam великим для всех!');
    }
  }
});
