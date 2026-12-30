import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { expect, it, vi } from 'vitest';
import { normalizeTranslationTerms, translationTermsJsonBytes } from '../src/config/constants';
import { createShareServer } from '../src/share/server';
import type { SharedAudio, StartTranslation } from '../src/share/translation';

it('caps glossary terms by Unicode characters and the compact JSON byte budget', () => {
  const raw = Array.from({ length: 100 }, (_, i) => ({
    source: `${String(i).padStart(2, '0')}${'\u0000'.repeat(200)}`,
    target: '\u{1f600}'.repeat(201),
  }));
  const normalized = normalizeTranslationTerms(raw);
  expect(normalized).toHaveLength(65);
  expect(normalized[0]).toEqual({
    source: `00${'\u0000'.repeat(198)}`,
    target: '\u{1f600}'.repeat(200),
  });
  const bytes = translationTermsJsonBytes(normalized);
  expect(bytes).toBe(Buffer.byteLength(JSON.stringify(normalized)));
  expect(bytes).toBeLessThanOrEqual(128 * 1024);
  expect(normalizeTranslationTerms(normalized)).toEqual(normalized);
});

it('accepts a large encoded glossary when starting, configuring, and creating a room', async () => {
  const translationTerms = Array.from({ length: 100 }, (_, i) => ({
    source: `${i}${'\u6f22'.repeat(175)}"\\`,
    target: '\u1ebf'.repeat(180),
  }));
  const configure = vi.fn();
  const startTranslation = vi.fn<StartTranslation>((_language, _audio, status) => {
    status('ready');
    return { send: vi.fn(), stop: vi.fn(), configure };
  });
  const sharing = createShareServer({
    languages: ['vi'], listenerToken: 'listen', publisherToken: 'publish', ownerToken: 'owner',
    accessToken: 'access', publicOrigin: 'https://translator.example', startTranslation,
  });
  const sockets: WebSocket[] = [];
  try {
    sharing.server.listen(0, '127.0.0.1');
    await once(sharing.server, 'listening');
    const { port } = sharing.server.address() as AddressInfo;
    async function connect(path: string) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      sockets.push(socket);
      await once(socket, 'open');
      return socket;
    }
    const personal = await connect('/v1/translate');
    function nextMessage(socket: WebSocket) {
      return new Promise<unknown>((resolve, reject) => {
        const onClose = (code: number) => reject(new Error(`WebSocket closed before reply: ${code}`));
        socket.once('close', onClose);
        socket.once('message', (raw) => {
          socket.off('close', onClose);
          resolve(JSON.parse(String(raw)));
        });
      });
    }
    const ready = nextMessage(personal);
    const start = JSON.stringify({ type: 'start', token: 'access', language: 'vi', translationTerms });
    expect(Buffer.byteLength(start)).toBeGreaterThan(32 * 1024);
    personal.send(start);
    expect(await ready).toMatchObject({ type: 'provider', status: 'ready' });
    expect(startTranslation.mock.calls[0][3]?.translationTerms).toEqual(translationTerms);

    personal.send(JSON.stringify({ type: 'configure', translationTerms }));
    await vi.waitFor(() => expect(configure).toHaveBeenCalledWith({ translationTerms }));

    const room = await connect('/stream');
    const created = nextMessage(room);
    room.send(JSON.stringify({ type: 'create', token: 'access', languages: ['vi'], translationTerms }));
    expect(await created).toMatchObject({ type: 'created', languages: ['vi'] });
  } finally {
    for (const socket of sockets) socket.terminate();
    await sharing.close();
  }
});

