import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

if (process.platform !== 'darwin') {
  console.error('[dist:mac] macOS .dmg packaging must be run on macOS.');
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version || '1.0.0';
const releaseDir = path.join(root, 'release');
const appPath = path.join(releaseDir, 'mac-arm64', 'Live Translator.app');
const dmgName = `Live-Translator-${version}-mac-arm64.dmg`;
const dmgPath = path.join(releaseDir, dmgName);

const env = { ...process.env };
if (!env.CSC_LINK?.trim()) {
  delete env.CSC_LINK;
  delete env.CSC_KEY_PASSWORD;
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
}

console.log('[dist:mac] Packaging Live Translator.app (arm64)...');
execSync('npx electron-builder --mac dir --arm64 --publish never', { cwd: root, env, stdio: 'inherit' });

if (!fs.existsSync(appPath)) {
  console.error(`[dist:mac] Expected app bundle not found at ${appPath}`);
  process.exit(1);
}

// Apple Silicon requires at least an ad-hoc signature when no Developer ID cert is provided.
if (!env.CSC_LINK) {
  console.log('[dist:mac] Applying ad-hoc signature for Apple Silicon...');
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
}

// Create a compressed UDZO .dmg directly from a staging folder (avoids mounting a writable volume).
const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-translator-dmg-'));
try {
  const stagedApp = path.join(stageDir, 'Live Translator.app');
  execFileSync('cp', ['-R', appPath, stagedApp], { stdio: 'inherit' });
  fs.symlinkSync('/Applications', path.join(stageDir, 'Applications'));

  if (fs.existsSync(dmgPath)) {
    fs.unlinkSync(dmgPath);
  }

  console.log(`[dist:mac] Building ${path.relative(root, dmgPath)}...`);
  execFileSync(
    'hdiutil',
    [
      'create',
      '-volname',
      `Live Translator ${version}`,
      '-srcfolder',
      stageDir,
      '-ov',
      '-format',
      'UDZO',
      dmgPath,
    ],
    { stdio: 'inherit' }
  );
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}

const stat = fs.statSync(dmgPath);
const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
console.log(`[dist:mac] Ready: ${path.relative(root, dmgPath)} (${sizeMb} MB)`);
