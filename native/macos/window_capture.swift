import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ScreenCaptureKit
import VideoToolbox

// MARK: - Stderr NDJSON Status Events

func emitEvent(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict),
       var line = String(data: data, encoding: .utf8)
    {
        line += "\n"
        if let bytes = line.data(using: .utf8) {
            FileHandle.standardError.write(bytes)
        }
    }
}

// Shared serial stdout queue prevents packet interleaving across live encoder swaps on resize
private let sharedVideoStdoutQueue = DispatchQueue(
    label: "com.universal.translator.video-stdout",
    qos: .userInteractive
)

// MARK: - Hardware VideoToolbox H.264 Annex-B Encoder

final class AnnexBH264Encoder: @unchecked Sendable {
    private var session: VTCompressionSession?
    let width: Int32
    let height: Int32
    private let fps: Int32
    private let pendingLock = NSLock()
    private var pendingWrites = 0
    private var frameIndex: Int64 = 0
    private var stopped = false

    init(width: Int32, height: Int32, fps: Int32) throws {
        self.width = max(160, width & ~1)
        self.height = max(90, height & ~1)
        self.fps = fps

        let encoderSpec: [String: Any] = [
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder as String: true,
        ]

        var created: VTCompressionSession?
        let status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: self.width,
            height: self.height,
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: encoderSpec as CFDictionary,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: nil,
            refcon: nil,
            compressionSessionOut: &created
        )

        guard status == noErr, let sess = created else {
            throw NSError(
                domain: "WindowCapture",
                code: Int(status),
                userInfo: [NSLocalizedDescriptionKey: "VTCompressionSessionCreate failed (\(status))"]
            )
        }

        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxFrameDelayCount, value: NSNumber(value: 0))
        // Constrained Baseline (CAVLC, zero B-frames) encodes via hardware VideoToolbox and decodes
        // ultra-fast in zero-reorder WebCodecs FFmpeg SIMD with 0ms keyframe stalls and minimal CPU.
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
        let keyInterval = max(30, fps * 2)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: keyInterval))
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 2.0))
        // Scale bitrate cleanly: 18 Mbps for Retina/QHD/4K, 10 Mbps for 1080p60, 4 Mbps for 720p/30fps low-spec mode
        let targetBitrate: Int
        if self.width <= 1280 || fps <= 30 {
            targetBitrate = 4_000_000
        } else if self.width <= 1920 {
            targetBitrate = 10_000_000
        } else {
            targetBitrate = 18_000_000
        }
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: targetBitrate))
        // Cap instantaneous 1s IDR/motion bursts to 1.5x average bitrate so 64 KB stdout pipe stays smooth
        let maxBytesPerSec = Double(targetBitrate) * 1.5 / 8.0
        VTSessionSetProperty(
            sess,
            key: kVTCompressionPropertyKey_DataRateLimits,
            value: [NSNumber(value: maxBytesPerSec), NSNumber(value: 1.0)] as CFArray
        )

        // Explicit BT.709 colorimetry tags for accurate colors in WebCodecs VideoDecoder
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ColorPrimaries, value: kCVImageBufferColorPrimaries_ITU_R_709_2)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_TransferFunction, value: kCVImageBufferTransferFunction_ITU_R_709_2)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_YCbCrMatrix, value: kCVImageBufferYCbCrMatrix_ITU_R_709_2)

        VTCompressionSessionPrepareToEncodeFrames(sess)

        self.session = sess
    }

    private var forceNextKeyFrame = false
    private var waitingForKeyFrame = false
    private var lastEncodedEpochMs: Int64 = 0

    func requestKeyFrame() {
        pendingLock.lock()
        forceNextKeyFrame = true
        pendingLock.unlock()
    }

    func encode(pixelBuffer: CVPixelBuffer, pts: CMTime, capturedEpochMs: Int64) {
        guard !stopped, let sess = session else { return }
        let idx = frameIndex
        frameIndex += 1

        var frameProps: CFDictionary? = nil
        pendingLock.lock()
        let needForcedIdr = forceNextKeyFrame
        if needForcedIdr { forceNextKeyFrame = false }
        pendingLock.unlock()

        let resumedAfterIdleGap = lastEncodedEpochMs > 0 && capturedEpochMs - lastEncodedEpochMs >= 800
        lastEncodedEpochMs = capturedEpochMs

        if needForcedIdr || resumedAfterIdleGap || idx % Int64(max(30, fps * 2)) == 0 {
            frameProps = [kVTEncodeFrameOptionKey_ForceKeyFrame as String: true] as CFDictionary
        }

        let sec = pts.seconds
        let timestampUs = sec.isFinite ? Int64(sec * 1_000_000.0) : capturedEpochMs * 1000
        var infoFlags = VTEncodeInfoFlags()

        VTCompressionSessionEncodeFrame(
            sess,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: pts,
            duration: CMTime(value: 1, timescale: fps),
            frameProperties: frameProps,
            infoFlagsOut: &infoFlags
        ) { [weak self] status, _, sampleBuffer in
            guard let self, !self.stopped, status == noErr, let sb = sampleBuffer else { return }
            self.handleEncodedSampleBuffer(sb, timestampUs: timestampUs, capturedEpochMs: capturedEpochMs)
        }
    }

    private func handleEncodedSampleBuffer(
        _ sampleBuffer: CMSampleBuffer,
        timestampUs: Int64,
        capturedEpochMs: Int64
    ) {
        guard let dataBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }

        // Detect keyframe
        var isKeyFrame = true
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
           let first = attachments.first,
           let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool
        {
            isKeyFrame = !notSync
        }

        // Gate backpressure & GOP recovery BEFORE allocating/copying Annex-B bytes:
        // once any P-frame is dropped, drop all subsequent in-flight P-frames until the next IDR arrives
        // so WebCodecs never decodes macroblock-corrupted references.
        pendingLock.lock()
        if !isKeyFrame && (waitingForKeyFrame || pendingWrites >= 24) {
            if !waitingForKeyFrame {
                waitingForKeyFrame = true
                forceNextKeyFrame = true
            }
            pendingLock.unlock()
            return
        }
        if isKeyFrame {
            waitingForKeyFrame = false
        }
        pendingLock.unlock()

        // Convert AVCC length-prefixed NALUs into a single pre-sized packet buffer (zero second copy):
        // [uint32 LE payloadLen][int64 LE timestampUs][int64 LE capturedEpochMs][uint8 flags][annexB bytes]
        var totalLength: Int = 0
        var rawPtr: UnsafeMutablePointer<Int8>?
        guard CMBlockBufferGetDataPointer(
            dataBuffer,
            atOffset: 0,
            lengthAtOffsetOut: nil,
            totalLengthOut: &totalLength,
            dataPointerOut: &rawPtr
        ) == noErr, let basePtr = rawPtr else { return }

        var packet = Data(capacity: 21 + totalLength + 64)
        var lenPlaceholder: UInt32 = 0
        var tsLE = timestampUs.littleEndian
        var capLE = capturedEpochMs.littleEndian
        var flags: UInt8 = isKeyFrame ? 1 : 0
        withUnsafeBytes(of: &lenPlaceholder) { packet.append(contentsOf: $0) }
        withUnsafeBytes(of: &tsLE) { packet.append(contentsOf: $0) }
        withUnsafeBytes(of: &capLE) { packet.append(contentsOf: $0) }
        packet.append(&flags, count: 1)

        let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]

        // Prepend SPS & PPS before every keyframe for self-contained Annex-B decoding in WebCodecs
        if isKeyFrame, let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer) {
            var paramCount: Int = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                formatDesc,
                parameterSetIndex: 0,
                parameterSetPointerOut: nil,
                parameterSetSizeOut: nil,
                parameterSetCountOut: &paramCount,
                nalUnitHeaderLengthOut: nil
            )
            for i in 0..<paramCount {
                var ptr: UnsafePointer<UInt8>?
                var size: Int = 0
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    formatDesc,
                    parameterSetIndex: i,
                    parameterSetPointerOut: &ptr,
                    parameterSetSizeOut: &size,
                    parameterSetCountOut: nil,
                    nalUnitHeaderLengthOut: nil
                ) == noErr, let p = ptr, size > 0 {
                    packet.append(contentsOf: startCode)
                    packet.append(p, count: size)
                }
            }
        }

        let u8Ptr = UnsafeRawPointer(basePtr).assumingMemoryBound(to: UInt8.self)
        var offset = 0
        while offset + 4 <= totalLength {
            let naluLen =
                (Int(u8Ptr[offset]) << 24)
                | (Int(u8Ptr[offset + 1]) << 16)
                | (Int(u8Ptr[offset + 2]) << 8)
                | Int(u8Ptr[offset + 3])
            offset += 4
            guard naluLen > 0, offset + naluLen <= totalLength else { break }
            packet.append(contentsOf: startCode)
            packet.append(u8Ptr.advanced(by: offset), count: naluLen)
            offset += naluLen
        }

        let payloadLen = packet.count - 21
        guard payloadLen > 0 else { return }
        var lenLE = UInt32(payloadLen).littleEndian
        withUnsafeBytes(of: &lenLE) { rawLen in
            packet.replaceSubrange(0..<4, with: rawLen)
        }

        pendingLock.lock()
        pendingWrites += 1
        pendingLock.unlock()

        sharedVideoStdoutQueue.async {
            defer {
                self.pendingLock.lock()
                self.pendingWrites = max(0, self.pendingWrites - 1)
                self.pendingLock.unlock()
            }
            packet.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.baseAddress else { return }
                var remaining = rawBuf.count
                var writtenTotal = 0
                while remaining > 0 {
                    let w = Darwin.write(STDOUT_FILENO, base.advanced(by: writtenTotal), remaining)
                    if w <= 0 {
                        if errno == EINTR { continue }
                        Darwin.exit(0)
                    }
                    writtenTotal += w
                    remaining -= w
                }
            }
        }
    }

    func stop() {
        stopped = true
        if let sess = session {
            VTCompressionSessionInvalidate(sess)
            session = nil
        }
    }
}

