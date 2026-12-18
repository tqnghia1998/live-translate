import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface AppInfo {
  pid: number;
  name: string;
  bundleId: string;
  windowTitle?: string;
  isProducingAudio: boolean;
  isMuted?: boolean;
  audioChildPids: number[];
  windowIds: number[];
  iconDataUrl?: string | null;
}

export function resolveNativeBinaryPath(): string {
  const projectRoot = path.resolve(__dirname, '..', '..');
  if (process.platform === 'darwin') {
    return path.join(projectRoot, 'native', 'bin', 'coreaudio_tap');
  }
  if (process.platform === 'win32') {
    return path.join(projectRoot, 'native', 'bin', 'wasapi_loopback.exe');
  }
  throw new Error(`Unsupported platform for native per-app audio tap: ${process.platform}`);
}

export function isNativeBinaryAvailable(): boolean {
  try {
    const binPath = resolveNativeBinaryPath();
    return fs.existsSync(binPath);
  } catch {
    return false;
  }
}

export async function listAudioApps(options?: { includeIcons?: boolean }): Promise<AppInfo[]> {
  const binPath = resolveNativeBinaryPath();
  if (!fs.existsSync(binPath)) {
    throw new Error(
      `Native audio helper not found at ${binPath}. Run "npm run build" to compile it.`
    );
  }

  const args = ['--list-apps'];
  if (options?.includeIcons === false && process.platform === 'darwin') {
    args.push('--no-icons');
  }

  const { stdout } = await execFileAsync(binPath, args, {
    timeout: 8000,
    maxBuffer: 10 * 1024 * 1024,
  });

  const parsed = JSON.parse(stdout.trim() || '[]') as AppInfo[];
  return parsed.map((app) => ({
    pid: Number(app.pid),
    name: String(app.name || `PID ${app.pid}`),
    bundleId: String(app.bundleId || ''),
    windowTitle: app.windowTitle ? String(app.windowTitle) : undefined,
    isProducingAudio: Boolean(app.isProducingAudio),
    isMuted: typeof app.isMuted === 'boolean' ? app.isMuted : undefined,
    audioChildPids: Array.isArray(app.audioChildPids)
      ? app.audioChildPids.map(Number)
      : [Number(app.pid)],
    windowIds: Array.isArray(app.windowIds) ? app.windowIds.map(Number) : [],
    iconDataUrl: app.iconDataUrl ?? null,
  }));
}
