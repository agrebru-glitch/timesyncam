// Сборка: интерфейс через Vite, main и preload через esbuild.
import { build as viteBuild } from 'vite';
import { build as esbuild } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export async function buildElectron() {
  // Не включаем путь к общему каталогу зависимостей в имена модулей сборки.
  const common = { bundle: true, preserveSymlinks: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], sourcemap: true, logLevel: 'warning' };
  await esbuild({ ...common, entryPoints: ['src/main/main.ts'], outfile: 'dist/main/main.cjs' });
  if (process.platform === 'win32') {
    const csc = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    execFileSync(csc, ['/nologo', '/optimize+', '/out:' + join('dist', 'main', 'volume-info.exe'), join('scripts', 'VolumeInfo.cs')],
      { windowsHide: true, stdio: 'inherit' });
  }
  await esbuild({ ...common, entryPoints: ['src/preload/preload.ts'], outfile: 'dist/preload/preload.cjs' });
  // Сверка по звуку — в отдельном потоке (src/main/syncWorker.ts).
  await esbuild({ ...common, entryPoints: ['src/main/syncWorker.ts'], outfile: 'dist/main/syncWorker.cjs' });
  // Значок окна и панели задач — тот же, что у установщика.
  await mkdir('dist', { recursive: true });
  await copyFile('build/icon.png', 'dist/icon.png');
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` || process.argv[1].endsWith('build.mjs')) {
  await viteBuild({ configFile: 'vite.config.mts', logLevel: 'warn' });
  await buildElectron();
  console.log('Сборка готова: dist/');
}