// MARK: - Zoom Stage Content Region Detector (Shared Screen + Speaker Panel Only)

private struct NormalizedContentRect {
    let left: Double
    let top: Double
    let right: Double
    let bottom: Double

    func approxEquals(_ other: NormalizedContentRect, tol: Double) -> Bool {
        return abs(left - other.left) <= tol
            && abs(top - other.top) <= tol
            && abs(right - other.right) <= tol
            && abs(bottom - other.bottom) <= tol
    }
}

/// Detects the active video stage rectangle (shared screen + speaker panel) inside a Zoom window,
/// excluding the top tab/title bar, any docked right sidebar (Chat / Participants / Notes / Apps),
/// and Zoom's floating top/bottom meeting control bars. Operates directly on the NV12 Y-plane.
private final class ZoomStageContentDetector {
    private var lastSampleMs: Int64 = 0
    private var lastFrameW: Int = 0
    private var lastFrameH: Int = 0
    private var stableRect: NormalizedContentRect? = nil
    private var stableSidebarRight: Double = 1.0
    private var pendingRect: NormalizedContentRect? = nil
    private var pendingCount: Int = 0
    private var lastEmitted: NormalizedContentRect? = nil
    private var grid = [UInt8](repeating: 0, count: 240 * 135)

    // Precomputed 256-byte video-range Y -> full-range luma LUT (eliminates 32,400 divisions/sample)
    private static let yToLumaLut: [UInt8] = (0..<256).map { v in
        if v <= 16 { return 0 }
        if v >= 235 { return 255 }
        return UInt8((v - 16) * 255 / 219)
    }

    @inline(__always)
    private static func videoYToLuma(_ y: UInt8) -> Int {
        return Int(yToLumaLut[Int(y)])
    }

    func reset() {
        lastSampleMs = 0
        stableRect = nil
        stableSidebarRight = 1.0
        pendingRect = nil
        pendingCount = 0
        lastEmitted = nil
    }

    func inspect(pixelBuffer: CVPixelBuffer, nowMs: Int64, pointWidth: Double) -> NormalizedContentRect? {
        guard nowMs - lastSampleMs >= 250 else { return nil }
        lastSampleMs = nowMs

        guard CVPixelBufferGetPlaneCount(pixelBuffer) >= 1 else { return nil }
        guard CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

        guard let baseRaw = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0) else { return nil }
        let srcW = CVPixelBufferGetWidthOfPlane(pixelBuffer, 0)
        let srcH = CVPixelBufferGetHeightOfPlane(pixelBuffer, 0)
        let bytesPerRow = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
        guard srcW >= 160, srcH >= 90, bytesPerRow >= srcW else { return nil }

