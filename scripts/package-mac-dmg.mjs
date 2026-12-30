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
const tauriConf = JSON.parse(
  fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')
);
const minMacOs =
  (typeof tauriConf?.bundle?.macOS?.minimumSystemVersion === 'string' &&
    tauriConf.bundle.macOS.minimumSystemVersion.trim()) ||
  '14.2';
const version = pkg.version || '1.0.0';
const releaseDir = path.join(root, 'release');
const dmgName = `Live-Translator-${version}-mac-arm64.dmg`;
const dmgPath = path.join(releaseDir, dmgName);

function compareVersions(a, b) {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function verifyBundledMachOBinaries(bundlePath, maxMinOs) {
  const binaries = [
    path.join(bundlePath, 'Contents', 'MacOS', 'live-translator'),
    path.join(bundlePath, 'Contents', 'Resources', 'native', 'bin', 'coreaudio_tap'),
    path.join(bundlePath, 'Contents', 'Resources', 'native', 'bin', 'window_capture'),
  ];
  for (const binPath of binaries) {
    if (!fs.existsSync(binPath)) {
      throw new Error(`[dist:mac] Expected bundled binary not found: ${binPath}`);
    }
    const otoolOut = execFileSync('otool', ['-l', binPath], { encoding: 'utf8' });
    const minosMatch = otoolOut.match(/cmd LC_BUILD_VERSION[\s\S]*?\bminos\s+([0-9.]+)/);
    if (!minosMatch) {
      throw new Error(`[dist:mac] Could not read LC_BUILD_VERSION minos for ${binPath}`);
    }
    const minos = minosMatch[1];
    if (compareVersions(minos, maxMinOs) > 0) {
      throw new Error(
        `[dist:mac] Binary ${path.basename(binPath)} targets macOS ${minos}, which exceeds minimumSystemVersion ${maxMinOs}.`
      );
    }
    if (otoolOut.includes('libswift_DarwinFoundation')) {
      throw new Error(
        `[dist:mac] Binary ${path.basename(binPath)} links against libswift_DarwinFoundation (breaks older macOS versions).`
      );
    }
    console.log(`[dist:mac] Verified ${path.basename(binPath)} (minos ${minos} <= ${maxMinOs})`);
  }
}

fs.mkdirSync(releaseDir, { recursive: true });

const isNativeArm64 = process.arch === 'arm64';
const tauriBuildCmd = isNativeArm64
  ? 'npx tauri build --bundles app'
  : 'npx tauri build --bundles app --target aarch64-apple-darwin';

const tauriEnv = {
  ...process.env,
  NATIVE_ARCH: 'arm64',
  MACOSX_DEPLOYMENT_TARGET: minMacOs,
};
if (!tauriEnv.APPLE_SIGNING_IDENTITY?.trim()) {
  delete tauriEnv.APPLE_SIGNING_IDENTITY;
}

console.log(`[dist:mac] Building Tauri v2 Live Translator.app (arm64, macOS ${minMacOs}+)...`);
execSync(tauriBuildCmd, {
  cwd: root,
  stdio: 'inherit',
  env: tauriEnv,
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

verifyBundledMachOBinaries(appPath, minMacOs);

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
