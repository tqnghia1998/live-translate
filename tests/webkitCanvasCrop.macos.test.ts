import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { drawCroppedVideoFrame } from '../src/ui/videoCrop';

const isMac = process.platform === 'darwin';

describe.skipIf(!isMac)('WebKit (WKWebView) VideoFrame canvas cropping regression', () => {
  it('crops a real H.264 VideoDecoder VideoFrame accurately in macOS WKWebView', () => {
    const drawHelperSource = drawCroppedVideoFrame.toString();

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
</script>
"""#

wv.loadHTMLString(html, baseURL: nil)
DispatchQueue.main.asyncAfter(deadline: .now() + 8) {
    print("RESULT:{\\"error\\":\\"timeout\\"}")
    exit(1)
}
app.run()
`;

    const stdout = execFileSync('swift', ['-'], {
      input: swiftProgram,
      encoding: 'utf8',
      timeout: 15000,
    });
    const line = stdout
      .split('\n')
      .find((entry) => entry.startsWith('RESULT:'));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line!.slice('RESULT:'.length)) as {
      error?: string;
      width: number;
      height: number;
      tl: number[];
      tr: number[];
      bl: number[];
      br: number[];
      mid: number[];
    };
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
  }, 20000);
});
