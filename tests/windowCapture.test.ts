import { describe, expect, it, vi } from 'vitest';
import {
  listAppWindows,
  NativeWindowCapture,
  resolveWindowCaptureBinaryPath,
} from '../src/video/windowCapture';

describe('NativeWindowCapture', () => {
  it('starts idle and requires an explicit window ID when strict locking is enabled', async () => {
    const capture = new NativeWindowCapture();
    expect(capture.isCapturing()).toBe(false);
    await expect(capture.stopCapture()).resolves.toBeUndefined();
    await expect(capture.startCapture(process.pid, { requireWindow: true }))
      .rejects.toThrow('explicit window ID');
    expect(capture.isCapturing()).toBe(false);
  });

  it.skipIf(!resolveWindowCaptureBinaryPath())('lists no windows and rejects capture for a non-GUI process', async () => {
    expect(await listAppWindows(process.pid)).toEqual([]);
    const capture = new NativeWindowCapture();
    await expect(capture.startCapture(process.pid)).rejects.toThrow();
    await vi.waitFor(() => expect(capture.isCapturing()).toBe(false));
  });
});
