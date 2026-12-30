import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

function resolveMacDeploymentTarget() {
  const envTarget = process.env.MACOSX_DEPLOYMENT_TARGET?.trim();
  if (envTarget) return envTarget;
  try {
    const tauriConfPath = path.join(root, 'src-tauri', 'tauri.conf.json');
    const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'));
    const minSys = tauriConf?.bundle?.macOS?.minimumSystemVersion;
    if (typeof minSys === 'string' && minSys.trim()) return minSys.trim();
  } catch {
    // Fall back to the CoreAudio Process Tap baseline.
  }
  return '14.2';
}

function resolveMacSwiftArch() {
  const envArch = process.env.NATIVE_ARCH?.trim();
  if (envArch === 'arm64' || envArch === 'aarch64') return 'arm64';
  if (envArch === 'x64' || envArch === 'x86_64') return 'x86_64';
  return process.arch === 'x64' ? 'x86_64' : 'arm64';
}

if (process.platform === 'darwin') {
  const outDir = path.join(root, 'native', 'bin');
  fs.mkdirSync(outDir, { recursive: true });

  const minMacOs = resolveMacDeploymentTarget();
  const swiftArch = resolveMacSwiftArch();
  const swiftTarget = `${swiftArch}-apple-macosx${minMacOs}`;
  console.log(`[build-native] Target: ${swiftTarget}`);

  const audioSrc = path.join(root, 'native', 'macos', 'coreaudio_tap.swift');
  const audioOut = path.join(outDir, 'coreaudio_tap');
  console.log('[build-native] Compiling macOS CoreAudio Process Tap helper...');
  execFileSync(
    'swiftc',
    [
      '-O',
      '-parse-as-library',
      '-target',
      swiftTarget,
      '-framework',
      'CoreAudio',
      '-framework',
      'AudioToolbox',
      '-framework',
      'AppKit',
      '-framework',
      'Foundation',
      audioSrc,
      '-o',
      audioOut,
    ],
    { stdio: 'inherit' }
  );
  console.log(`[build-native] Built ${audioOut}`);

  const videoSrc = path.join(root, 'native', 'macos', 'window_capture.swift');
  const videoOut = path.join(outDir, 'window_capture');
  console.log('[build-native] Compiling macOS ScreenCaptureKit cursor-free video helper...');
  execFileSync(
    'swiftc',
    [
      '-O',
      '-parse-as-library',
      '-target',
      swiftTarget,
      '-framework',
      'AppKit',
      '-framework',
      'ScreenCaptureKit',
      '-framework',
      'VideoToolbox',
      '-framework',
      'CoreMedia',
      '-framework',
      'CoreVideo',
      '-framework',
      'CoreGraphics',
      '-framework',
      'Foundation',
      videoSrc,
      '-o',
      videoOut,
    ],
    { stdio: 'inherit' }
  );
  console.log(`[build-native] Built ${videoOut}`);
} else if (process.platform === 'win32') {
  console.log('[build-native] Building Windows WASAPI Process Loopback helper via CMake...');
  execSync(
    'cmake -S native/windows -B native/windows/build && cmake --build native/windows/build --config Release',
    { cwd: root, stdio: 'inherit' }
  );
} else {
  console.log(`[build-native] No native tap binary for platform ${process.platform}; skipping.`);
}
