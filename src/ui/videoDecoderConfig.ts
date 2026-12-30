/**
 * Shared WebCodecs H.264 Annex-B VideoDecoder tuning and hardware-acceleration fallback.
 * Used by both Cinema (`mediaController.ts`) and Sticky (`StickyOverlayWindow.tsx`).
 */

// Pre-decode lead time absorbs hardware VideoToolbox (1-frame) and software fallback (<=5-frame)
// decode latency before `presentAtPerf`, keeping frame presentation locked to VSync.
export const DECODE_LEAD_MS = 85;
export const MAX_DECODED_QUEUE = 12;

const hwSupportCache = new Map<string, boolean>();

export function buildAnnexBDecoderConfig(
  codec: string,
  preferHardware: boolean
): VideoDecoderConfig {
  return {
    codec,
    optimizeForLatency: true,
    hardwareAcceleration: preferHardware ? 'prefer-hardware' : 'prefer-software',
    avc: { format: 'annexb' },
  } as VideoDecoderConfig;
}

export function getCachedHardwareSupport(codec: string): boolean | undefined {
  return hwSupportCache.get(codec);
}

export function probeHardwareDecodeSupport(codec: string): Promise<boolean> {
  const cached = hwSupportCache.get(codec);
  if (cached !== undefined) return Promise.resolve(cached);
  if (typeof VideoDecoder === 'undefined' || typeof VideoDecoder.isConfigSupported !== 'function') {
    hwSupportCache.set(codec, false);
    return Promise.resolve(false);
  }
  return VideoDecoder.isConfigSupported(buildAnnexBDecoderConfig(codec, true))
    .then((res) => {
      const supported = Boolean(res?.supported);
      hwSupportCache.set(codec, supported);
      return supported;
    })
    .catch(() => {
      hwSupportCache.set(codec, false);
      return false;
    });
}

export function configureAnnexBDecoder(
  decoder: VideoDecoder,
  codec: string,
  preferHardware: boolean
): boolean {
  const cached = hwSupportCache.get(codec);
  const tryHw = preferHardware && cached !== false;
  if (tryHw) {
    try {
      decoder.configure(buildAnnexBDecoderConfig(codec, true));
      if (cached === undefined) {
        void probeHardwareDecodeSupport(codec);
      }
      return true;
    } catch {
      hwSupportCache.set(codec, false);
    }
  }
  decoder.configure(buildAnnexBDecoderConfig(codec, false));
  return false;
}
