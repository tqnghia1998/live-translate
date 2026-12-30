export interface NormalizedCropRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Draws a cropped region of a WebCodecs `VideoFrame` onto a 2D canvas.
 *
 * Uses the 5-argument offset overload `ctx.drawImage(frame, -sx, -sy, srcW, srcH)` on a
 * canvas sized to `(sw, sh)` rather than the 9-argument source-rect overload, because macOS
 * WebKit (`WKWebView`) ignores `(sx, sy, sw, sh)` on `VideoFrame` and stretches the entire
 * uncropped frame into the destination rectangle.
 */
export function drawCroppedVideoFrame(
  canvas: Pick<HTMLCanvasElement, 'width' | 'height'>,
  ctx: Pick<CanvasRenderingContext2D, 'drawImage'>,
  frame: VideoFrame,
  crop: NormalizedCropRect
): void {
  const srcW = frame.displayWidth;
  const srcH = frame.displayHeight;
  if (srcW <= 0 || srcH <= 0) return;

  const sx = Math.max(0, Math.min(srcW - 1, Math.round(crop.left * srcW)));
  const sy = Math.max(0, Math.min(srcH - 1, Math.round(crop.top * srcH)));
  const sw = Math.max(1, Math.min(srcW - sx, Math.round((1 - crop.left - crop.right) * srcW)));
  const sh = Math.max(1, Math.min(srcH - sy, Math.round((1 - crop.top - crop.bottom) * srcH)));

  if (canvas.width !== sw || canvas.height !== sh) {
    canvas.width = sw;
    canvas.height = sh;
  }

  ctx.drawImage(frame, sx === 0 ? 0 : -sx, sy === 0 ? 0 : -sy, srcW, srcH);
}
