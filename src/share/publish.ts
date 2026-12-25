import { clearInterval, setInterval } from 'node:timers';
import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import WebSocket from 'ws';
import { listAudioApps } from '../audio/appDiscovery';
import { ProcessTap, type TapFormat } from '../audio/processTap';
import { AudioResampler } from '../audio/resampler';
import { SilenceGate } from '../audio/vad';
import { isSupportedLanguage } from '../config/constants';
import { HEARTBEAT_MS } from './election';

async function main(): Promise<void> {
  const [action, origin, language, pidArg, speaking, consent, ...rest] = process.argv.slice(2);
  if (action === 'list') {
    console.table((await listAudioApps({ includeIcons: false })).map(({ pid, name }) => ({ pid, name })));
    return;
  }
  const pid = Number(pidArg);
  const publishing = action === 'publish';
  if (!origin || !isSupportedLanguage(language) || rest.length ||
      !['publish', 'handoff', 'end'].includes(action) ||
      (!publishing && pidArg !== undefined) ||
      (publishing && (!Number.isSafeInteger(pid) || pid < 1 ||
        (speaking !== 'listen-only' && speaking !== 'target-language') || consent !== '--confirm-same-call'))) {
    throw new Error([
      'Usage: npm run share:desktop -- list',
      '       npm run share:desktop -- publish ORIGIN LANGUAGE PID {listen-only|target-language} --confirm-same-call',
      '       npm run share:desktop -- {handoff|end} ORIGIN LANGUAGE',
    ].join('\n'));
  }
  const url = new URL(origin);
  if (url.href !== `${url.origin}/` || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('Enter an HTTPS server origin (HTTP is permitted only on loopback).');
  }
  const token = publishing
    ? process.env.SHARE_PUBLISHER_TOKEN?.trim() || process.env.SHARE_OWNER_TOKEN?.trim()
    : process.env.SHARE_OWNER_TOKEN?.trim();
  if (!token) throw new Error(`Set ${publishing ? 'SHARE_PUBLISHER_TOKEN' : 'SHARE_OWNER_TOKEN'} in your terminal.`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/stream';

  const source = publishing ? (await listAudioApps({ includeIcons: false })).find((app) => app.pid === pid) : undefined;
  if (publishing && !source) throw new Error('Selected application is no longer available.');
  if (source) console.log(`Opted in for ${language}: ${source.name} (PID ${pid}).`);
  const tap = publishing ? new ProcessTap() : undefined;
  const ws = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: 5000, maxPayload: 16 * 1024 });
  let generation: number | undefined;
  let sequence = 0;
  let stopped = false;
  let resampler: AudioResampler | undefined;
  const gate = new SilenceGate({ continuousMode: true, preRollFrames: 0 });
  let quietFrames = 0;
  let heartbeat: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let commands: ReturnType<typeof createInterface> | undefined;

  function send(message: object): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }
  function stop(reason?: string): void {
    if (stopped) return;
    stopped = true;
    generation = undefined;
    clearInterval(heartbeat);
    clearTimeout(deadline);
    commands?.close();
    if (reason) console.log(reason);
    tap?.emergencyRestoreSync();
    if (ws.readyState === WebSocket.OPEN) {
      if (publishing) send({ type: 'withdraw' });
      ws.close();
      setTimeout(() => ws.terminate(), 500).unref();
    } else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
  }
  const refreshDeadline = () => {
    clearTimeout(deadline);
    deadline = setTimeout(() => stop('Server stopped responding; capture is off.'), 3500);
  };
  const configure = (format: Pick<TapFormat, 'sampleRate' | 'channels' | 'format'>) => {
    resampler = new AudioResampler({
      inputSampleRate: format.sampleRate, inputChannels: format.channels, inputFormat: format.format,
    });
    gate.reset();
    quietFrames = 0;
  };
  if (tap) {
    tap.on('error', () => stop('Capture failed. Source withdrawn.'));
    tap.on('close', () => stop('Capture closed. Source withdrawn.'));
    tap.on('formatChanged', configure);
    tap.on('pcm', (chunk: Buffer) => {
      if (generation === undefined || !resampler || ws.readyState !== WebSocket.OPEN) return;
      for (const pcm of resampler.process(chunk)) {
        const frame = gate.processFrame(pcm);
        quietFrames = frame.rms < 0.0035 ? quietFrames + 1 : 0;
        if (quietFrames === 12) send({ type: 'pause', generation });
        for (const audio of frame.framesToSend) {
          if (ws.bufferedAmount > 32 * 1024) { stop('Connection backed up. Source withdrawn.'); return; }
          const packet = Buffer.allocUnsafe(8 + audio.length);
          packet.writeUInt32LE(generation, 0);
          packet.writeUInt32LE(++sequence, 4);
          audio.copy(packet, 8);
          ws.send(packet);
        }
      }
    });
  }
  ws.on('ping', refreshDeadline);
  ws.once('open', () => {
    refreshDeadline();
    if (stopped) return;
    send({ type: 'join', role: publishing ? 'publish' : 'owner', language, token,
      speaking, consent: publishing, device: process.env.SHARE_DEVICE_ID });
    if (publishing) {
      heartbeat = setInterval(() => {
        try { process.kill(pid, 0); } catch { stop('Selected app exited. Source withdrawn.'); return; }
        send({ type: 'heartbeat', generation });
        if (generation !== undefined && quietFrames >= 12) send({ type: 'pause', generation });
      }, HEARTBEAT_MS);
      if (stdin.isTTY) {
        commands = createInterface({ input: stdin, output: stdout });
        commands.on('line', (line) => {
          if (line.trim() === 'handoff') send({ type: 'handoff' });
          if (line.trim() === 'stop') stop('Source withdrawn.');
        });
      }
    }
  });
  ws.on('message', (raw) => {
    if (stopped) return;
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { stop('Invalid server response.'); return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'joined') {
      if (tap) {
        void tap.startCapture(pid, { muted: false }).then((format) => {
          if (stopped) return;
          configure(format);
          console.log('Backup ready. No audio leaves this device until selected. Type handoff or stop.');
          send({ type: 'available' });
        }, () => {
          process.exitCode = 1;
          stop('Could not start per-app capture. Check permissions and the selected app.');
        });
      } else send({ type: action });
    }
    if (msg.type === 'prepare' && tap) {
      send({ type: 'ready', offer: msg.offer, ready: tap.isCapturing() && tap.getTargetPid() === pid && !!resampler });
    }
    if (msg.type === 'grant' && tap && Number.isInteger(msg.generation) && !stopped) {
      resampler?.reset();
      gate.reset();
      sequence = 0;
      quietFrames = 0;
      generation = msg.generation;
      send({ type: 'heartbeat', generation });
      console.log(`Sharing ${source?.name} audio.`);
    }
    if (msg.type === 'no_backup') console.log('No backup is ready. You are still publishing.');
    if (msg.type === 'revoke') stop('Publishing consent released. Capture is off.');
    if (msg.type === 'ack') stop(`Channel command accepted: ${action}.`);
  });
  ws.on('error', () => {
    process.exitCode = 1;
    stop('Could not connect to the sharing server.');
  });
  ws.on('close', (code, reason) => {
    if (!stopped && code !== 1000) process.exitCode = 1;
    stop(`Disconnected${reason.length ? `: ${reason}` : '.'}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => stop('Source withdrawn.'));
  }
  process.once('exit', () => tap?.emergencyRestoreSync());
}

void main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'Sharing command failed.');
  process.exitCode = 1;
});
