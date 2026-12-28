import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { YoutubeCapture } from '../src/video/youtubeCapture';

const limits = { fps: 60, maxWidth: 3840, maxHeight: 2160 };
const capture = new YoutubeCapture(0);
const key = Buffer.alloc(32, 7);
const extensionOrigin = `chrome-extension://${'a'.repeat(32)}`;

function url(port: number, nonce: string, browser?: 'chrome' | 'edge') {
  return `ws://127.0.0.1:${port}/youtube/${nonce}${browser ? `/${browser}` : ''}`;
}

async function handshake(port: number, browser?: 'chrome' | 'edge') {
  const nonce = randomBytes(16).toString('hex');
  const socket = new WebSocket(url(port, nonce, browser), { origin: extensionOrigin });
  const [hello] = await once(socket, 'message');
  const challenge = JSON.parse(hello.toString());
  const proof = (role: string) => createHmac('sha256', key)
    .update(`live-translator/youtube/v1/${role}/${nonce}/${challenge.nonce}`).digest('hex');
  expect(challenge.proof).toBe(proof('desktop'));
  return { socket, proof: proof('extension') };
}

async function connect(port: number, browser?: 'chrome' | 'edge') {
  const { socket, proof } = await handshake(port, browser);
  socket.send(proof);
  const [message] = await once(socket, 'message');
  expect(JSON.parse(message.toString())).toEqual(limits);
  return socket;
}

function frame(timestamp: number, key = true, ms = Date.now()) {
  const bytes = Buffer.from([0, 0, 0, 1, key ? 0x65 : 0x41]);
  const header = Buffer.alloc(21);
  header.writeUInt32LE(bytes.length);
  header.writeBigUInt64LE(BigInt(timestamp), 4);
  header.writeBigUInt64LE(BigInt(ms), 12);
  header[20] = Number(key);
  return Buffer.concat([header, bytes]);
}

afterEach(() => capture.stop());

