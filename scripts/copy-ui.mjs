import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');
const srcUi = path.join(root, 'src', 'ui');
const distUi = path.join(root, 'dist', 'ui');
const rendererTmpUi = path.join(root, 'dist', '.renderer-tmp', 'ui');

fs.mkdirSync(distUi, { recursive: true });

for (const file of fs.readdirSync(srcUi)) {
  if (file.endsWith('.html') || file.endsWith('.css') || file.endsWith('.js')) {
    fs.copyFileSync(path.join(srcUi, file), path.join(distUi, file));
  }
}

if (fs.existsSync(rendererTmpUi)) {
  for (const file of fs.readdirSync(rendererTmpUi)) {
    fs.copyFileSync(path.join(rendererTmpUi, file), path.join(distUi, file));
  }
  fs.rmSync(path.join(root, 'dist', '.renderer-tmp'), { recursive: true, force: true });
}

console.log('[copy-ui] Copied UI static assets & renderer bundle to dist/ui');