        if srcW != lastFrameW || srcH != lastFrameH {
            lastFrameW = srcW
            lastFrameH = srcH
            reset()
            lastSampleMs = nowMs
        }

        let ptr = baseRaw.assumingMemoryBound(to: UInt8.self)
        @inline(__always)
        func lumaAt(_ sx: Int, _ sy: Int) -> Int {
            let cx = max(0, min(srcW - 1, sx))
            let cy = max(0, min(srcH - 1, sy))
            return Self.videoYToLuma(ptr[cy * bytesPerRow + cx])
        }

        let gw = 240
        let gh = 135
        let lut = Self.yToLumaLut
        for gy in 0..<gh {
            let sy = (gy * srcH) / gh
            let rowOff = sy * bytesPerRow
            let dstOff = gy * gw
            for gx in 0..<gw {
                let sx = (gx * srcW) / gw
                grid[dstOff + gx] = lut[Int(ptr[rowOff + sx])]
            }
        }
        @inline(__always)
        func gpx(_ x: Int, _ y: Int) -> Int { Int(grid[y * gw + x]) }

        // 1. Detect top chrome bar (macOS titlebar + Zoom meeting tab strip) transitioning into dark stage
        let maxTopRows = max(2, Int(Double(gh) * 0.10))
        var stageTop = 0
        var sawChrome = false
        var blackStreak = 0
        let topXStart = Int(Double(gw) * 0.05)
        let topXEnd = Int(Double(gw) * 0.60)
        for y in 0..<maxTopRows {
            var vals: [Int] = []
            vals.reserveCapacity(topXEnd - topXStart)
            for x in topXStart..<topXEnd { vals.append(gpx(x, y)) }
            vals.sort()
            let p25 = vals[vals.count / 4]
            let isChromeRow = (p25 >= 16 && p25 <= 60) || p25 >= 210
            if isChromeRow {
                sawChrome = true
                blackStreak = 0
            } else if sawChrome && p25 <= 14 {
                blackStreak += 1
                if blackStreak >= 2 {
                    stageTop = y - 1
                    break
                }
            } else {
                sawChrome = false
                blackStreak = 0
            }
        }

        // 2. Detect docked right sidebar (Chat / Participants / Notes / Apps)
        var stageRight = gw
        let sideYStart = min(gh - 2, stageTop + 2)
        let sideYEnd = max(sideYStart + 1, gh - 2)
        let sideRows = sideYEnd - sideYStart
        var edgeSamples: [Int] = []
        let edgeStartX = max(0, gw - max(3, gw / 35))
        edgeSamples.reserveCapacity((gw - edgeStartX) * sideRows)
        for x in edgeStartX..<gw {
            for y in sideYStart..<sideYEnd { edgeSamples.append(gpx(x, y)) }
        }
        edgeSamples.sort()
        let edgeBg = edgeSamples.isEmpty ? 0 : edgeSamples[edgeSamples.count / 2]
        let edgeNonBlack = Double(edgeSamples.filter { $0 >= 20 }.count) / Double(max(1, edgeSamples.count))
        let edgeBgMatch = Double(edgeSamples.filter { abs($0 - edgeBg) <= 8 }.count) / Double(max(1, edgeSamples.count))

        if edgeBg >= 22 && edgeNonBlack >= 0.90 && edgeBgMatch >= 0.55 {
            let minSidebarX = Int(Double(gw) * 0.50)
            var leftEdge = gw
            for x in stride(from: gw - 1, through: minSidebarX, by: -1) {
                var nonBlack = 0
                var bgMatch = 0
                for y in sideYStart..<sideYEnd {
                    let v = gpx(x, y)
                    if v >= 20 { nonBlack += 1 }
                    if abs(v - edgeBg) <= 10 { bgMatch += 1 }
                }
                let nbFrac = Double(nonBlack) / Double(sideRows)
                let bgFrac = Double(bgMatch) / Double(sideRows)
                if nbFrac >= 0.88 && bgFrac >= 0.38 {
                    leftEdge = x
                } else {
                    break
                }
            }
            let sidebarFrac = Double(gw - leftEdge) / Double(gw)
            let sidebarPt = sidebarFrac * pointWidth
            // Verify a genuine dark stage/gutter immediately left of the sidebar seam
            // (eliminates false positives on full-bleed white PowerPoint slides)
            var hasStageGutter = false
            for gx in max(0, leftEdge - 3)..<leftEdge {
                var darkRows = 0
                for y in sideYStart..<sideYEnd {
                    if gpx(gx, y) <= 18 { darkRows += 1 }
                }
                if Double(darkRows) / Double(sideRows) >= 0.35 {
                    hasStageGutter = true
                    break
                }
            }
            if hasStageGutter && sidebarFrac >= 0.10 && sidebarFrac <= 0.45
                && (pointWidth <= 0 || (sidebarPt >= 210 && sidebarPt <= 580))
            {
                stageRight = leftEdge
            }
        }

        // Refine stageRight at 2px resolution on the Y-plane
        let cellW = max(1, (srcW + gw - 1) / gw)
        let cellH = max(1, (srcH + gh - 1) / gh)
        var stageRightPx = stageRight >= gw ? srcW : (stageRight * srcW) / gw
        let stageTopPx = (stageTop * srcH) / gh
        if stageRight < gw {
            let searchLo = max(0, stageRightPx - cellW * 2)
            let searchHi = min(srcW - 1, stageRightPx + cellW * 2)
            let fineStepY = max(4, (srcH - stageTopPx) / 60)
            var refined = stageRightPx
            for sx in stride(from: searchHi, through: searchLo, by: -2) {
                var nonBlack = 0
                var bgMatch = 0
                var samples = 0
                for sy in stride(from: stageTopPx + 4, to: srcH - 4, by: fineStepY) {
                    let v = lumaAt(sx, sy)
                    if v >= 20 { nonBlack += 1 }
                    if abs(v - edgeBg) <= 10 { bgMatch += 1 }
                    samples += 1
                }
                if samples > 0
                    && Double(nonBlack) / Double(samples) >= 0.88
                    && Double(bgMatch) / Double(samples) >= 0.38
                {
                    refined = sx
                } else {
                    break
                }
            }
            stageRightPx = refined
        }

