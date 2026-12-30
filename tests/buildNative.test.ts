import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');

function compareVersions(a: string, b: string): number {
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

describe('macOS native helper deployment target', () => {
  it('passes an explicit -target matching tauri.conf.json minimumSystemVersion in build-native.mjs', () => {
    const buildNative = fs.readFileSync(path.join(ROOT, 'scripts', 'build-native.mjs'), 'utf8');
    const packageDmg = fs.readFileSync(path.join(ROOT, 'scripts', 'package-mac-dmg.mjs'), 'utf8');
    expect(buildNative).toContain('minimumSystemVersion');
    expect(buildNative).toContain("'-target'");
    expect(buildNative).toContain('-apple-macosx');
    expect(packageDmg).toContain('verifyBundledMachOBinaries');
    expect(packageDmg).toContain('libswift_DarwinFoundation');
  });

  it('compiles macOS native helpers with minos <= minimumSystemVersion and no DarwinFoundation dylibs', () => {
    if (process.platform !== 'darwin') return;

    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8')
    );
    const minMacOs: string = tauriConf.bundle.macOS.minimumSystemVersion;

    for (const binName of ['coreaudio_tap', 'window_capture']) {
      const binPath = path.join(ROOT, 'native', 'bin', binName);
      if (!fs.existsSync(binPath)) continue;
      const otoolOut = execFileSync('otool', ['-l', binPath], { encoding: 'utf8' });
      const minosMatch = otoolOut.match(/cmd LC_BUILD_VERSION[\s\S]*?\bminos\s+([0-9.]+)/);
      expect(minosMatch, `${binName} should have LC_BUILD_VERSION minos`).not.toBeNull();
      const minos = minosMatch![1];
      expect(
        compareVersions(minos, minMacOs),
        `${binName} minos (${minos}) must be <= minimumSystemVersion (${minMacOs})`
      ).toBeLessThanOrEqual(0);
      expect(otoolOut).not.toContain('libswift_DarwinFoundation');
    }
  });
});
