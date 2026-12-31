import { execFileSync, spawnSync } from 'node:child_process';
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
const updaterTarballName = `Live-Translator-${version}-mac-arm64.app.tar.gz`;
const updaterTarballPath = path.join(releaseDir, updaterTarballName);
const updaterSigPath = `${updaterTarballPath}.sig`;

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

function resolveSigningConfig(env) {
  const rawKeyPath = env.TAURI_SIGNING_PRIVATE_KEY_PATH?.trim();
  if (rawKeyPath && fs.existsSync(rawKeyPath)) {
    return { mode: 'file', value: rawKeyPath };
  }
  const rawKey = env.TAURI_SIGNING_PRIVATE_KEY?.trim();
  if (!rawKey) return null;
  if (fs.existsSync(rawKey)) {
    return { mode: 'file', value: rawKey };
  }
  // Tauri signer rejects embedded line breaks in inline base64 keys.
  return { mode: 'inline', value: rawKey.replace(/[\r\n]/g, '') };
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

function buildDmgWithFallback(stageDir, outDmgPath, volName) {
  let lastError = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      execFileSync(
        'hdiutil',
        [
          'create',
          '-volname',
          volName,
          '-srcfolder',
          stageDir,
          '-ov',
          '-format',
          'UDZO',
          outDmgPath,
        ],
        { stdio: 'inherit' }
      );
      return;
    } catch (err) {
      lastError = err;
      if (attempt < 4) {
        console.warn(`[dist:mac] hdiutil busy (attempt ${attempt}/4), retrying in 2s...`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
      }
    }
  }

  // Fallback for macOS endpoint security unmount dissent ("Resource busy"):
  // build an offline hybrid image without mounting a writable volume, then compress to UDZO.
  console.warn('[dist:mac] Falling back to offline hdiutil makehybrid + convert...');
  const hybridPath = path.join(os.tmpdir(), `live-translator-hybrid-${process.pid}.iso`);
  try {
    execFileSync(
      'hdiutil',
      ['makehybrid', '-hfs', '-hfs-volume-name', volName, '-o', hybridPath, stageDir],
      { stdio: 'inherit' }
    );
    execFileSync(
      'hdiutil',
      ['convert', hybridPath, '-format', 'UDZO', '-ov', '-o', outDmgPath],
      { stdio: 'inherit' }
    );
  } catch (fallbackErr) {
    throw lastError ?? fallbackErr;
  } finally {
    fs.rmSync(hybridPath, { force: true });
    fs.rmSync(`${hybridPath}.cdr`, { force: true });
  }
}

fs.mkdirSync(releaseDir, { recursive: true });

const isNativeArm64 = process.arch === 'arm64';
const tauriCli = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
const tauriArgs = [
  tauriCli,
  'build',
  '--bundles',
  'app',
  // Updater tarball & signature are created after final verification and codesign below
  // so the updater bundle matches the packaged .dmg byte-for-byte.
  '--config',
  JSON.stringify({ bundle: { createUpdaterArtifacts: false } }),
];
if (!isNativeArm64) {
  tauriArgs.push('--target', 'aarch64-apple-darwin');
}

const tauriEnv = {
  ...process.env,
  NODE_ENV: 'production',
  NATIVE_ARCH: 'arm64',
  MACOSX_DEPLOYMENT_TARGET: minMacOs,
};
if (!tauriEnv.APPLE_SIGNING_IDENTITY?.trim()) {
  delete tauriEnv.APPLE_SIGNING_IDENTITY;
}

console.log(`[dist:mac] Building Tauri v2 Live Translator.app (arm64, macOS ${minMacOs}+)...`);
const buildRes = spawnSync(process.execPath, tauriArgs, {
  cwd: root,
  stdio: 'inherit',
  env: tauriEnv,
});
if (buildRes.error) throw buildRes.error;
if (buildRes.status !== 0) {
  process.exit(buildRes.status ?? 1);
}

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

// Build signed Tauri v2 updater archive (.app.tar.gz + .sig) when signing key is configured.
const signingConfig = resolveSigningConfig(process.env);
if (signingConfig) {
  fs.rmSync(updaterTarballPath, { force: true });
  fs.rmSync(updaterSigPath, { force: true });
  console.log(`[dist:mac] Creating updater archive ${path.relative(root, updaterTarballPath)}...`);
  execFileSync(
    'tar',
    ['-czf', updaterTarballPath, '-C', path.dirname(appPath), path.basename(appPath)],
    {
      stdio: 'inherit',
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    }
  );

  const signArgs = [tauriCli, 'signer', 'sign', '--app-version', version];
  const signEnv = {
    ...process.env,
    // Explicitly default to empty password so `tauri signer sign` never blocks
    // waiting for an interactive password prompt on passwordless CI keys.
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '',
  };
  delete signEnv.TAURI_SIGNING_PRIVATE_KEY;
  delete signEnv.TAURI_SIGNING_PRIVATE_KEY_PATH;
  if (signingConfig.mode === 'file') {
    signArgs.push('--private-key-path', signingConfig.value);
  } else {
    signEnv.TAURI_SIGNING_PRIVATE_KEY = signingConfig.value;
  }
  signArgs.push(updaterTarballPath);

  console.log(`[dist:mac] Signing updater archive for v${version}...`);
  const signRes = spawnSync(process.execPath, signArgs, {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: signEnv,
  });
  if (signRes.error) throw signRes.error;
  if (signRes.status !== 0) {
    process.exit(signRes.status ?? 1);
  }
  if (!fs.existsSync(updaterSigPath)) {
    throw new Error(`[dist:mac] Expected updater signature not found at ${updaterSigPath}`);
  }
  const tarSizeMb = (fs.statSync(updaterTarballPath).size / (1024 * 1024)).toFixed(1);
  console.log(
    `[dist:mac] Updater artifacts ready: ${path.relative(root, updaterTarballPath)} (${tarSizeMb} MB) + .sig`
  );
} else {
  console.log('[dist:mac] TAURI_SIGNING_PRIVATE_KEY not set — skipping signed updater archive.');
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
  buildDmgWithFallback(stageDir, dmgPath, `Live Translator ${version}`);
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}

const stat = fs.statSync(dmgPath);
const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
console.log(`[dist:mac] Ready: ${path.relative(root, dmgPath)} (${sizeMb} MB)`);
