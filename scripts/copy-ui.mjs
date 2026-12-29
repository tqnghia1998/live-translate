import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');
const srcUi = path.join(root, 'src', 'ui');
const distUi = path.join(root, 'dist', 'ui');
const rendererTmpUi = path.join(root, 'dist', '.renderer-tmp', 'ui');

fs.mkdirSync(distUi, { recursive: true });

// Copy static HTML and AudioWorklet scripts (keep CSP-compliant local assets)
for (const file of fs.readdirSync(srcUi)) {
  if (file.endsWith('.html') || file.endsWith('.js')) {
    fs.copyFileSync(path.join(srcUi, file), path.join(distUi, file));
  }
}

// Keep standalone lipSyncMath.js in dist/ui for scripts/e2e-youtube.mjs
if (fs.existsSync(rendererTmpUi)) {
  for (const name of ['lipSyncMath.js', 'lipSyncMath.js.map']) {
    const srcPath = path.join(rendererTmpUi, name);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(distUi, name));
    }
  }
  fs.rmSync(path.join(root, 'dist', '.renderer-tmp'), { recursive: true, force: true });
}

// Bundle React + Radix Themes renderer into dist/ui/renderer.js + dist/ui/renderer.css
await esbuild.build({
  entryPoints: [path.join(srcUi, 'main.tsx')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['safari17', 'chrome120'],
  sourcemap: true,
  minify: false,
  outfile: path.join(distUi, 'renderer.js'),
  loader: {
    '.woff': 'dataurl',
    '.woff2': 'dataurl',
    '.svg': 'dataurl',
  },
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

console.log('[copy-ui] Bundled Radix Themes UI & copied static assets to dist/ui');
