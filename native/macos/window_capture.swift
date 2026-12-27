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
        let keyInterval = max(60, fps * 3)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: keyInterval))
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 3.0))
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

        // Explicit BT.709 colorimetry tags for accurate colors in WebCodecs VideoDecoder
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ColorPrimaries, value: kCVImageBufferColorPrimaries_ITU_R_709_2)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_TransferFunction, value: kCVImageBufferTransferFunction_ITU_R_709_2)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_YCbCrMatrix, value: kCVImageBufferYCbCrMatrix_ITU_R_709_2)

        VTCompressionSessionPrepareToEncodeFrames(sess)

        self.session = sess
    }

    private var forceNextKeyFrame = false

    func encode(pixelBuffer: CVPixelBuffer, pts: CMTime, capturedEpochMs: Int64) {
        guard !stopped, let sess = session else { return }
        let idx = frameIndex
        frameIndex += 1

        var frameProps: CFDictionary? = nil
        pendingLock.lock()
        let needForcedIdr = forceNextKeyFrame
        if needForcedIdr { forceNextKeyFrame = false }
        pendingLock.unlock()

        if needForcedIdr || idx % Int64(max(60, fps * 3)) == 0 {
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

        var annexB = Data()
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
                    annexB.append(contentsOf: startCode)
                    annexB.append(p, count: size)
                }
            }
        }

        // Convert AVCC length-prefixed NALUs into Annex-B start-code NALUs
        var totalLength: Int = 0
        var rawPtr: UnsafeMutablePointer<Int8>?
        guard CMBlockBufferGetDataPointer(
            dataBuffer,
            atOffset: 0,
            lengthAtOffsetOut: nil,
            totalLengthOut: &totalLength,
            dataPointerOut: &rawPtr
        ) == noErr, let basePtr = rawPtr else { return }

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
            annexB.append(contentsOf: startCode)
            annexB.append(u8Ptr.advanced(by: offset), count: naluLen)
            offset += naluLen
        }

        guard !annexB.isEmpty else { return }

        // Frame packet: [uint32 LE payloadLen][int64 LE timestampUs][int64 LE capturedEpochMs][uint8 flags][annexB bytes]
        var packet = Data(capacity: 21 + annexB.count)
        var lenLE = UInt32(annexB.count).littleEndian
        var tsLE = timestampUs.littleEndian
        var capLE = capturedEpochMs.littleEndian
        var flags: UInt8 = isKeyFrame ? 1 : 0
        withUnsafeBytes(of: &lenLE) { packet.append(contentsOf: $0) }
        withUnsafeBytes(of: &tsLE) { packet.append(contentsOf: $0) }
        withUnsafeBytes(of: &capLE) { packet.append(contentsOf: $0) }
        packet.append(&flags, count: 1)
        packet.append(annexB)

        // Prevent unbounded pipe backlog if Electron IPC temporarily slows down;
        // force an immediate IDR keyframe after any P-frame drop so GOP references never corrupt!
        pendingLock.lock()
        let queued = pendingWrites
        if !isKeyFrame && queued >= 24 {
            forceNextKeyFrame = true
            pendingLock.unlock()
            return
        }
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

// MARK: - ScreenCaptureKit Cursor-Free Window Streamer

