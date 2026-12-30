import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allIssues, filterIssues, type IssueFilters } from '../src/renderer/issueFilters.ts';
import type { Issue } from '../src/core/types.ts';

const cameras = new Map([['a', 'Сцена'], ['b', 'Зал']]);
const clips = new Map([['k', 'C0024.MP4'], ['t', 'Тест.wav']]);
const issues: Issue[] = [
  { id: '1', severity: 'error', cameraId: null, title: 'Нет звука', actions: [] },
  { id: '2', severity: 'warning', cameraId: 'a', title: 'Проверить', recheckClipId: 'k', actions: [] },
  { id: '3', severity: 'info', cameraId: 'a', title: 'Сверено', details: 'Надёжное совпадение', actions: [{ kind: 'show-clip', clipId: 'k' }] },
  { id: '4', severity: 'warning', cameraId: 'b', title: 'Проверить', actions: [{ kind: 'exclude-clips', cameraId: 'b', clipIds: ['t'] }] },
];
const find = (patch: Partial<IssueFilters>) => filterIssues(issues, { ...allIssues, ...patch }, cameras, clips);

test('Поиск замечания по имени клипа из действия, названию камеры или пояснению', () => {
  for (const query of ['  c0024.mp4 ', 'СЦЕНА']) {
    assert.deepEqual(find({ query }).visible, issues.slice(1, 3));
  }
  assert.deepEqual(find({ query: 'надежное' }).visible, [issues[2]]);
  assert.deepEqual(find({ query: 'тест.wav' }).visible, [issues[3]]);
  assert.deepEqual(find({ query: '   ' }).visible, issues);
});

test('Отбор по камере и важности сохраняет исходные действия и счётчики', () => {
  const { visible, count } = find({ source: 'a', severity: 'recheck' });
  assert.equal(visible.length, 1);
  assert.equal(visible[0], issues[1]);
  assert.deepEqual(count, { all: 2, warning: 1, error: 0, info: 1, recheck: 1 });
  assert.deepEqual(find({ source: 'general' }).visible, [issues[0]]);
  assert.deepEqual(find({ source: 'b', query: 'C0024' }).visible, []);
  assert.deepEqual(find({ severity: 'warning' }).visible, [issues[1], issues[3]]);
  assert.equal(find({}).visible.length, 4);
});
