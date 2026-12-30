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

const VERT_SRC = `#version 300 es
const vec2 pos[4] = vec2[](vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(1.0, 1.0));
const vec2 uv0[4] = vec2[](vec2(0.0, 1.0), vec2(1.0, 1.0), vec2(0.0, 0.0), vec2(1.0, 0.0));
uniform vec4 u_crop;
out vec2 v_uv;
void main() {
  gl_Position = vec4(pos[gl_VertexID], 0.0, 1.0);
  v_uv = u_crop.xy + uv0[gl_VertexID] * u_crop.zw;
}`;

const FRAG_SRC = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
in vec2 v_uv;
out vec4 outColor;
void main() {
  outColor = texture(u_tex, v_uv);
}`;

/**
 * GPU-accelerated WebGL2 UV-cropped `VideoFrame` renderer with automatic 2D canvas fallback.
 *
 * Sizing the backing store to `min(cropPixels, clientPixels * dpr)` eliminates 33 MB 4K
 * backing-store allocations on small Sticky overlays and avoids GPU backing-store reallocations
 * whenever normalized crop coordinates shift during scrolling or hover-peek.
 */
export class VideoCanvasRenderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private texture: WebGLTexture | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private cropLoc: WebGLUniformLocation | null = null;
  private glLost = false;
  private ctx2d: CanvasRenderingContext2D | null = null;

  private readonly onContextLost = (ev: Event): void => {
    ev.preventDefault();
    this.glLost = true;
  };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.initWebGL2();
    if (!this.gl) {
      this.ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true });
    }
  }

  private initWebGL2(): void {
    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = this.canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        desynchronized: true,
        powerPreference: 'high-performance',
      });
    } catch {
      return;
    }
    if (!gl) return;

    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    const prog = gl.createProgram();
    if (!vs || !fs || !prog) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (prog) gl.deleteProgram(prog);
      return;
    }

    gl.shaderSource(vs, VERT_SRC);
    gl.compileShader(vs);
    gl.shaderSource(fs, FRAG_SRC);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS) || !gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      gl.deleteProgram(prog);
      return;
    }

    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return;
    }

    const tex = gl.createTexture();
    const vao = gl.createVertexArray();
    if (!tex || !vao) {
      if (tex) gl.deleteTexture(tex);
      if (vao) gl.deleteVertexArray(vao);
      gl.deleteProgram(prog);
      return;
    }

    gl.bindVertexArray(vao);
    gl.useProgram(prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const texLoc = gl.getUniformLocation(prog, 'u_tex');
    if (texLoc) gl.uniform1i(texLoc, 0);

    this.gl = gl;
    this.program = prog;
    this.texture = tex;
    this.vao = vao;
    this.cropLoc = gl.getUniformLocation(prog, 'u_crop');
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
  }

  get isWebGL(): boolean {
    return this.gl !== null && !this.glLost;
  }

  draw(frame: VideoFrame, crop: NormalizedCropRect): boolean {
    const srcW = frame.displayWidth;
    const srcH = frame.displayHeight;
    if (srcW <= 0 || srcH <= 0) return false;

    if (this.gl && !this.glLost && this.program && this.texture && this.vao) {
      const gl = this.gl;
      const uLeft = Math.max(0, Math.min(0.99, crop.left));
      const uTop = Math.max(0, Math.min(0.99, crop.top));
      const uW = Math.max(1 / srcW, Math.min(1 - uLeft, 1 - crop.left - crop.right));
      const uH = Math.max(1 / srcH, Math.min(1 - uTop, 1 - crop.top - crop.bottom));

      const cropPxW = Math.max(1, Math.round(uW * srcW));
      const cropPxH = Math.max(1, Math.round(uH * srcH));
      const cw = this.canvas.clientWidth;
      const ch = this.canvas.clientHeight;
      let targetW = cropPxW;
      let targetH = cropPxH;
      if (cw > 0 && ch > 0) {
        const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
        targetW = Math.min(cropPxW, Math.max(1, Math.round(cw * dpr)));
        targetH = Math.min(cropPxH, Math.max(1, Math.round(ch * dpr)));
      }
      if (
        this.canvas.width === 0 ||
        this.canvas.height === 0 ||
        Math.abs(this.canvas.width - targetW) >= 2 ||
        Math.abs(this.canvas.height - targetH) >= 2
      ) {
        this.canvas.width = targetW;
        this.canvas.height = targetH;
      }

      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.bindVertexArray(this.vao);
      gl.useProgram(this.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      if (this.cropLoc) {
        gl.uniform4f(this.cropLoc, uLeft, uTop, uW, uH);
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return true;
    }

    if (this.ctx2d) {
      drawCroppedVideoFrame(this.canvas, this.ctx2d, frame, crop);
      return true;
    }
    return false;
  }

  clear(): void {
    if (this.gl && !this.glLost) {
      this.gl.clearColor(0, 0, 0, 1);
      this.gl.clear(this.gl.COLOR_BUFFER_BIT);
    } else if (this.ctx2d && this.canvas.width > 0 && this.canvas.height > 0) {
      this.ctx2d.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    if (this.gl) {
      try {
        if (this.texture) this.gl.deleteTexture(this.texture);
        if (this.program) this.gl.deleteProgram(this.program);
        if (this.vao) this.gl.deleteVertexArray(this.vao);
      } catch {
        // Ignore already-lost context
      }
    }
    this.gl = null;
    this.program = null;
    this.texture = null;
    this.vao = null;
    this.cropLoc = null;
    this.ctx2d = null;
  }
}
