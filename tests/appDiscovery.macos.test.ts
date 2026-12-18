import { describe, expect, it } from 'vitest';
import { isNativeBinaryAvailable, listAudioApps } from '../src/audio/appDiscovery';

describe('Native App Discovery (macOS CoreAudio)', () => {
  const runIfMac = process.platform === 'darwin' && isNativeBinaryAvailable() ? it : it.skip;

  runIfMac('discovers running GUI applications and resolves child audio PIDs', async () => {
    const apps = await listAudioApps({ includeIcons: false });
    expect(Array.isArray(apps)).toBe(true);
    expect(apps.length).toBeGreaterThan(0);

    for (const app of apps) {
      expect(typeof app.pid).toBe('number');
      expect(app.pid).toBeGreaterThan(0);
      expect(typeof app.name).toBe('string');
      expect(app.name.length).toBeGreaterThan(0);
      expect(typeof app.isProducingAudio).toBe('boolean');
      expect(Array.isArray(app.audioChildPids)).toBe(true);
    }
  });
});