        // 3. Detect active vertical video bands inside stage [0..<stageRight, stageTop..<gh]
        let minActiveCols = max(3, Int(Double(stageRight) * 0.03))
        var rowActive = [Bool](repeating: false, count: gh)
        for y in stageTop..<gh {
            var active = 0
            for x in 0..<stageRight {
                if gpx(x, y) > 16 { active += 1 }
            }
            rowActive[y] = active >= minActiveCols
        }

        let maxGap = max(2, Int(Double(gh) * 0.02))
        var bands: [(Int, Int)] = []
        var scanY = stageTop
        while scanY < gh {
            if !rowActive[scanY] { scanY += 1; continue }
            let start = scanY
            var end = scanY
            var gap = 0
            scanY += 1
            while scanY < gh {
                if rowActive[scanY] { end = scanY; gap = 0 }
                else { gap += 1; if gap > maxGap { break } }
                scanY += 1
            }
            bands.append((start, end))
        }

        // Exclude thin floating Zoom top banner ("You are viewing...") and bottom meeting toolbar
        // when separated by black stage from the main shared-screen/speaker video band.
        let maxBandH = bands.map { $0.1 - $0.0 + 1 }.max() ?? 0
        let filteredBands = bands.filter { b in
            let bh = b.1 - b.0 + 1
            if bands.count > 1 && bh < maxBandH {
                let nearTop = (b.0 - stageTop) <= max(3, Int(Double(gh) * 0.04))
                let nearBot = (gh - 1 - b.1) <= max(3, Int(Double(gh) * 0.04))
                if nearTop && Double(bh) < Double(gh) * 0.065 { return false }
                if nearBot && Double(bh) < Double(gh) * 0.085 { return false }
            }
            return bh >= max(3, Int(Double(gh) * 0.04))
        }
        let kept = filteredBands.isEmpty ? bands : filteredBands

        let candidate: NormalizedContentRect
        let sidebarRightNorm = Double(stageRightPx) / Double(srcW)

        if kept.isEmpty {
            // Almost completely black frame (e.g. fade-to-black): hold previous stable content box!
            if let prev = stableRect {
                candidate = NormalizedContentRect(
                    left: max(0.0, min(prev.left, sidebarRightNorm - 0.15)),
                    top: prev.top,
                    right: min(prev.right, sidebarRightNorm),
                    bottom: prev.bottom
                )
            } else {
                candidate = NormalizedContentRect(
                    left: 0,
                    top: Double(stageTopPx) / Double(srcH),
                    right: sidebarRightNorm,
                    bottom: 1.0
                )
            }
        } else {
            let coarseTop = kept.map(\.0).min() ?? stageTop
            let coarseBot = (kept.map(\.1).max() ?? (gh - 1)) + 1

            let cRows = max(1, coarseBot - coarseTop)
            let minActiveRows = max(2, Int(Double(cRows) * 0.03))
            var coarseLeft = 0
            for x in 0..<stageRight {
                var active = 0
                for yy in coarseTop..<coarseBot { if gpx(x, yy) > 16 { active += 1 } }
                if active >= minActiveRows { coarseLeft = x; break }
            }
            var coarseRight = stageRight
            for x in stride(from: stageRight - 1, through: coarseLeft, by: -1) {
                var active = 0
                for yy in coarseTop..<coarseBot { if gpx(x, yy) > 16 { active += 1 } }
                if active >= minActiveRows { coarseRight = x + 1; break }
            }

            // Refine vertical and horizontal edges at 2px resolution on the Y-plane
            let fineStepX = max(4, stageRightPx / 80)
            let minFineCols = max(3, Int(Double(max(1, stageRightPx / fineStepX)) * 0.03))
            func rowHasContent(_ sy: Int) -> Bool {
                var active = 0
                for sx in stride(from: 0, to: stageRightPx, by: fineStepX) {
                    if lumaAt(sx, sy) > 16 { active += 1 }
                }
                return active >= minFineCols
            }

            var topPx = (coarseTop * srcH) / gh
            let topLo = max(stageTopPx, topPx - cellH * 2)
            let topHi = min(srcH - 1, topPx + cellH * 2)
            for sy in stride(from: topLo, through: topHi, by: 2) {
                if rowHasContent(sy) { topPx = sy; break }
            }

            var botPx = min(srcH, (coarseBot * srcH) / gh)
            let botLo = max(topPx + 2, botPx - cellH * 2)
            let botHi = min(srcH - 1, botPx + cellH * 2)
            for sy in stride(from: botHi, through: botLo, by: -2) {
                if rowHasContent(sy) { botPx = min(srcH, sy + 2); break }
            }

            let fineStepY = max(4, max(1, botPx - topPx) / 60)
            let minFineRows = max(2, Int(Double(max(1, (botPx - topPx) / fineStepY)) * 0.03))
            func colHasContent(_ sx: Int) -> Bool {
                var active = 0
                for sy in stride(from: topPx, to: botPx, by: fineStepY) {
                    if lumaAt(sx, sy) > 16 { active += 1 }
                }
                return active >= minFineRows
            }

            var leftPx = (coarseLeft * srcW) / gw
            let leftLo = max(0, leftPx - cellW * 2)
            let leftHi = min(stageRightPx - 1, leftPx + cellW * 2)
            for sx in stride(from: leftLo, through: leftHi, by: 2) {
                if colHasContent(sx) { leftPx = sx; break }
            }

            var rightPx = min(stageRightPx, (coarseRight * srcW) / gw)
            let rightLo = max(leftPx + 2, rightPx - cellW * 2)
            let rightHi = min(stageRightPx - 1, rightPx + cellW * 2)
            for sx in stride(from: rightHi, through: rightLo, by: -2) {
                if colHasContent(sx) { rightPx = min(stageRightPx, sx + 2); break }
            }

            // Snap nearly-flush horizontal edges cleanly to left window edge / right sidebar seam
            if Double(leftPx) / Double(srcW) <= 0.02 { leftPx = 0 }
            if Double(stageRightPx - rightPx) / Double(srcW) <= 0.025 { rightPx = stageRightPx }

            let candW = Double(rightPx - leftPx) / Double(srcW)
            let candH = Double(botPx - topPx) / Double(srcH)
            if candW < 0.15 || candH < 0.12 {
                // Dark/transient frame -> keep previous stable rect
                if let prev = stableRect {
                    candidate = NormalizedContentRect(
                        left: max(0.0, min(prev.left, sidebarRightNorm - 0.15)),
                        top: prev.top,
                        right: min(prev.right, sidebarRightNorm),
                        bottom: prev.bottom
                    )
                } else {
                    candidate = NormalizedContentRect(
                        left: 0,
                        top: Double(stageTopPx) / Double(srcH),
                        right: sidebarRightNorm,
                        bottom: 1.0
                    )
                }
            } else {
                candidate = NormalizedContentRect(
                    left: Double(leftPx) / Double(srcW),
                    top: Double(topPx) / Double(srcH),
                    right: Double(rightPx) / Double(srcW),
                    bottom: Double(botPx) / Double(srcH)
                )
            }
        }

