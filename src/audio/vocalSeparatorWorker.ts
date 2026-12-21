import os from 'node:os';
import { MDX_CONFIG, MdxStreamingStft, StereoCubicResampler } from './mdxStft';

interface WorkerPcmMessage {
  type: 'pcm';
  pcmFloat32: Uint8Array;
  sampleRate: number;
  channels: number;
  capturedAtMs: number;
}

interface WorkerControlMessage {
  type: 'reset' | 'shutdown';
}

type IncomingWorkerMessage = WorkerPcmMessage | WorkerControlMessage;

const ort = require('onnxruntime-node') as typeof import('onnxruntime-node');

const modelPath = (process.env.VOCAL_MODEL_PATH || '').trim();
const stft = new MdxStreamingStft();

let session: import('onnxruntime-node').InferenceSession | null = null;
let inputName = 'input';
let outputName = 'output';
let activeProvider = 'cpu';

let inputRate = 48000;
let downResampler = new StereoCubicResampler(48000, MDX_CONFIG.SAMPLE_RATE);
let upResampler = new StereoCubicResampler(MDX_CONFIG.SAMPLE_RATE, 48000);
let byteRemainder = new Uint8Array(0);

// Serialize ONNX inference passes without blocking incoming STFT accumulation
let inferenceBusy = false;
let resetEpoch = 0;
let pendingHops: Array<{
  tensorCopy: Float32Array;
  sliceCapturedAtMs: number;
  outRate: number;
  epoch: number;
  silent: boolean;
}> = [];
let currentHopPeak = 0;
let consecutiveSilentHops = 0;
let consecutiveSlowHops = 0;
let slowHopInferSumMs = 0;
const HOP_REALTIME_BUDGET_MS = Math.round(
  ((MDX_CONFIG.HOP_FRAMES * MDX_CONFIG.HOP) / MDX_CONFIG.SAMPLE_RATE) * 1000
);

function sendToParent(msg: Record<string, unknown>): void {
  if (typeof process.send === 'function' && process.connected) {
    process.send(msg);
  }
}