@available(macOS 12.3, *)
final class WindowCaptureController: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let targetPid: pid_t
    private let targetWindowId: CGWindowID?
    private let targetFps: Int32
    private let maxOutWidth: Double
    private let maxOutHeight: Double
    private let requireWindow: Bool

    private var stream: SCStream?
    private var encoder: AnnexBH264Encoder?
    private let sampleQueue = DispatchQueue(label: "com.universal.translator.sck-frames", qos: .userInteractive)
    private var activeWindowId: CGWindowID = 0
    private var currentOutW: Int32 = 0
    private var currentOutH: Int32 = 0
    private var lastResizeCheckMs: Int64 = 0
    private var isReconfiguring = false
    private var stopped = false

    fileprivate init(targetPid: pid_t, targetWindowId: CGWindowID?, fps: Int32, maxWidth: Int32, maxHeight: Int32, requireWindow: Bool) {
        self.targetPid = targetPid
        self.targetWindowId = targetWindowId
        self.targetFps = fps
        self.maxOutWidth = Double(max(640, min(3840, maxWidth)))
        self.maxOutHeight = Double(max(360, min(2160, maxHeight)))
        self.requireWindow = requireWindow
    }

    private static func displayScaleForRect(_ frame: CGRect) -> Double {
        let center = CGPoint(x: frame.midX, y: frame.midY)
        for screen in NSScreen.screens {
            if screen.frame.contains(center) {
                return max(1.0, min(2.0, Double(screen.backingScaleFactor)))
            }
        }
        return max(1.0, min(2.0, Double(NSScreen.main?.backingScaleFactor ?? 2.0)))
    }

    private static func displayMaxFpsForRect(_ frame: CGRect) -> Int32 {
        // Cap at 60fps even on 120Hz ProMotion displays (video/calls are 24-60fps; 120fps doubles CPU/IPC for duplicate frames)
        let center = CGPoint(x: frame.midX, y: frame.midY)
        for screen in NSScreen.screens {
            if screen.frame.contains(center) {
                return Int32(max(30, min(60, screen.maximumFramesPerSecond)))
            }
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
        // Slight vsync phase-jitter headroom (+2fps) while honoring 30fps light-tier cap cleanly
        config.minimumFrameInterval = CMTime(value: 1, timescale: max(fps + 2, 32))
        // Native VideoToolbox hardware NV12 + sRGB/BT.709 -> fastest zero-copy decode path in WebCodecs
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.colorSpaceName = CGColorSpace.sRGB
        config.scalesToFit = true
        // Lean surface pool (4 frames) keeps GPU capture memory low while absorbing keyframe spikes
        config.queueDepth = 4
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

        // Check true CoreGraphics window bounds every 1.2s (zero false-positive resets!)
        if !isReconfiguring, activeWindowId != 0, capturedEpochMs - lastResizeCheckMs >= 1200 {
            lastResizeCheckMs = capturedEpochMs
            if let rect = Self.queryWindowBounds(activeWindowId) {
                let displayScale = Self.displayScaleForRect(rect)
                let (wantW, wantH) = Self.computeOutputSize(
                    pointWidth: Double(rect.width),
                    pointHeight: Double(rect.height),
                    scaleFactor: displayScale,
                    maxWidth: maxOutWidth,
                    maxHeight: maxOutHeight
                )
                if abs(wantW - currentOutW) >= 8 || abs(wantH - currentOutH) >= 8 {
                    isReconfiguring = true
                    let activeStream = stream
                    let effectiveFps = min(targetFps, Self.displayMaxFpsForRect(rect))
                    let newConfig = buildStreamConfig(width: wantW, height: wantH, fps: effectiveFps)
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

        // Discard frames whose dimensions are out of sync during a capture resize.
        let pbW = Int32(CVPixelBufferGetWidth(pixelBuffer))
        let pbH = Int32(CVPixelBufferGetHeight(pixelBuffer))
        guard pbW == currentOutW, pbH == currentOutH, let activeEnc = encoder else { return }
        activeEnc.encode(pixelBuffer: pixelBuffer, pts: pts, capturedEpochMs: capturedEpochMs)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        if !stopped {
            emitEvent(["type": "error", "message": error.localizedDescription])
            stop()
            Darwin.exit(1)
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

private func snapshotTrackedWindows(targetPid: pid_t, targetWindowId: CGWindowID?, ignorePid: pid_t) -> [[String: Any]] {
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] else { return [] }
    var frontRects: [CGRect] = []
    var results: [[String: Any]] = []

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
                let occluders: [[String: Int]] = frontRects.compactMap { occ in
                    let inter = rect.intersection(occ)
                    guard !inter.isNull, inter.width >= 8, inter.height >= 8 else { return nil }
                    return [
                        "x": Int(inter.origin.x.rounded()),
                        "y": Int(inter.origin.y.rounded()),
                        "width": Int(inter.width.rounded()),
                        "height": Int(inter.height.rounded()),
                    ]
                }
                results.append([
                    "windowId": Int(windowId),
                    "x": Int(rect.origin.x.rounded()),
                    "y": Int(rect.origin.y.rounded()),
                    "width": Int(rect.width.rounded()),
                    "height": Int(rect.height.rounded()),
                    "occluders": occluders,
                ])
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

    var lastPayload = ""
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now(), repeating: .milliseconds(max(16, min(500, intervalMs))))
    timer.setEventHandler {
        autoreleasepool {
            let tracked = snapshotTrackedWindows(
                targetPid: targetPid,
                targetWindowId: targetWindowId,
                ignorePid: ignorePid
            )
            let obj: [String: Any] = ["type": "tracked", "windows": tracked]
            guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
                  let line = String(data: data, encoding: .utf8)
            else { return }
            if line != lastPayload {
                lastPayload = line
                if let out = (line + "\n").data(using: .utf8) {
                    do {
                        try FileHandle.standardOutput.write(contentsOf: out)
                    } catch {
                        exitNow()
                    }
                }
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
            requireWindow: requireWindow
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
            windowMonitor.resume()
        }
        var sources: [DispatchSourceSignal] = []
        for sig in [SIGINT, SIGTERM, SIGHUP] {
            let src = DispatchSource.makeSignalSource(signal: sig, queue: sigQueue)
            src.setEventHandler { cleanupAndExit() }
            src.resume()
            sources.append(src)
        }

        // Exit cleanly when parent closes stdin or sends STOP
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine(strippingNewline: true) {
                if line.trimmingCharacters(in: .whitespacesAndNewlines) == "STOP" {
                    cleanupAndExit()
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