        // 4. Temporal hysteresis: respond fast to sidebar toggle or expansion; hold shrinks for ~1.5s
        //    so dark video transitions never bounce the overlay.
        guard let current = stableRect else {
            stableRect = candidate
            stableSidebarRight = sidebarRightNorm
            lastEmitted = candidate
            return candidate
        }

        if candidate.approxEquals(current, tol: 0.008) {
            pendingRect = nil
            pendingCount = 0
            return nil
        }

        let sidebarChanged = abs(sidebarRightNorm - stableSidebarRight) >= 0.03
        let expanding = candidate.left < current.left - 0.008
            || candidate.top < current.top - 0.008
            || candidate.right > current.right + 0.008
            || candidate.bottom > current.bottom + 0.008
        let neededSamples = (sidebarChanged || expanding) ? 2 : 6

        if let pending = pendingRect, candidate.approxEquals(pending, tol: 0.015) {
            pendingCount += 1
        } else {
            pendingRect = candidate
            pendingCount = 1
        }

        if pendingCount >= neededSamples {
            stableRect = candidate
            stableSidebarRight = sidebarRightNorm
            pendingRect = nil
            pendingCount = 0
            if let emitted = lastEmitted, candidate.approxEquals(emitted, tol: 0.004) {
                return nil
            }
            lastEmitted = candidate
            return candidate
        }
        return nil
    }
}

// MARK: - ScreenCaptureKit Cursor-Free Window Streamer

