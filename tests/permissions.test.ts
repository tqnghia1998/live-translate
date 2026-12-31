import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isScreenRecordingPermissionError } from '../src/ui/mediaController';

const ROOT = resolve(__dirname, '..');

describe('macOS Permissions section & TCC handling', () => {
  it('detects Apple ScreenCaptureKit TCC decline error messages', () => {
    expect(
      isScreenRecordingPermissionError(
        'The user declined TCCs for application, window, display capture.'
      )
    ).toBe(true);
    expect(isScreenRecordingPermissionError('SCStreamError userDeclined (-3801)')).toBe(true);
    expect(isScreenRecordingPermissionError('Screen Recording permission is required')).toBe(true);
    expect(isScreenRecordingPermissionError('Window closed unexpectedly')).toBe(false);
    expect(isScreenRecordingPermissionError('Timed out waiting for encoder')).toBe(false);
  });

  it('renders a Permissions section with Grant controls and window-focus refresh in SettingsDialog', () => {
    const settingsSrc = readFileSync(
      resolve(ROOT, 'src/ui/components/SettingsDialog.tsx'),
      'utf8'
    );
    expect(settingsSrc).toContain('System Audio Recording');
    expect(settingsSrc).toContain('Screen Recording');
    expect(settingsSrc).toContain('controller.refreshPermissions()');
    expect(settingsSrc).toContain('controller.requestPermission(kind)');
    expect(settingsSrc).toContain("window.addEventListener('focus', handleFocus)");
    expect(settingsSrc).toContain("<span>{busy ? 'Requesting…' : 'Grant'}</span>");
    expect(settingsSrc).toContain('<span>Granted</span>');
  });

  it('wires permission IPC commands across Tauri Rust backend and frontend bridge', () => {
    const libSrc = readFileSync(resolve(ROOT, 'src-tauri/src/lib.rs'), 'utf8');
    const commandsSrc = readFileSync(resolve(ROOT, 'src-tauri/src/commands.rs'), 'utf8');
    const bridgeSrc = readFileSync(resolve(ROOT, 'src/ui/tauriBridge.ts'), 'utf8');

    for (const cmd of ['get_permissions', 'request_permission', 'open_permission_settings']) {
      expect(libSrc).toContain(`commands::${cmd}`);
      expect(commandsSrc).toContain(`pub async fn ${cmd}`);
      expect(bridgeSrc).toContain(`'${cmd}'`);
    }
  });

  it('replaces raw TCC Stage errors with a friendly message and Grant Permission CTA', () => {
    const controllerSrc = readFileSync(resolve(ROOT, 'src/ui/mediaController.ts'), 'utf8');
    const stageSrc = readFileSync(resolve(ROOT, 'src/ui/components/Stage.tsx'), 'utf8');

    expect(controllerSrc).toContain('if (isScreenRecordingPermissionError(errText))');
    expect(controllerSrc).toContain(
      'Screen Recording permission is required for synced video. Translation audio is still running.'
    );
    expect(stageSrc).toContain('Grant Permission');
    expect(stageSrc).toContain("controller.requestPermission('screenRecording')");
  });
});
