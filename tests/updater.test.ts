import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildUpdaterManifest,
  buildUpdaterNpmPackage,
  stageUpdaterArtifacts,
} from '../scripts/stage-updater.mjs';

const ROOT = path.resolve(__dirname, '..');

describe('Tauri v2 self-updater configuration and invariants', () => {
  it('configures updater artifacts, pubkey, endpoint, and capability permission', () => {
    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'),
    );
    expect(tauriConf.bundle.createUpdaterArtifacts).toBe(true);
    expect(typeof tauriConf.plugins?.updater?.pubkey).toBe('string');
    expect(tauriConf.plugins.updater.pubkey.length).toBeGreaterThan(40);
    expect(Array.isArray(tauriConf.plugins?.updater?.endpoints)).toBe(true);
    expect(tauriConf.plugins.updater.endpoints.length).toBeGreaterThan(0);

    const capability = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'src-tauri', 'capabilities', 'default.json'), 'utf8'),
    );
    expect(capability.permissions).toContain('updater:default');
  });

  it('runs crash-safe audio cleanup before restarting to install an update', () => {
    const updaterRs = fs.readFileSync(
      path.join(ROOT, 'src-tauri', 'src', 'updater.rs'),
      'utf8',
    );
    expect(updaterRs).toContain('emergency_fail_safe_cleanup');
    expect(updaterRs).toContain('unregister_all');
    expect(updaterRs).toContain('prepare_for_restart(&app)');
    expect(updaterRs).toContain('LIVE_TRANSLATOR_UPDATE_URL');
    expect(updaterRs).toContain('desktop:update-state');
  });

  it('wires TopBar update-ready dot and SettingsDialog Updates tab in spacious side-nav layout', () => {
    const topBarSrc = fs.readFileSync(
      path.join(ROOT, 'src', 'ui', 'components', 'TopBar.tsx'),
      'utf8',
    );
    const settingsSrc = fs.readFileSync(
      path.join(ROOT, 'src', 'ui', 'components', 'SettingsDialog.tsx'),
      'utf8',
    );
    expect(topBarSrc).toContain('useDesktopUpdateState');
    expect(topBarSrc).toContain('update-ready-dot');
    expect(topBarSrc).toContain("onOpenSettings(showUpdateReadyDot ? 'updates' : 'engine')");
    expect(settingsSrc).toContain('DesktopUpdateSection');
    expect(settingsSrc).toContain('<Tabs.Trigger value="updates"');
    expect(settingsSrc).toContain('<Tabs.Content value="updates">');
    expect(settingsSrc).toContain('maxWidth="960px"');
    expect(settingsSrc).toContain('orientation="vertical"');
  });
});

describe('stage-updater.mjs', () => {
  it('builds a valid Tauri v2 updater manifest for GitHub Releases', () => {
    const manifest = buildUpdaterManifest({
      version: '1.2.0',
      tarballName: 'Live-Translator-1.2.0-mac-arm64.app.tar.gz',
      signature: '  dW50cnVzdGVkLXNpZw==\n',
      baseUrl: 'https://github.com/example/live-translate/releases/download/v1.2.0/',
      notes: 'Live Translator v1.2.0',
      pubDate: '2026-12-31T00:00:00.000Z',
    });

    expect(manifest).toEqual({
      version: '1.2.0',
      notes: 'Live Translator v1.2.0',
      pub_date: '2026-12-31T00:00:00.000Z',
      platforms: {
        'darwin-aarch64': {
          signature: 'dW50cnVzdGVkLXNpZw==',
          url: 'https://github.com/example/live-translate/releases/download/v1.2.0/Live-Translator-1.2.0-mac-arm64.app.tar.gz',
        },
      },
    });
  });

  it('assigns latest vs beta dist-tag for npm-hosted updater feeds', () => {
    const stablePkg = buildUpdaterNpmPackage({
      packageName: '@example/live-translator',
      version: '1.2.0',
      tarballName: 'Live-Translator-1.2.0-mac-arm64.app.tar.gz',
      registryUrl: 'https://registry.example.com/',
    });
    expect(stablePkg.publishConfig.tag).toBe('latest');
    expect(stablePkg.files).toEqual([
      'updater.json',
      'Live-Translator-1.2.0-mac-arm64.app.tar.gz',
      'Live-Translator-1.2.0-mac-arm64.app.tar.gz.sig',
    ]);

    const betaPkg = buildUpdaterNpmPackage({
      packageName: '@example/live-translator',
      version: '1.2.0-beta.1',
      tarballName: 'Live-Translator-1.2.0-beta.1-mac-arm64.app.tar.gz',
      registryUrl: 'https://registry.example.com/',
    });
    expect(betaPkg.publishConfig.tag).toBe('beta');
  });

  it('stages tarball, signature, updater.json, and optional package.json into outDir', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-stage-updater-'));
    try {
      const tarballPath = path.join(tmpDir, 'Live-Translator-1.2.0-mac-arm64.app.tar.gz');
      const sigPath = `${tarballPath}.sig`;
      const outDir = path.join(tmpDir, 'updater-dist');
      fs.writeFileSync(tarballPath, 'fake-tarball-bytes');
      fs.writeFileSync(sigPath, 'fake-signature-base64\n');

      stageUpdaterArtifacts({
        tarballPath,
        sigPath,
        baseUrl: 'https://cdn.example.com/@example/live-translator@1.2.0',
        outDir,
        version: '1.2.0',
        npmPackage: '@example/live-translator',
        npmRegistry: 'https://registry.example.com/',
        pubDate: '2026-12-31T00:00:00.000Z',
      });

      const stagedManifest = JSON.parse(
        fs.readFileSync(path.join(outDir, 'updater.json'), 'utf8'),
      );
      expect(stagedManifest.version).toBe('1.2.0');
      expect(stagedManifest.platforms['darwin-aarch64'].signature).toBe('fake-signature-base64');
      expect(stagedManifest.platforms['darwin-aarch64'].url).toBe(
        'https://cdn.example.com/@example/live-translator@1.2.0/Live-Translator-1.2.0-mac-arm64.app.tar.gz',
      );
      expect(fs.existsSync(path.join(outDir, 'Live-Translator-1.2.0-mac-arm64.app.tar.gz'))).toBe(true);
      expect(fs.existsSync(path.join(outDir, 'Live-Translator-1.2.0-mac-arm64.app.tar.gz.sig'))).toBe(true);

      const stagedPkg = JSON.parse(
        fs.readFileSync(path.join(outDir, 'package.json'), 'utf8'),
      );
      expect(stagedPkg.name).toBe('@example/live-translator');
      expect(stagedPkg.publishConfig.tag).toBe('latest');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