@available(macOS 12.3, *)
final class WindowCaptureController: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let targetPid: pid_t
    private let targetWindowId: CGWindowID?
    private let targetFps: Int32
    private let maxOutWidth: Double
    private let maxOutHeight: Double
    private let requireWindow: Bool
    private let detectContentRect: Bool
    private let contentDetector = ZoomStageContentDetector()

    private var stream: SCStream?
    private var encoder: AnnexBH264Encoder?
    private let sampleQueue = DispatchQueue(label: "com.universal.translator.sck-frames", qos: .userInteractive)
    private let contentDetectQueue = DispatchQueue(label: "com.universal.translator.content-detect", qos: .utility)
    private let utilityQueue = DispatchQueue(label: "com.universal.translator.window-util", qos: .utility)
    private let asyncStateLock = NSLock()
    private var contentDetectBusy = false
    private var lastContentDispatchMs: Int64 = 0
    private var resizeCheckBusy = false
    private var activeWindowId: CGWindowID = 0
    private var currentOutW: Int32 = 0
    private var currentOutH: Int32 = 0
    private var currentPointWidth: Double = 0
    private var lastResizeCheckMs: Int64 = 0
    private var isReconfiguring = false
    private var stopped = false

    fileprivate init(
        targetPid: pid_t,
        targetWindowId: CGWindowID?,
        fps: Int32,
        maxWidth: Int32,
        maxHeight: Int32,
        requireWindow: Bool,
        detectContentRect: Bool
    ) {
        self.targetPid = targetPid
        self.targetWindowId = targetWindowId
        self.targetFps = fps
        self.maxOutWidth = Double(max(640, min(3840, maxWidth)))
        self.maxOutHeight = Double(max(360, min(2160, maxHeight)))
        self.requireWindow = requireWindow
        self.detectContentRect = detectContentRect
    }

    private static func screenForCGWindowRect(_ frame: CGRect) -> NSScreen? {
        // CGWindowBounds uses CoreGraphics top-left coordinates; NSScreen.frame uses AppKit bottom-left coordinates.
        let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
        let appKitCenter = CGPoint(x: frame.midX, y: mainHeight - frame.midY)
        return NSScreen.screens.first(where: { $0.frame.contains(appKitCenter) })
    }

    private static func displayScaleForRect(_ frame: CGRect) -> Double {
        if let screen = screenForCGWindowRect(frame) {
            return max(1.0, min(2.0, Double(screen.backingScaleFactor)))
        }
        return max(1.0, min(2.0, Double(NSScreen.main?.backingScaleFactor ?? 2.0)))
    }

    private static func displayMaxFpsForRect(_ frame: CGRect) -> Int32 {
        // Cap at 60fps even on 120Hz ProMotion displays (video/calls are 24-60fps; 120fps doubles CPU/IPC for duplicate frames)
        if let screen = screenForCGWindowRect(frame) {
            return Int32(max(30, min(60, screen.maximumFramesPerSecond)))
        }
        let mainFps = NSScreen.main?.maximumFramesPerSecond ?? 60
        return Int32(max(30, min(60, mainFps)))
    }

    private static func computeOutputSize(
        pointWidth: Double,
        pointHeight: Double,
        scaleFactor: Double,
        maxWidth: Double = 3840.0,
        maxHeight: Double = 2160.0
    ) -> (Int32, Int32) {
        let clampedScale = max(1.0, min(2.0, scaleFactor))
        let srcW = max(160.0, pointWidth * clampedScale)
        let srcH = max(90.0, pointHeight * clampedScale)
        let fit = min(1.0, min(maxWidth / srcW, maxHeight / srcH))
        let outW = Int32(max(160, Int(srcW * fit) & ~1))
        let outH = Int32(max(90, Int(srcH * fit) & ~1))
        return (outW, outH)
    }

    private static func queryWindowBounds(_ windowId: CGWindowID) -> CGRect? {
        guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowId) as? [[String: Any]],
              let info = list.first,
              let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: boundsDict),
              rect.width >= 120, rect.height >= 80
        else {
            return nil
        }
        return rect
    }

    private func buildStreamConfig(width: Int32, height: Int32, fps: Int32) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.width = Int(width)
        config.height = Int(height)
        // Match VideoToolbox ExpectedFrameRate directly (avoids fps+2 beat jitter)
        config.minimumFrameInterval = CMTime(value: 1, timescale: max(fps, 15))
        // Native VideoToolbox hardware NV12 + BT.709 -> matches H.264 colorimetry directly
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.colorSpaceName = CGColorSpace.itur_709
        config.scalesToFit = true
        config.capturesAudio = false
        // Extra pool slot when async content_rect inspection holds a CVPixelBuffer briefly
        config.queueDepth = detectContentRect ? 5 : 4
        if #available(macOS 14.0, *) {
            config.captureResolution = .best
        }
        // CRITICAL: Strip hardware mouse cursor natively at macOS compositor level!
        config.showsCursor = false
        return config
    }

    func start() async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(
            false,
            onScreenWindowsOnly: true
        )

        var chosenWindow: SCWindow?
        if let wantedId = targetWindowId {
            chosenWindow = content.windows.first {
                $0.windowID == wantedId && $0.owningApplication?.processID == targetPid
            }
        }
        if chosenWindow == nil && !requireWindow {
            let candidates = content.windows.filter { win in
                win.owningApplication?.processID == targetPid
                    && win.windowLayer == 0
                    && win.frame.width >= 120
                    && win.frame.height >= 80
            }
            chosenWindow = candidates.max(by: {
                ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height)
            })
        }

        guard let window = chosenWindow else {
            throw NSError(
                domain: "WindowCapture",
                code: 404,
                userInfo: [
                    NSLocalizedDescriptionKey:
                        "No visible on-screen window found for PID \(targetPid). Ensure the target app is not minimized."
                ]
            )
        }

        self.activeWindowId = window.windowID
        let initialBounds = Self.queryWindowBounds(window.windowID) ?? window.frame
        self.currentPointWidth = Double(initialBounds.width)
        let displayScale = Self.displayScaleForRect(initialBounds)
        let effectiveFps = min(targetFps, Self.displayMaxFpsForRect(initialBounds))
        let (outW, outH) = Self.computeOutputSize(
            pointWidth: Double(initialBounds.width),
            pointHeight: Double(initialBounds.height),
            scaleFactor: displayScale,
            maxWidth: maxOutWidth,
            maxHeight: maxOutHeight
        )
        self.currentOutW = outW
        self.currentOutH = outH

        let enc = try AnnexBH264Encoder(width: outW, height: outH, fps: effectiveFps)
        self.encoder = enc

        let filter = SCContentFilter(desktopIndependentWindow: window)
        let config = buildStreamConfig(width: outW, height: outH, fps: effectiveFps)

        let scStream = SCStream(filter: filter, configuration: config, delegate: self)
        try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: sampleQueue)
        try await scStream.startCapture()
        self.stream = scStream

        emitEvent([
            "type": "ready",
            "width": Int(enc.width),
            "height": Int(enc.height),
            "fps": Int(effectiveFps),
            "windowId": Int(window.windowID),
            "windowTitle": window.title ?? "",
            "showsCursor": false,
        ])
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard !stopped, type == .screen else { return }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let capturedEpochMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)

        // Check true CoreGraphics window bounds every 1.2s off sampleQueue so WindowServer IPC
        // never stalls 60fps frame submission.
        if !isReconfiguring, activeWindowId != 0, capturedEpochMs - lastResizeCheckMs >= 1200 {
            asyncStateLock.lock()
            let canCheckResize = !resizeCheckBusy
            if canCheckResize { resizeCheckBusy = true }
            asyncStateLock.unlock()
            if canCheckResize {
                lastResizeCheckMs = capturedEpochMs
                let winId = activeWindowId
                let curW = currentOutW
                let curH = currentOutH
                let activeStream = stream
                utilityQueue.async { [weak self] in
                    guard let self else { return }
                    defer {
                        self.asyncStateLock.lock()
                        self.resizeCheckBusy = false
                        self.asyncStateLock.unlock()
                    }
                    guard !self.stopped else { return }
                    guard let rect = Self.queryWindowBounds(winId) else { return }
                    let displayScale = Self.displayScaleForRect(rect)
                    let (wantW, wantH) = Self.computeOutputSize(
                        pointWidth: Double(rect.width),
                        pointHeight: Double(rect.height),
                        scaleFactor: displayScale,
                        maxWidth: self.maxOutWidth,
                        maxHeight: self.maxOutHeight
                    )
                    let effectiveFps = min(self.targetFps, Self.displayMaxFpsForRect(rect))
                    self.sampleQueue.async { [weak self] in
                        guard let self, !self.stopped else { return }
                        self.currentPointWidth = Double(rect.width)
                        guard !self.isReconfiguring, abs(wantW - curW) >= 8 || abs(wantH - curH) >= 8 else { return }
                        self.isReconfiguring = true
                        let newConfig = self.buildStreamConfig(width: wantW, height: wantH, fps: effectiveFps)
                        Task { [weak self] in
                            guard let self, !self.stopped else { return }
                            do {
                                let freshEnc = try AnnexBH264Encoder(width: wantW, height: wantH, fps: effectiveFps)
                                do {
                                    try await activeStream.updateConfiguration(newConfig)
                                } catch {
                                    freshEnc.stop()
                                    throw error
                                }
                                self.sampleQueue.async {
                                    if self.stopped {
                                        freshEnc.stop()
                                        return
                                    }
                                    self.encoder?.stop()
                                    self.encoder = freshEnc
                                    self.currentOutW = wantW
                                    self.currentOutH = wantH
                                    self.isReconfiguring = false
                                }
                            } catch {
                                self.sampleQueue.async {
                                    self.isReconfiguring = false
                                }
                            }
                        }
                    }
                }
            }
        }

        // Discard frames whose dimensions are out of sync during a capture resize.
        let pbW = Int32(CVPixelBufferGetWidth(pixelBuffer))
        let pbH = Int32(CVPixelBufferGetHeight(pixelBuffer))
        guard pbW == currentOutW, pbH == currentOutH, let activeEnc = encoder else { return }

        // Always submit to hardware VideoToolbox FIRST so GPU->CPU content_rect inspection never
        // introduces 4 Hz capture-to-encode micro-stutter on sampleQueue.
        activeEnc.encode(pixelBuffer: pixelBuffer, pts: pts, capturedEpochMs: capturedEpochMs)

        if detectContentRect && capturedEpochMs - lastContentDispatchMs >= 250 {
            asyncStateLock.lock()
            let canInspect = !contentDetectBusy
            if canInspect { contentDetectBusy = true }
            asyncStateLock.unlock()
            if canInspect {
                lastContentDispatchMs = capturedEpochMs
                let pointW = currentPointWidth
                let pb = pixelBuffer
                contentDetectQueue.async { [weak self] in
                    guard let self else { return }
                    defer {
                        self.asyncStateLock.lock()
                        self.contentDetectBusy = false
                        self.asyncStateLock.unlock()
                    }
                    guard !self.stopped else { return }
                    if let rect = self.contentDetector.inspect(
                        pixelBuffer: pb,
                        nowMs: capturedEpochMs,
                        pointWidth: pointW
                    ) {
                        emitEvent([
                            "type": "content_rect",
                            "left": (rect.left * 10000.0).rounded() / 10000.0,
                            "top": (rect.top * 10000.0).rounded() / 10000.0,
                            "right": (rect.right * 10000.0).rounded() / 10000.0,
                            "bottom": (rect.bottom * 10000.0).rounded() / 10000.0,
                        ])
                    }
                }
            }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        if !stopped {
            emitEvent(["type": "error", "message": error.localizedDescription])
            stop()
            Darwin.exit(1)
        }
    }

    func requestKeyFrame() {
        sampleQueue.async { [weak self] in
            self?.encoder?.requestKeyFrame()
        }
    }

    private let stopLock = NSLock()

    func stop() {
        stopLock.lock()
        defer { stopLock.unlock() }
        if stopped { return }
        stopped = true
        let activeStream = stream
        stream = nil
        // Invalidate VideoToolbox encoder strictly on sampleQueue to avoid concurrent encode/invalidate race
        sampleQueue.sync {
            self.encoder?.stop()
            self.encoder = nil
        }
        if let s = activeStream {
            let sem = DispatchSemaphore(value: 0)
            Task {
                try? await s.stopCapture()
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + 0.5)
        }
    }
}

