import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { drawCroppedVideoFrame } from '../src/ui/videoCrop';

const isMac = process.platform === 'darwin';

function runWkWebViewScript<T>(scriptBody: string, timeoutMs = 25000): T {
  const swiftProgram = `
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

class Handler: NSObject, WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        print("RESULT:" + String(describing: message.body))
        exit(0)
    }
}

let cfg = WKWebViewConfiguration()
cfg.userContentController.add(Handler(), name: "out")
let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: 420, height: 240), configuration: cfg)

let html = #"""
<!doctype html><script>
${scriptBody}
</script>
"""#

wv.loadHTMLString(html, baseURL: nil)
DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
    print("RESULT:{\\"error\\":\\"timeout\\"}")
    exit(1)
}
app.run()
`;

  const stdout = execFileSync('swift', ['-'], {
    input: swiftProgram,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  const line = stdout.split('\n').find((entry) => entry.startsWith('RESULT:'));
  expect(line).toBeDefined();
  return JSON.parse(line!.slice('RESULT:'.length)) as T;
}

describe.skipIf(!isMac)('WebKit (WKWebView) VideoDecoder & canvas regressions', () => {
  it('crops a real H.264 VideoDecoder VideoFrame accurately in macOS WKWebView', () => {
    const drawHelperSource = drawCroppedVideoFrame.toString();

    const parsed = runWkWebViewScript<{
      error?: string;
      width: number;
      height: number;
      tl: number[];
      tr: number[];
      bl: number[];
      br: number[];
      mid: number[];
    }>(`
${drawHelperSource}

(async () => {
  try {
    // Build a 400x200 frame mimicking Zoom's layout:
    // top chrome (0..50)=red, shared stage (0..320, 50..160)=green,
    // right chat sidebar (320..400)=blue, bottom toolbar (160..200)=yellow.
    const src = document.createElement("canvas");
    src.width = 400;
    src.height = 200;
    const sctx = src.getContext("2d");
    sctx.fillStyle = "rgb(255,0,0)"; sctx.fillRect(0, 0, 400, 50);
    sctx.fillStyle = "rgb(0,255,0)"; sctx.fillRect(0, 50, 320, 110);
    sctx.fillStyle = "rgb(0,0,255)"; sctx.fillRect(320, 50, 80, 150);
    sctx.fillStyle = "rgb(255,255,0)"; sctx.fillRect(0, 160, 320, 40);

    const chunks = [];
    const enc = new VideoEncoder({
      output: (c) => {
        const buf = new Uint8Array(c.byteLength);
        c.copyTo(buf);
        chunks.push({ type: c.type, ts: c.timestamp, data: buf });
      },
      error: (e) => webkit.messageHandlers.out.postMessage(JSON.stringify({ error: "enc:" + e.message }))
    });
    enc.configure({ codec: "avc1.42E01E", width: 400, height: 200, bitrate: 2000000, avc: { format: "annexb" } });
    const inFrame = new VideoFrame(src, { timestamp: 0 });
    enc.encode(inFrame, { keyFrame: true });
    inFrame.close();
    await enc.flush();
    enc.close();

    let decoded = null;
    const dec = new VideoDecoder({
      output: (f) => { decoded = f; },
      error: (e) => webkit.messageHandlers.out.postMessage(JSON.stringify({ error: "dec:" + e.message }))
    });
    dec.configure({
      codec: "avc1.42E01E",
      optimizeForLatency: true,
      hardwareAcceleration: "prefer-software",
      avc: { format: "annexb" }
    });
    for (const ch of chunks) {
      dec.decode(new EncodedVideoChunk({ type: ch.type, timestamp: ch.ts, data: ch.data }));
    }
    await dec.flush();
    dec.close();

    const out = document.createElement("canvas");
    const ctx = out.getContext("2d", { alpha: false, desynchronized: true });
    drawCroppedVideoFrame(out, ctx, decoded, { left: 0, top: 0.25, right: 0.2, bottom: 0.2 });

    const px = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
    const result = {
      width: out.width,
      height: out.height,
      tl: px(6, 6),
      tr: px(out.width - 7, 6),
      bl: px(6, out.height - 7),
      br: px(out.width - 7, out.height - 7),
      mid: px(Math.floor(out.width / 2), Math.floor(out.height / 2)),
    };
    decoded.close();
    webkit.messageHandlers.out.postMessage(JSON.stringify(result));
  } catch (e) {
    webkit.messageHandlers.out.postMessage(JSON.stringify({ error: String(e) }));
  }
})();
`);

    expect(parsed.error).toBeUndefined();
    expect(parsed.width).toBe(320);
    expect(parsed.height).toBe(110);
    // Every corner and center must be pure green (allowing slight H.264 YUV420 quantization)
    for (const sample of [parsed.tl, parsed.tr, parsed.bl, parsed.br, parsed.mid]) {
      const [r, g, b] = sample;
      expect(r).toBeLessThan(25);
      expect(g).toBeGreaterThan(220);
      expect(b).toBeLessThan(25);
    }
  }, 30000);

  it('decodes single-frame flush and resumes multi-frame Annex-B GOP on next keyframe in macOS WKWebView', () => {
    const parsed = runWkWebViewScript<{
      error?: string;
      decodedAfterFlush: number;
      stateAfterFlush: string;
      deltaPostFlushRejected: boolean;
      decodedAfterLiveGop: number;
      stateAfterLiveGop: string;
      decoderErrors: string[];
    }>(`
(async () => {
  try {
    const src = document.createElement("canvas");
    src.width = 320;
    src.height = 180;
    const sctx = src.getContext("2d");

    // Encode 12 frames: keyframe #0, delta #1, then fresh keyframe #2 + 9 deltas (#3..#11)
    const chunks = [];
    const enc = new VideoEncoder({
      output: (c) => {
        const buf = new Uint8Array(c.byteLength);
        c.copyTo(buf);
        chunks.push({ type: c.type, ts: c.timestamp, data: buf });
      },
      error: (e) => webkit.messageHandlers.out.postMessage(JSON.stringify({ error: "enc:" + e.message }))
    });
    enc.configure({
      codec: "avc1.42E01E",
      width: 320,
      height: 180,
      bitrate: 1_500_000,
      framerate: 30,
      latencyMode: "realtime",
      avc: { format: "annexb" }
    });

    for (let i = 0; i < 12; i++) {
      sctx.fillStyle = "rgb(" + ((i * 20) % 255) + ",120," + (255 - ((i * 20) % 255)) + ")";
      sctx.fillRect(0, 0, 320, 180);
      const frame = new VideoFrame(src, { timestamp: i * 33_333 });
      enc.encode(frame, { keyFrame: i === 0 || i === 2 });
      frame.close();
    }
    await enc.flush();
    enc.close();

    const decoderErrors = [];
    let decodedCount = 0;
    const dec = new VideoDecoder({
      output: (f) => {
        decodedCount++;
        f.close();
      },
      error: (e) => decoderErrors.push(String(e))
    });
    dec.configure({
      codec: "avc1.42E01E",
      optimizeForLatency: true,
      hardwareAcceleration: "prefer-software",
      avc: { format: "annexb" }
    });

    // 1) Static/low-frame startup: feed 1 keyframe + flush() must emit frame #1 cleanly
    dec.decode(new EncodedVideoChunk({ type: chunks[0].type, timestamp: chunks[0].ts, data: chunks[0].data }));
    await dec.flush();
    const decodedAfterFlush = decodedCount;
    const stateAfterFlush = dec.state;

    // 2) Confirm WebCodecs rejects a delta right after flush() (proving decoderNeedsKeyFrame=true is required)
    let deltaPostFlushRejected = false;
    try {
      dec.decode(new EncodedVideoChunk({ type: "delta", timestamp: chunks[1].ts, data: chunks[1].data }));
    } catch {
      deltaPostFlushRejected = true;
    }

    // 3) Live recovery after flush(): feed keyframe #2 + 9 deltas WITHOUT calling flush() again
    decodedCount = 0;
    for (let i = 2; i < chunks.length; i++) {
      dec.decode(new EncodedVideoChunk({ type: chunks[i].type, timestamp: chunks[i].ts, data: chunks[i].data }));
    }
    // Wait briefly for asynchronous WebKit decode pipeline to emit continuous frames without flush()
    await new Promise((r) => setTimeout(r, 150));
    const decodedAfterLiveGop = decodedCount;
    const stateAfterLiveGop = dec.state;
    dec.close();

    webkit.messageHandlers.out.postMessage(JSON.stringify({
      decodedAfterFlush,
      stateAfterFlush,
      deltaPostFlushRejected,
      decodedAfterLiveGop,
      stateAfterLiveGop,
      decoderErrors,
    }));
  } catch (e) {
    webkit.messageHandlers.out.postMessage(JSON.stringify({ error: String(e) }));
  }
})();
`);

    expect(parsed.error).toBeUndefined();
    expect(parsed.decoderErrors).toEqual([]);
    expect(parsed.decodedAfterFlush).toBe(1);
    expect(parsed.stateAfterFlush).toBe('configured');
    expect(parsed.deltaPostFlushRejected).toBe(true);
    // Feeding 10 continuous frames (1 keyframe + 9 deltas) after flush() must stream smoothly without needing another flush()
    expect(parsed.decodedAfterLiveGop).toBeGreaterThanOrEqual(4);
    expect(parsed.stateAfterLiveGop).toBe('configured');
  }, 20000);
});