it('fans one pipeline out to ten listeners and isolates handoff by language and generation', async () => {
  const starts: string[] = [];
  const order: string[] = [];
  const sessions: Array<{ send: ReturnType<typeof vi.fn>; audio: (event: SharedAudio) => void }> = [];
  const translation: StartTranslation = (language, audio, status) => {
    const index = sessions.length;
    starts.push(language);
    order.push(`start ${index}`);
    const send = vi.fn();
    sessions.push({ send, audio });
    status('ready');
    return { send, stop: () => { order.push(`stop ${index}`); } };
  };
  const sharing = createShareServer({
    languages: ['vi', 'zh'], listenerToken: 'listen', publisherToken: 'publish', ownerToken: 'owner',
    publicOrigin: 'https://translator.example', startTranslation: translation,
  });
  const sockets: WebSocket[] = [];
  try {
    sharing.server.listen(0, '127.0.0.1');
    await once(sharing.server, 'listening');
    const { port } = sharing.server.address() as AddressInfo;
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });
    const indexRes = await fetch(`http://127.0.0.1:${port}/`);
    expect(indexRes.status).toBe(200);
    const indexHtml = await indexRes.text();
    expect(indexHtml).toContain('href="./player.css"');
    expect(indexHtml).toContain('src="./player.js"');
    async function connect(role: string, language = 'vi', token = role, browser = false) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/stream`, browser ? { origin: 'https://translator.example' } : {});
      sockets.push(ws);
      const messages: Array<Record<string, unknown>> = [];
      ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
      await once(ws, 'open');
      const send = (message: object) => ws.send(JSON.stringify(message));
      send({ type: 'join', role, language, token, consent: true, speaking: 'target-language' });
      return {
        ws, messages, send,
        async wait(type: string, count = 1) {
          return vi.waitFor(() => {
            const found = messages.filter((message) => message.type === type);
            expect(found.length).toBeGreaterThanOrEqual(count);
            return found[count - 1];
          }, { interval: 5 });
        },
        frame(generation: unknown, sequence: number) {
          const frame = Buffer.alloc(648);
          frame.writeUInt32LE(Number(generation), 0);
          frame.writeUInt32LE(sequence, 4);
          ws.send(frame);
        },
      };
    }
    const listeners = await Promise.all(Array.from({ length: 10 }, () => connect('listen', 'vi', 'listen', true)));
    await Promise.all(listeners.map((listener) => listener.wait('state')));
    expect(starts).toEqual([]);
    const active = await connect('publish');
    await active.wait('joined');
    active.send({ type: 'available' });
    active.send({ type: 'ready', ready: true, offer: (await active.wait('prepare')).offer });
    const { generation } = await active.wait('grant');
    const backup = await connect('publish');
    await backup.wait('joined');
    backup.send({ type: 'available' });
    const chinese = await connect('publish', 'zh');
    await chinese.wait('joined');
    chinese.send({ type: 'available' });
    chinese.send({ type: 'ready', ready: true, offer: (await chinese.wait('prepare')).offer });
    await chinese.wait('grant');
    expect(starts).toEqual(['vi', 'zh']);

    backup.frame(generation, 1);
    active.frame(generation, 1);
    active.frame(generation, 1);
    active.frame(generation, 2);
    await vi.waitFor(() => expect(sessions[0].send).toHaveBeenCalledTimes(2));
    sessions[0].audio({ pcm24k: Buffer.alloc(4), phraseStart: true, text: 'Xin chao' });
    await Promise.all(listeners.map(async (listener) => {
      expect(await listener.wait('audio')).toMatchObject({ generation, phraseStart: true, text: 'Xin chao' });
    }));

    active.ws.terminate();
    backup.send({ type: 'ready', ready: true, offer: (await backup.wait('prepare')).offer });
    const second = (await backup.wait('grant')).generation;
    expect(order).toEqual(['start 0', 'start 1', 'stop 0', 'start 2']);
    sessions[0].audio({ pcm24k: Buffer.alloc(4), phraseStart: true, text: 'stale' });
    sessions[2].audio({ pcm24k: Buffer.alloc(4), phraseStart: true, text: 'Moi' });
    await Promise.all(listeners.map(async (listener) => {
      expect(await listener.wait('audio', 2)).toMatchObject({ generation: second, text: 'Moi' });
    }));

    const browserPublisher = await connect('publish', 'vi', 'publish', true);
    expect((await once(browserPublisher.ws, 'close'))[0]).toBe(1008);
    const owner = await connect('owner');
    await owner.wait('joined');
    owner.send({ type: 'end' });
    await backup.wait('revoke');
    expect(order.at(-1)).toBe('stop 2');
    expect(chinese.messages.some((m) => m.type === 'revoke')).toBe(false);
  } finally {
    for (const socket of sockets) socket.terminate();
    await sharing.close();
  }
});