// MARK: - CLI Entry Point

private func listAppWindows(pid: pid_t) -> [[String: Any]] {
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] else { return [] }
    var results: [[String: Any]] = []
    for info in windows {
        guard info[kCGWindowOwnerPID as String] as? Int32 == pid,
              (info[kCGWindowLayer as String] as? Int32) == 0,
              let windowId = info[kCGWindowNumber as String] as? CGWindowID,
              let bounds = info[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds),
              rect.width >= 160, rect.height >= 90
        else { continue }
        let title = (info[kCGWindowName as String] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        results.append([
            "windowId": Int(windowId),
            "title": title,
            "width": Int(rect.width.rounded()),
            "height": Int(rect.height.rounded()),
            "x": Int(rect.origin.x.rounded()),
            "y": Int(rect.origin.y.rounded()),
        ])
    }
    return results
}

private struct TrackedRect: Equatable, Encodable {
    let x: Int
    let y: Int
    let width: Int
    let height: Int
}

private struct TrackedWindow: Equatable, Encodable {
    let windowId: Int
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let occluders: [TrackedRect]
}

private struct TrackedEnvelope: Encodable {
    let type: String
    let windows: [TrackedWindow]
}

private func snapshotTrackedWindows(targetPid: pid_t, targetWindowId: CGWindowID?, ignorePid: pid_t) -> [TrackedWindow] {
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] else { return [] }
    var frontRects: [CGRect] = []
    var results: [TrackedWindow] = []

    for info in windows {
        guard (info[kCGWindowLayer as String] as? Int32) == 0,
              let ownerPid = info[kCGWindowOwnerPID as String] as? Int32,
              let windowId = info[kCGWindowNumber as String] as? CGWindowID,
              let bounds = info[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds),
              rect.width >= 40, rect.height >= 40
        else { continue }
        let alpha = info[kCGWindowAlpha as String] as? Double ?? 1.0
        if alpha <= 0.01 { continue }

        if ownerPid == targetPid {
            if let wanted = targetWindowId, windowId != wanted {
                frontRects.append(rect)
                continue
            }
            if rect.width >= 160 && rect.height >= 90 {
                let occluders: [TrackedRect] = frontRects.compactMap { occ in
                    let inter = rect.intersection(occ)
                    guard !inter.isNull, inter.width >= 8, inter.height >= 8 else { return nil }
                    return TrackedRect(
                        x: Int(inter.origin.x.rounded()),
                        y: Int(inter.origin.y.rounded()),
                        width: Int(inter.width.rounded()),
                        height: Int(inter.height.rounded())
                    )
                }
                results.append(TrackedWindow(
                    windowId: Int(windowId),
                    x: Int(rect.origin.x.rounded()),
                    y: Int(rect.origin.y.rounded()),
                    width: Int(rect.width.rounded()),
                    height: Int(rect.height.rounded()),
                    occluders: occluders
                ))
            }
            frontRects.append(rect)
        } else if ownerPid != ignorePid {
            frontRects.append(rect)
        }
    }
    return results
}

private func runWindowTracker(targetPid: pid_t, targetWindowId: CGWindowID?, ignorePid: pid_t, intervalMs: Int) -> Never {
    signal(SIGPIPE, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    signal(SIGHUP, SIG_IGN)

    let queue = DispatchQueue(label: "com.universal.translator.window-tracker")
    let exitNow: @Sendable () -> Void = { Darwin.exit(0) }
    var sigSources: [DispatchSourceSignal] = []
    for sig in [SIGINT, SIGTERM, SIGHUP] {
        let src = DispatchSource.makeSignalSource(signal: sig, queue: queue)
        src.setEventHandler { exitNow() }
        src.resume()
        sigSources.append(src)
    }

    DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine(strippingNewline: true) {
            if line.trimmingCharacters(in: .whitespacesAndNewlines) == "STOP" {
                exitNow()
            }
        }
        exitNow()
    }

    let encoder = JSONEncoder()
    var lastTracked: [TrackedWindow]? = nil
    let activeIntervalMs = 16
    let idleIntervalMs = max(50, min(500, intervalMs))
    var currentIntervalMs = activeIntervalMs
    var lastChangeNs: UInt64 = DispatchTime.now().uptimeNanoseconds

    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now(), repeating: .milliseconds(currentIntervalMs))
    timer.setEventHandler {
        autoreleasepool {
            let tracked = snapshotTrackedWindows(
                targetPid: targetPid,
                targetWindowId: targetWindowId,
                ignorePid: ignorePid
            )
            let nowNs = DispatchTime.now().uptimeNanoseconds
            if lastTracked != tracked {
                lastTracked = tracked
                lastChangeNs = nowNs
                if currentIntervalMs != activeIntervalMs {
                    currentIntervalMs = activeIntervalMs
                    timer.schedule(
                        deadline: .now() + .milliseconds(activeIntervalMs),
                        repeating: .milliseconds(activeIntervalMs)
                    )
                }
                if var data = try? encoder.encode(TrackedEnvelope(type: "tracked", windows: tracked)) {
                    data.append(0x0A)
                    do {
                        try FileHandle.standardOutput.write(contentsOf: data)
                    } catch {
                        exitNow()
                    }
                }
            } else if currentIntervalMs != idleIntervalMs && (nowNs - lastChangeNs) >= 350_000_000 {
                currentIntervalMs = idleIntervalMs
                timer.schedule(
                    deadline: .now() + .milliseconds(idleIntervalMs),
                    repeating: .milliseconds(idleIntervalMs)
                )
            }
        }
    }
    timer.resume()

    withExtendedLifetime((sigSources, timer)) {
        dispatchMain()
    }
}