describe('YouTube video connection', () => {
  it('rejects websites and extension clients without a fresh credential proof', async () => {
    const status = vi.fn();
    const onFrame = vi.fn();
    const port = await capture.start(key, limits, onFrame, status);
    const address = url(port, '0'.repeat(32));
    const untrusted = new WebSocket(address, { origin: 'https://www.youtube.com' });
    await expect(once(untrusted, 'open')).rejects.toThrow('401');
    await expect(once(new WebSocket(address), 'open')).rejects.toThrow('401');
    const invalidPath = new WebSocket(`${address}0`, { origin: extensionOrigin });
    await expect(once(invalidPath, 'open')).rejects.toThrow('401');

    const previous = await handshake(port);
    previous.socket.close();
    await once(previous.socket, 'close');
    const replay = await handshake(port);
    replay.socket.send(previous.proof);
    expect((await once(replay.socket, 'close'))[0]).toBe(1008);
    const premature = await handshake(port);
    premature.socket.send(frame(1));
    expect((await once(premature.socket, 'close'))[0]).toBe(1008);
    expect(status).not.toHaveBeenCalled();
    expect(onFrame).not.toHaveBeenCalled();

    const valid = await connect(port);
    expect(status).toHaveBeenCalledExactlyOnceWith('connected');
    const closed = once(valid, 'close');
    capture.stop();
    await closed;
    expect(status.mock.calls).toEqual([['connected']]);
  });

  it('drops malformed, stale and out-of-order frames and requires a keyframe after waiting', async () => {
    const onFrame = vi.fn();
    const status = vi.fn();
    const port = await capture.start(key, limits, onFrame, status);
    const client = await connect(port);
    client.send(Buffer.alloc(22));
    client.send(frame(1, false));
    client.send(frame(2, true, Date.now() - 4000));
    client.send(frame(3));
    client.send(frame(2));
    client.send('waiting');
    client.send(frame(4, false));
    client.send(frame(5));
    client.send(frame(6, false));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(3));
    expect(onFrame.mock.calls.map(([packet]) => packet.timestampUs)).toEqual([3, 5, 6]);
    client.send('unsupported');
    await once(client, 'close');
    expect(status.mock.calls).toEqual([['connected'], ['waiting'], ['unsupported']]);
  });

  it('hands off to a newly selected tab and accepts a reconnect until the desktop stops', async () => {
    const status = vi.fn();
    const onFrame = vi.fn();
    const port = await capture.start(key, limits, onFrame, status);
    const first = await connect(port);
    first.send(frame(10));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(1));

    const firstClosed = once(first, 'close');
    const second = await connect(port);
    await firstClosed;
    second.send(frame(1));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(2));
    expect(status.mock.calls).toEqual([['connected'], ['connected']]);
    second.close();
    await once(second, 'close');
    await vi.waitFor(() => expect(status).toHaveBeenLastCalledWith('ended'));
    const reconnected = await connect(port);
    expect(status).toHaveBeenLastCalledWith('connected');
    const closed = once(reconnected, 'close');
    capture.stop();
    await closed;
    await expect(once(new WebSocket(url(port, '0'.repeat(32)), { origin: extensionOrigin }), 'open'))
      .rejects.toThrow('ECONNREFUSED');
  });

  it('tracks live Chrome tabs, sends select-tab/stop-tab commands, and resets timestamps on tab switch', async () => {
    const onFrame = vi.fn();
    const status = vi.fn();
    const onTabs = vi.fn();
    const port = await capture.start(key, limits, onFrame, status, onTabs, true);
    const client = await connect(port);

    client.send(JSON.stringify({
      type: 'tabs',
      tabs: [
        { id: 10, title: 'Video A', url: 'https://www.youtube.com/watch?v=a', audible: true, active: false },
        { id: 20, title: 'Invalid', url: 'chrome://settings', audible: false, active: true },
        { id: 30, title: 'Video B', url: 'https://vimeo.com/123', audible: false, active: true },
      ],
      selectedTabId: 10,
    }));
    await vi.waitFor(() => expect(capture.getTabState().tabs).toHaveLength(2));
    expect(capture.getTabState()).toMatchObject({
      activeBrowser: 'com.google.Chrome',
      extensionConnected: true,
      tabs: [
        { id: 10, title: 'Video A', url: 'https://www.youtube.com/watch?v=a', audible: true, active: false },
        { id: 30, title: 'Video B', url: 'https://vimeo.com/123', audible: false, active: true },
      ],
      selectedTabId: 10,
    });

    // Stream frame from Tab 10 with high timestamp
    client.send(frame(500_000, true));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(1));

    // Desktop selects Tab 30 -> sends select-tab command and resets monotonic timestamp floor
    const nextCmd = once(client, 'message');
    expect(capture.selectTab(30)).toBe(true);
    expect(JSON.parse((await nextCmd)[0].toString())).toEqual({ type: 'select-tab', tabId: 30 });

    client.send(JSON.stringify({ type: 'tab-selected', tabId: 30 }));
    // Frame from Tab 30 has a LOWER performance.now() timestamp than Tab 10; must be accepted!
    client.send(frame(100, true));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(2));
    expect(onFrame.mock.calls[1][0].timestampUs).toBe(100);

    // Desktop stops tab capture without closing the control socket
    const stopCmd = once(client, 'message');
    capture.stopTab();
    expect(JSON.parse((await stopCmd)[0].toString())).toEqual({ type: 'stop-tab' });
    expect(capture.getTabState().extensionConnected).toBe(true);
    expect(capture.getTabState().selectedTabId).toBeNull();
  });

  it('keeps Chrome and Microsoft Edge connected simultaneously with isolated tab lists and streams', async () => {
    const onFrame = vi.fn();
    const status = vi.fn();
    const onTabs = vi.fn();
    const port = await capture.start(key, limits, onFrame, status, onTabs, true, 'com.google.Chrome');
    const chromeSocket = await connect(port, 'chrome');
    const edgeSocket = await connect(port, 'edge');

    chromeSocket.send(JSON.stringify({
      type: 'tabs',
      tabs: [{ id: 11, title: 'Chrome Tab', url: 'https://www.youtube.com/watch?v=c', audible: true, active: true }],
      selectedTabId: 11,
    }));
    edgeSocket.send(JSON.stringify({
      type: 'tabs',
      tabs: [{ id: 22, title: 'Edge Tab', url: 'https://vimeo.com/edge', audible: false, active: true }],
      selectedTabId: null,
    }));

    await vi.waitFor(() => {
      const state = capture.getTabState();
      expect(state.browsers['com.google.Chrome'].tabs).toHaveLength(1);
      expect(state.browsers['com.microsoft.edgemac'].tabs).toHaveLength(1);
    });
    expect(chromeSocket.readyState).toBe(WebSocket.OPEN);
    expect(edgeSocket.readyState).toBe(WebSocket.OPEN);

    // While Chrome is active, Chrome frames pass and stray Edge frames are ignored
    chromeSocket.send(frame(100, true));
    edgeSocket.send(frame(200, true));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(1));
    expect(onFrame.mock.calls[0][0].timestampUs).toBe(100);

    // Selecting an Edge tab stops Chrome's tab capture and switches active streaming to Edge
    const chromeStop = once(chromeSocket, 'message');
    const edgeSelect = once(edgeSocket, 'message');
    expect(capture.selectTab(22, 'com.microsoft.edgemac')).toBe(true);
    expect(JSON.parse((await chromeStop)[0].toString())).toEqual({ type: 'stop-tab' });
    expect(JSON.parse((await edgeSelect)[0].toString())).toEqual({ type: 'select-tab', tabId: 22 });

    chromeSocket.send(frame(300, true));
    edgeSocket.send(frame(50, true));
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(2));
    expect(onFrame.mock.calls[1][0].timestampUs).toBe(50);
  });

  it('forwards validated browser video geometry and clears it on tab-ended or stopTab', async () => {
    const geometries: Array<unknown> = [];
    const port = await capture.start(
      key,
      limits,
      () => {},
      () => {},
      () => {},
      true,
      'com.google.Chrome',
      (geom) => geometries.push(geom),
    );

    const socket = await connect(port, 'chrome');
    socket.send(JSON.stringify({
      type: 'geometry',
      tabId: 42,
      visible: true,
      tabActive: true,
      windowState: 'normal',
      windowBounds: { left: 10, top: 20, width: 1280, height: 800 },
      zoomFactor: 1,
      videoRect: { left: 20, top: 50, width: 854, height: 480 },
      clipRect: { left: 20, top: 50, width: 854, height: 480 },
      viewport: { width: 1280, height: 712 },
      isFullscreen: false,
    }));

    await vi.waitFor(() => expect(geometries).toHaveLength(1));
    expect(geometries[0]).toMatchObject({
      browser: 'com.google.Chrome',
      tabId: 42,
      visible: true,
      videoRect: { left: 20, top: 50, width: 854, height: 480 },
    });

    socket.send(JSON.stringify({ type: 'tab-ended', tabId: 42 }));
    await vi.waitFor(() => expect(geometries).toHaveLength(2));
    expect(geometries[1]).toBeNull();

    socket.send(JSON.stringify({
      type: 'geometry',
      tabId: 42,
      visible: true,
      tabActive: true,
      windowState: 'normal',
      windowBounds: { left: 10, top: 20, width: 1280, height: 800 },
      zoomFactor: 1,
      videoRect: { left: 20, top: 50, width: 854, height: 480 },
      clipRect: { left: 20, top: 50, width: 854, height: 480 },
      viewport: { width: 1280, height: 712 },
      isFullscreen: false,
    }));
    await vi.waitFor(() => expect(geometries).toHaveLength(3));
    capture.stopTab('com.google.Chrome');
    expect(geometries[3]).toBeNull();
  });

  it('answers HEAD /youtube/ping for extension or omitted origins, rejects EADDRINUSE cleanly, and frees port on stop()', async () => {
    const http = await import('node:http');
    const request = (port: number, method: string, reqPath: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
          res.resume();
          res.once('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
        });
        req.once('error', reject);
        req.end();
      });

    const extra: YoutubeCapture[] = [];
    try {
      const port = await capture.start(key, limits, () => {}, () => {});

      const okPing = await request(port, 'HEAD', '/youtube/ping', { Origin: extensionOrigin });
      expect(okPing.status).toBe(204);
      expect(okPing.headers.connection).toBe('close');
      expect(okPing.headers['access-control-allow-origin']).toBe(extensionOrigin);

      const webOriginPing = await request(port, 'HEAD', '/youtube/ping', { Origin: 'https://evil.example' });
      expect(webOriginPing.status).toBe(403);

      const noOriginPing = await request(port, 'HEAD', '/youtube/ping');
      expect(noOriginPing.status).toBe(204);
      expect(noOriginPing.headers['access-control-allow-origin']).toBeUndefined();
      expect(noOriginPing.headers['cache-control']).toBe('no-store');

      const blankOriginPing = await request(port, 'HEAD', '/youtube/ping', { Origin: '' });
      expect(blankOriginPing.status).toBe(403);

      const getPing = await request(port, 'GET', '/youtube/ping', { Origin: extensionOrigin });
      expect(getPing.status).toBe(426);

      // Second instance on the same port must reject start() cleanly without an unhandled WSS error
      const duplicate = new YoutubeCapture(port);
      extra.push(duplicate);
      await expect(duplicate.start(key, limits, () => {}, () => {})).rejects.toThrow(/EADDRINUSE|address already in use/i);

      // Stopping after HTTP probes closes sockets so the same port can be re-bound immediately
      capture.stop();
      const restarted = new YoutubeCapture(port);
      extra.push(restarted);
      const reboundPort = await restarted.start(key, limits, () => {}, () => {});
      expect(reboundPort).toBe(port);
    } finally {
      for (const item of extra) item.stop();
    }
  });
});
