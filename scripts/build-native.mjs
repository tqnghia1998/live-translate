import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

if (process.platform === 'darwin') {
  const outDir = path.join(root, 'native', 'bin');
  fs.mkdirSync(outDir, { recursive: true });

  const audioSrc = path.join(root, 'native', 'macos', 'coreaudio_tap.swift');
  const audioOut = path.join(outDir, 'coreaudio_tap');
  console.log('[build-native] Compiling macOS CoreAudio Process Tap helper...');
  execSync(
    `swiftc -O -parse-as-library -framework CoreAudio -framework AudioToolbox -framework AppKit -framework Foundation "${audioSrc}" -o "${audioOut}"`,
    { stdio: 'inherit' }
  );
  console.log(`[build-native] Built ${audioOut}`);

  const videoSrc = path.join(root, 'native', 'macos', 'window_capture.swift');
  const videoOut = path.join(outDir, 'window_capture');
  console.log('[build-native] Compiling macOS ScreenCaptureKit cursor-free video helper...');
  execSync(
    `swiftc -O -parse-as-library -framework AppKit -framework ScreenCaptureKit -framework VideoToolbox -framework CoreMedia -framework CoreVideo -framework CoreGraphics -framework Foundation "${videoSrc}" -o "${videoOut}"`,
    { stdio: 'inherit' }
  );
  console.log(`[build-native] Built ${videoOut}`);

  const appleTtsSrc = path.join(root, 'native', 'macos', 'apple_tts.swift');
  const appleTtsOut = path.join(outDir, 'apple_tts');
  console.log('[build-native] Compiling macOS Apple AVSpeechSynthesizer TTS helper...');
  execSync(
    `swiftc -O -parse-as-library -framework AVFoundation -framework Foundation "${appleTtsSrc}" -o "${appleTtsOut}"`,
    { stdio: 'inherit' }
  );
  console.log(`[build-native] Built ${appleTtsOut}`);
} else if (process.platform === 'win32') {
  console.log('[build-native] Building Windows WASAPI Process Loopback helper via CMake...');
  execSync(
    'cmake -S native/windows -B native/windows/build && cmake --build native/windows/build --config Release',
    { cwd: root, stdio: 'inherit' }
  );
} else {
  console.log(`[build-native] No native tap binary for platform ${process.platform}; skipping.`);
}