@main
struct WindowCaptureCLI {
    static func main() {
        let args = CommandLine.arguments
        guard let pidIdx = args.firstIndex(of: "--pid"), pidIdx + 1 < args.count,
              let pid = Int32(args[pidIdx + 1])
        else {
            emitEvent(["type": "error", "message": "Usage: window_capture --pid <pid> [--window-id <id>] [--fps <60>]"])
            Darwin.exit(1)
        }

        if args.contains("--list-windows") {
            let list = listAppWindows(pid: pid)
            if let data = try? JSONSerialization.data(withJSONObject: list),
               let text = String(data: data, encoding: .utf8)
            {
                print(text)
            } else {
                print("[]")
            }
            return
        }

        var winId: CGWindowID? = nil
        if let wIdx = args.firstIndex(of: "--window-id"), wIdx + 1 < args.count,
           let parsed = UInt32(args[wIdx + 1])
        {
            winId = CGWindowID(parsed)
        }

        if args.contains("--track-window") {
            var ignorePid: pid_t = 0
            if let iIdx = args.firstIndex(of: "--ignore-pid"), iIdx + 1 < args.count,
               let parsed = Int32(args[iIdx + 1])
            {
                ignorePid = parsed
            }
            var intervalMs = 33
            if let mIdx = args.firstIndex(of: "--interval-ms"), mIdx + 1 < args.count,
               let parsed = Int(args[mIdx + 1])
            {
                intervalMs = parsed
            }
            runWindowTracker(targetPid: pid, targetWindowId: winId, ignorePid: ignorePid, intervalMs: intervalMs)
        }

        let requireWindow = args.contains("--require-window")
        let detectContentRect = args.contains("--detect-content-rect")
        if requireWindow && winId == nil {
            emitEvent(["type": "error", "message": "Strict window capture requires --window-id."])
            Darwin.exit(1)
        }

        var fps: Int32 = 60
        if let fIdx = args.firstIndex(of: "--fps"), fIdx + 1 < args.count,
           let parsed = Int32(args[fIdx + 1]), parsed >= 15, parsed <= 120
        {
            fps = min(60, parsed)
        }

        var maxWidth: Int32 = 3840
        if let wIdx = args.firstIndex(of: "--max-width"), wIdx + 1 < args.count,
           let parsed = Int32(args[wIdx + 1]), parsed >= 640, parsed <= 3840
        {
            maxWidth = parsed
        }

        var maxHeight: Int32 = 2160
        if let hIdx = args.firstIndex(of: "--max-height"), hIdx + 1 < args.count,
           let parsed = Int32(args[hIdx + 1]), parsed >= 360, parsed <= 2160
        {
            maxHeight = parsed
        }

        // Initialize CoreGraphics WindowServer connection required by ScreenCaptureKit
        _ = CGMainDisplayID()
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)

        signal(SIGPIPE, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)
        signal(SIGHUP, SIG_IGN)

        let controller = WindowCaptureController(
            targetPid: pid,
            targetWindowId: winId,
            fps: fps,
            maxWidth: maxWidth,
            maxHeight: maxHeight,
            requireWindow: requireWindow,
            detectContentRect: detectContentRect
        )

        let cleanupAndExit: @Sendable () -> Void = {
            controller.stop()
            Darwin.exit(0)
        }

        let sigQueue = DispatchQueue(label: "com.universal.translator.video-signals")
        let windowMonitor = requireWindow ? DispatchSource.makeTimerSource(queue: sigQueue) : nil
        if let windowMonitor, let winId {
            windowMonitor.schedule(deadline: .now() + .milliseconds(750), repeating: .milliseconds(750))
            windowMonitor.setEventHandler {
                autoreleasepool {
                    let windows = CGWindowListCopyWindowInfo([.optionIncludingWindow], winId) as? [[String: Any]]
                    let stillPresent = windows?.contains(where: { info in
                        guard (info[kCGWindowNumber as String] as? CGWindowID) == winId,
                              (info[kCGWindowOwnerPID as String] as? Int32) == pid,
                              let bounds = info[kCGWindowBounds as String] as? NSDictionary,
                              let rect = CGRect(dictionaryRepresentation: bounds)
                        else { return false }
                        return rect.width >= 120 && rect.height >= 80
                    }) ?? false
                    if !stillPresent {
                        cleanupAndExit()
                    }
                }
            }
            windowMonitor.resume()
        }
        var sources: [DispatchSourceSignal] = []
        for sig in [SIGINT, SIGTERM, SIGHUP] {
            let src = DispatchSource.makeSignalSource(signal: sig, queue: sigQueue)
            src.setEventHandler { cleanupAndExit() }
            src.resume()
            sources.append(src)
        }

        // Handle control commands on stdin (KEYFRAME for instant Sticky/Cinema switch, STOP/EOF to exit)
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine(strippingNewline: true) {
                let cmd = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if cmd == "STOP" {
                    cleanupAndExit()
                } else if cmd == "KEYFRAME" {
                    controller.requestKeyFrame()
                }
            }
            cleanupAndExit()
        }

        Task {
            do {
                try await controller.start()
            } catch {
                emitEvent(["type": "error", "message": error.localizedDescription])
                controller.stop()
                Darwin.exit(1)
            }
        }

        withExtendedLifetime((sources, windowMonitor)) {
            dispatchMain()
        }
    }
}
