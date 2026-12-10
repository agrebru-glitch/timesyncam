import { test } from 'node:test';
import assert from 'node:assert/strict';
import { secondCandidateNeedsPlacement, secondCandidateShift, secondShiftConfirmed } from '../src/core/align.ts';

test('Второй проход не сдвигает клип, если звук не доказал выигрыш над исходным местом', () => {
  assert.equal(secondShiftConfirmed(0.101, [
    { winner: 0, clear1: 0, clear2: 1 },
    { winner: 0, clear1: 1, clear2: 1 },
  ]), false, 'TDV9013: обе опоры не различают места');
  assert.equal(secondShiftConfirmed(0.101, [
    { winner: 1, clear1: 3, clear2: 0 },
    { winner: 2, clear1: 0, clear2: 3 },
  ]), false, 'противоречивые опоры не доказывают поправку');
  assert.equal(secondShiftConfirmed(0.101, [
    { winner: 0, clear1: 0, clear2: 0 },
    { winner: 1, clear1: 3, clear2: 0 },
  ]), true, 'явный выигрыш хотя бы на одной опоре без проигрыша другим');
  assert.equal(secondShiftConfirmed(0, [{ winner: 0, clear1: 0, clear2: 0 }]), true, 'нулевая поправка не требует сравнения одинаковых мест');
});

test('Короткая запись: несколько явных побед принимаются и без порога t-критерия', () => {
  assert.equal(secondShiftConfirmed(-0.418, [{ winner: 0, clear1: 5, clear2: 1 }]), true, 'TDV6338: волна подтверждает улучшение с 459 до 43 мс');
  assert.equal(secondShiftConfirmed(0.101, [{ winner: 0, clear1: 3, clear2: 0 }]), false, 'три окна без статистического выигрыша ещё не доказательство');
  assert.equal(secondShiftConfirmed(0.101, [{ winner: 0, clear1: 4, clear2: 2 }]), false, 'заметная доля противоположных окон запрещает поправку');
});

test('Очная проверка использует место кандидата после уточнения без двойной поправки', () => {
  const shift = secondCandidateShift(105, 100, 2, 1, 3);
  assert.equal(shift, 4, 'сдвиг отсчитывается от уточнённого, а не исходного места');
  assert.equal(100 + 3 + shift!, 105 + 2, 'внутри очной проверки кандидат оказывается ровно там, где предложил второй проход');
  assert.equal(secondCandidateShift(105, 100, 2, 1, undefined), 6, 'без уточнённого места остаётся исходное');
  assert.equal(secondCandidateShift(105, 100, 2, undefined, undefined), null, 'без независимого места кандидат нельзя проверить');
});

test('Кандидат на независимом месте не меняет опоры для соседей', () => {
  assert.equal(secondCandidateNeedsPlacement(-0.001317), false, 'TDV6313: 1,3 мс не должны менять раскладку TDV6314');
  assert.equal(secondCandidateNeedsPlacement(0.03), false, 'совпадение в пределах согласия оставляет независимый baseline');
  assert.equal(secondCandidateNeedsPlacement(-0.402577), true, 'TDV6338: доказанный новый пик нужно поставить');
});
