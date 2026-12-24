import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const outDir = path.join(rootDir, 'dist-electron');
fs.mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [path.join(rootDir, 'electron/main.ts')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: path.join(outDir, 'main.cjs'),
  external: ['electron', 'playwright-core', 'pdfjs-dist'],
  sourcemap: true,
});

await build({
  entryPoints: [path.join(rootDir, 'electron/preload.ts')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: path.join(outDir, 'preload.cjs'),
  external: ['electron'],
  sourcemap: true,
});

console.log('✓ Electron main & preload built to dist-electron/');