async function loadSession(filePath: string): Promise<void> {
  if (!filePath) {
    throw new Error('VOCAL_MODEL_PATH not provided to vocalSeparatorWorker.');
  }

  const candidates: Array<{
    label: string;
    eps: import('onnxruntime-node').InferenceSession.ExecutionProviderConfig[];
  }> = [];
  if (process.platform === 'darwin') {
    // Apple Silicon (arm64): pin CoreML to Neural Engine + CPU so GPU stays 100% free for video compositing.
    // Intel Mac (x64): no Neural Engine exists, so use 'ALL' to leverage Metal GPU acceleration!
    const computeUnits = process.arch === 'arm64' ? 'CPU_AND_NEURAL_ENGINE' : 'ALL';
    candidates.push({
      label: 'coreml',
      eps: [
        { name: 'coreml', modelFormat: 'MLProgram', computeUnits } as unknown as string,
        'cpu',
      ],
    });
  } else if (process.platform === 'win32') {
    candidates.push({
      label: 'dml',
      eps: ['dml', 'cpu'],
    });
  }
  candidates.push({ label: 'cpu', eps: ['cpu'] });

  const useArena = process.env.VOCAL_USE_ARENA === '1';
  // Cap ONNX CPU thread pool to <= half of system cores (1..4) so 4-core Windows / Intel laptops
  // never starve Electron, Chrome/YouTube, or the AudioWorklet when CPU ops execute!
  const cpuCount = Math.max(1, os.cpus().length);
  const intraOpNumThreads = Math.max(1, Math.min(4, Math.floor(cpuCount / 2)));
  let lastErr: unknown = null;
  for (const cand of candidates) {
    try {
      const t0 = performance.now();
      session = await ort.InferenceSession.create(filePath, {
        executionProviders: cand.eps,
        // Enable fast BFCArena (~300ms CoreML) under standalone Node; disable under Electron PartitionAlloc
        enableCpuMemArena: useArena,
        enableMemPattern: useArena,
        intraOpNumThreads,
        interOpNumThreads: 1,
      });
      inputName = session.inputNames[0] || 'input';
      outputName = session.outputNames[0] || 'output';
      activeProvider = cand.label;

      // Two warm-up passes fully compile CoreML MLProgram ANE/GPU kernels so live hop #1 runs fast
      const warmTensor = new ort.Tensor(
        'float32',
        new Float32Array(4 * MDX_CONFIG.DIM_F * MDX_CONFIG.DIM_T),
        [1, 4, MDX_CONFIG.DIM_F, MDX_CONFIG.DIM_T]
      );
      await session.run({ [inputName]: warmTensor });
      await session.run({ [inputName]: warmTensor });

      sendToParent({
        type: 'ready',
        provider: `${activeProvider}${useArena ? ':fast' : ':safe'}`,
        loadMs: Math.round(performance.now() - t0),
      });
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function resetStreamingState(): void {
  resetEpoch++;
  stft.reset();
  downResampler.reset();
  upResampler.reset();
  byteRemainder = new Uint8Array(0);
  pendingHops.length = 0;
  currentHopPeak = 0;
  consecutiveSilentHops = 0;
  consecutiveSlowHops = 0;
  slowHopInferSumMs = 0;
}

async function drainInferenceQueue(): Promise<void> {
  if (inferenceBusy || !session) return;
  inferenceBusy = true;
  try {
    while (pendingHops.length > 0 && session) {
      // Keep max 1 queued hop so sudden CPU spikes never stack multi-second stale inference debt
      if (pendingHops.length > 1) {
        pendingHops.splice(0, pendingHops.length - 1);
      }
      const job = pendingHops.shift()!;
      if (job.epoch !== resetEpoch) continue;
      const t0 = performance.now();

      // Silence short-circuit: skip neural inference completely on pure silence (< -56 dBFS) -> 0% CPU/ANE!
      if (job.silent) {
        stft.clearPrevTail();
        const silentFrames = Math.round(
          ((MDX_CONFIG.HOP_FRAMES * MDX_CONFIG.HOP) / MDX_CONFIG.SAMPLE_RATE) * job.outRate
        );
        const silentInterleaved = new Float32Array(silentFrames * 2);
        sendToParent({
          type: 'instrumental',
          pcmFloat32: new Uint8Array(silentInterleaved.buffer),
          sampleRate: job.outRate,
          channels: 2,
          capturedAtMs: job.sliceCapturedAtMs,
          inferMs: 0,
        });
        continue;
      }

      const tensor = new ort.Tensor(
        'float32',
        job.tensorCopy,
        [1, 4, MDX_CONFIG.DIM_F, MDX_CONFIG.DIM_T]
      );
      const result = await session.run({ [inputName]: tensor });
      // Drop stale result if a reset or sample-rate change occurred mid-inference!
      if (job.epoch !== resetEpoch) continue;
      const outData = result[outputName].data as Float32Array;
      const synth = stft.synthesizeHopOutput(outData);
      const up = upResampler.process(synth.left, synth.right);

      const frames = Math.min(up.left.length, up.right.length);
      const interleaved = new Float32Array(frames * 2);
      for (let i = 0; i < frames; i++) {
        const l = up.left[i];
        const r = up.right[i];
        interleaved[i * 2] = l > 0.98 ? 0.98 : l < -0.98 ? -0.98 : l;
        interleaved[i * 2 + 1] = r > 0.98 ? 0.98 : r < -0.98 ? -0.98 : r;
      }

      const pcmBytes = new Uint8Array(interleaved.buffer);
      const inferMs = Math.round(performance.now() - t0);
      sendToParent({
        type: 'instrumental',
        pcmFloat32: pcmBytes,
        sampleRate: job.outRate,
        channels: 2,
        capturedAtMs: job.sliceCapturedAtMs,
        inferMs,
      });

      // Self-protection for low-spec PCs / older Intel Macs without fast GPU/ANE:
      // if 4 consecutive hops exceed real-time budget (>1400ms for a 1486ms hop), notify parent
      // to gracefully fall back to Mute mode instead of pegging CPU at 100% with stuttering BGM!
      if (inferMs > HOP_REALTIME_BUDGET_MS - 80) {
        consecutiveSlowHops++;
        slowHopInferSumMs += inferMs;
        if (consecutiveSlowHops >= 4) {
          const avgInferMs = Math.round(slowHopInferSumMs / consecutiveSlowHops);
          consecutiveSlowHops = 0;
          slowHopInferSumMs = 0;
          sendToParent({ type: 'overloaded', avgInferMs });
        }
      } else {
        consecutiveSlowHops = 0;
        slowHopInferSumMs = 0;
      }
    }
  } catch (err) {
    sendToParent({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    inferenceBusy = false;
  }
}

function handlePcm(msg: WorkerPcmMessage): void {
  if (!session) return;

  const sr = msg.sampleRate > 0 ? msg.sampleRate : 48000;
  if (sr !== inputRate) {
    resetEpoch++;
    inputRate = sr;
    downResampler = new StereoCubicResampler(sr, MDX_CONFIG.SAMPLE_RATE);
    upResampler = new StereoCubicResampler(MDX_CONFIG.SAMPLE_RATE, sr);
    stft.reset();
    byteRemainder = new Uint8Array(0);
    pendingHops.length = 0;
    currentHopPeak = 0;
    consecutiveSilentHops = 0;
  }

  const channels = Math.max(1, msg.channels);
  const bytesPerFrame = channels * 4;
  const incoming =
    msg.pcmFloat32 instanceof Uint8Array
      ? msg.pcmFloat32
      : new Uint8Array(msg.pcmFloat32 as ArrayBufferLike);

  let combined = incoming;
  if (byteRemainder.byteLength > 0) {
    const merged = new Uint8Array(byteRemainder.byteLength + incoming.byteLength);
    merged.set(byteRemainder, 0);
    merged.set(incoming, byteRemainder.byteLength);
    combined = merged;
  }

  const frames = Math.floor(combined.byteLength / bytesPerFrame);
  const consumedBytes = frames * bytesPerFrame;
  byteRemainder =
    consumedBytes < combined.byteLength ? combined.slice(consumedBytes) : new Uint8Array(0);
  if (frames === 0) return;

  const view = new DataView(combined.buffer, combined.byteOffset, consumedBytes);
  const inL = new Float32Array(frames);
  const inR = new Float32Array(frames);
  if (channels >= 2) {
    for (let f = 0; f < frames; f++) {
      const base = f * channels * 4;
      const l = view.getFloat32(base, true);
      const r = view.getFloat32(base + 4, true);
      inL[f] = l;
      inR[f] = r;
      const al = l < 0 ? -l : l;
      const ar = r < 0 ? -r : r;
      if (al > currentHopPeak) currentHopPeak = al;
      if (ar > currentHopPeak) currentHopPeak = ar;
    }
  } else {
    for (let f = 0; f < frames; f++) {
      const s = view.getFloat32(f * 4, true);
      inL[f] = s;
      inR[f] = s;
      const a = s < 0 ? -s : s;
      if (a > currentHopPeak) currentHopPeak = a;
    }
  }

  const down = downResampler.process(inL, inR);
  const hopReady = stft.push44k(down.left, down.right, msg.capturedAtMs);
  if (hopReady) {
    const { tensorData, sliceCapturedAtMs } = stft.consumeModelInput();
    const rawSilent = currentHopPeak < 0.0015;
    currentHopPeak = 0;
    // Keep 1-hop silence hangover so the 10-frame (~232ms) right-margin BGM tail finishes cleanly
    // before short-circuiting ONNX inference on sustained silence!
    consecutiveSilentHops = rawSilent ? consecutiveSilentHops + 1 : 0;
    const isSilentHop = consecutiveSilentHops >= 2;
    pendingHops.push({
      tensorCopy: isSilentHop ? new Float32Array(0) : Float32Array.from(tensorData),
      sliceCapturedAtMs,
      outRate: inputRate,
      epoch: resetEpoch,
      silent: isSilentHop,
    });
    void drainInferenceQueue();
  }
}

process.on('message', (msg: IncomingWorkerMessage) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'pcm') {
    handlePcm(msg);
  } else if (msg.type === 'reset') {
    resetStreamingState();
  } else if (msg.type === 'shutdown') {
    resetStreamingState();
    session = null;
    process.exit(0);
  }
});

// Exit immediately if parent Electron process dies or closes IPC
process.on('disconnect', () => {
  process.exit(0);
});

loadSession(modelPath).catch((err) => {
  sendToParent({
    type: 'error',
    message: err instanceof Error ? err.message : String(err),
  });
});
