/**
 * 编译 Electron 主进程：把 desktop/main.ts 与内嵌的 Express 服务/代理打包为单个 CJS 文件。
 * 仅 electron 保持外部依赖，因此打包后的桌面应用不需要携带 node_modules。
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const outfile = path.join(root, 'dist-desktop', 'main.cjs');

fs.mkdirSync(path.dirname(outfile), { recursive: true });
const result = await build({
  entryPoints: [path.join(root, 'desktop', 'main.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  sourcemap: false,
  logLevel: 'warning',
  metafile: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  logOverride: { 'empty-import-meta': 'silent' }
});
const bytes = fs.statSync(outfile).size;
const inputCount = Object.keys(result.metafile?.inputs ?? {}).length;
console.log(`desktop main bundled: dist-desktop/main.cjs (${(bytes / 1024).toFixed(1)} KB, ${inputCount} inputs)`);
