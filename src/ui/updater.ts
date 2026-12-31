import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useEffect, useState } from 'react';
import { isTauriRuntime } from './tauriBridge';

export interface DesktopUpdateInfo {
  available: boolean;
  version?: string;
  body?: string;
}

export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'not-available'
  | 'error';

export interface DesktopUpdateState {
  status: DesktopUpdateStatus;
  version?: string;
  body?: string;
  progressPercent?: number;
  errorMessage?: string;
}

export interface DesktopUpdateInstallResult {
  mode: 'auto-restart';
}

export const DEFAULT_DESKTOP_UPDATE_STATE: DesktopUpdateState = {
  status: 'idle',
};

export async function getAppVersion(): Promise<string> {
  if (!isTauriRuntime()) return '';
  try {
    return await invoke<string>('get_app_version');
  } catch {
    return '';
  }
}

export async function getDesktopUpdateState(): Promise<DesktopUpdateState> {
  if (!isTauriRuntime()) return DEFAULT_DESKTOP_UPDATE_STATE;
  try {
    const state = await invoke<DesktopUpdateState>('get_update_state');
    return state?.status ? state : DEFAULT_DESKTOP_UPDATE_STATE;
  } catch {
    return DEFAULT_DESKTOP_UPDATE_STATE;
  }
}

export async function checkDesktopForUpdates(): Promise<DesktopUpdateInfo> {
  if (!isTauriRuntime()) return { available: false };
  return invoke<DesktopUpdateInfo>('check_for_updates');
}

export async function installDesktopUpdate(): Promise<DesktopUpdateInstallResult> {
  if (isTauriRuntime()) {
    await invoke<void>('download_and_install_update');
  }
  return { mode: 'auto-restart' };
}

export function onDesktopUpdateState(
  listener: (state: DesktopUpdateState) => void,
): () => void {
  if (!isTauriRuntime()) return () => {};
  let active = true;
  let unlisten: (() => void) | null = null;
  void listen<DesktopUpdateState>('desktop:update-state', (event) => {
    if (active && event.payload?.status) {
      listener(event.payload);
    }
  })
    .then((fn) => {
      if (!active) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => {});

  return () => {
    active = false;
    unlisten?.();
    unlisten = null;
  };
}

export function useDesktopUpdateState(): DesktopUpdateState {
  const [updateState, setUpdateState] = useState<DesktopUpdateState>(
    DEFAULT_DESKTOP_UPDATE_STATE,
  );

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    const dispose = onDesktopUpdateState((next) => {
      if (active) setUpdateState(next);
    });

    void getDesktopUpdateState().then((initial) => {
      if (active) setUpdateState(initial);
    });

    return () => {
      active = false;
      dispose();
    };
  }, []);

  return updateState;
}
