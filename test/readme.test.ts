import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Кнопки «Скачать» в README ведут прямо на файлы релиза — при смене версии их нужно обновить.
test('ссылки на скачивание в README — на текущую версию', () => {
  const { version: full } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  // Бета (0.4.0-beta.1) в README не попадает: ссылки ведут на последний выпуск — проверяем только итоговые версии.
  if (full.includes('-')) return;
  const version = full;
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  // TCoder выпускается отдельно от программы: ссылка на него остаётся на релиз, где он менялся в последний раз.
  const links = [...readme.matchAll(/releases\/download\/(v[^/]+)\/([^")\s]+)/g)].filter(([, , file]) => !file.startsWith('TCoder-'));
  // Кнопка macOS до сборки на Mac ведёт на страницу прошлого релиза (docs/release-mac.md) — поэтому файлов может быть два.
  for (const file of [`TimesynCam-Setup-${version}.exe`, `TimesynCam-${version}-win-x64.zip`]) {
    assert.ok(links.some(([, , linkedFile]) => linkedFile === file), `в README нет ссылки на ${file}`);
  }
  for (const [, tag, file] of links) {
    assert.equal(tag, `v${version}`, `ссылка на ${file} ведёт в релиз ${tag}`);
    assert.ok(file.includes(version), `${file}: в имени не версия ${version}`);
  }
});
