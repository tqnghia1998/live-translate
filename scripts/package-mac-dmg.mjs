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
const dmgName = `Live-Translator-${version}-mac-arm64.dmg`;
const dmgPath = path.join(releaseDir, dmgName);

fs.mkdirSync(releaseDir, { recursive: true });

const isNativeArm64 = process.arch === 'arm64';
const tauriBuildCmd = isNativeArm64
  ? 'npx tauri build --bundles app'
  : 'npx tauri build --bundles app --target aarch64-apple-darwin';

console.log('[dist:mac] Building Tauri v2 Live Translator.app (arm64)...');
execSync(tauriBuildCmd, {
  cwd: root,
  stdio: 'inherit',
});

const appPath = isNativeArm64
  ? path.join(root, 'src-tauri', 'target', 'release', 'bundle', 'macos', 'Live Translator.app')
  : path.join(
      root,
      'src-tauri',
      'target',
      'aarch64-apple-darwin',
      'release',
      'bundle',
      'macos',
      'Live Translator.app'
    );

if (!fs.existsSync(appPath)) {
  console.error(`[dist:mac] Expected Tauri app bundle not found at ${appPath}`);
  process.exit(1);
}

// Verify local.json was NOT bundled inside the app resources
const leakedKey = path.join(
  appPath,
  'Contents',
  'Resources',
  'extensions',
  'youtube-player',
  'local.json'
);
if (fs.existsSync(leakedKey)) {
  fs.rmSync(leakedKey, { force: true });
}

// Apple Silicon requires at least an ad-hoc signature when no Developer ID identity is provided.
if (!process.env.APPLE_SIGNING_IDENTITY?.trim()) {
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
  let created = false;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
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
      created = true;
      break;
    } catch (err) {
      if (attempt === 4) throw err;
      console.warn(`[dist:mac] hdiutil busy (attempt ${attempt}/4), retrying in 2s...`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
  }
  if (!created) {
    throw new Error('Failed to create DMG.');
  }
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}

const stat = fs.statSync(dmgPath);
const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
console.log(`[dist:mac] Ready: ${path.relative(root, dmgPath)} (${sizeMb} MB)`);
