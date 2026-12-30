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

const isDev = process.argv.includes('--dev') || process.env.TAURI_ENV_DEBUG === 'true';

// Clean stale assets (e.g. legacy stylesheets or old sourcemaps) before building
fs.rmSync(distUi, { recursive: true, force: true });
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

const commonBuildOptions = {
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['safari17', 'chrome120'],
  sourcemap: isDev,
  minify: !isDev,
  loader: {
    '.woff': 'dataurl',
    '.woff2': 'dataurl',
    '.svg': 'dataurl',
  },
  define: {
    'process.env.NODE_ENV': '"production"',
  },
};

// Bundle main renderer (React + Radix Themes) and lightweight Sticky overlay (zero Radix CSS/JS) in parallel
await Promise.all([
  esbuild.build({
    ...commonBuildOptions,
    entryPoints: [path.join(srcUi, 'main.tsx')],
    outfile: path.join(distUi, 'renderer.js'),
  }),
  esbuild.build({
    ...commonBuildOptions,
    entryPoints: [path.join(srcUi, 'stickyMain.tsx')],
    outfile: path.join(distUi, 'sticky.js'),
  }),
]);

console.log(
  `[copy-ui] Bundled UI (minify=${!isDev}, sourcemap=${isDev}) + lightweight sticky overlay to dist/ui`
);
