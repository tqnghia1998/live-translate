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

// MARK: - Hardware VideoToolbox H.264 Annex-B Encoder

final class AnnexBH264Encoder {
    private var session: VTCompressionSession?
    private let width: Int32
    private let height: Int32
    private let fps: Int32
    private let writeQueue = DispatchQueue(label: "com.universal.translator.video-stdout")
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
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_High_AutoLevel)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_H264EntropyMode, value: kVTH264EntropyMode_CABAC)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: max(15, fps / 2)))
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: 12_000_000))
        VTCompressionSessionPrepareToEncodeFrames(sess)

        self.session = sess
    }

    func encode(pixelBuffer: CVPixelBuffer, pts: CMTime, capturedEpochMs: Int64) {
        guard !stopped, let sess = session else { return }
        let idx = frameIndex
        frameIndex += 1

        var frameProps: CFDictionary? = nil
        if idx % Int64(max(15, fps / 2)) == 0 {
            frameProps = [kVTEncodeFrameOptionKey_ForceKeyFrame as String: true] as CFDictionary
        }

        let timestampUs = Int64(pts.seconds * 1_000_000.0)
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

        // Prevent unbounded pipe backlog if Electron IPC temporarily slows down
        pendingLock.lock()
        let queued = pendingWrites
        if !isKeyFrame && queued >= 6 {
            pendingLock.unlock()
            return
        }
        pendingWrites += 1
        pendingLock.unlock()

        writeQueue.async {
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

    private var stream: SCStream?
    private var encoder: AnnexBH264Encoder?
    private let sampleQueue = DispatchQueue(label: "com.universal.translator.sck-frames", qos: .userInteractive)
    private var stopped = false

    init(targetPid: pid_t, targetWindowId: CGWindowID?, fps: Int32) {
        self.targetPid = targetPid
        self.targetWindowId = targetWindowId
        self.targetFps = fps
    }

    func start() async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(
            false,
            onScreenWindowsOnly: true
        )

        var chosenWindow: SCWindow?
        if let wantedId = targetWindowId {
            chosenWindow = content.windows.first { $0.windowID == wantedId }
        }
        if chosenWindow == nil {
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

        // Sweet spot for smooth 60fps cursor-free relay: <=1920x1080 High Profile CABAC @ 12 Mbps
        let srcW = max(160.0, Double(window.frame.width) * 2.0)
        let srcH = max(90.0, Double(window.frame.height) * 2.0)
        let scale = min(1.0, min(1920.0 / srcW, 1080.0 / srcH))
        let outW = Int32(max(160, Int(srcW * scale) & ~1))
        let outH = Int32(max(90, Int(srcH * scale) & ~1))

        let enc = try AnnexBH264Encoder(width: outW, height: outH, fps: targetFps)
        self.encoder = enc

        let filter = SCContentFilter(desktopIndependentWindow: window)
        let config = SCStreamConfiguration()
        config.width = Int(outW)
        config.height = Int(outH)
        config.minimumFrameInterval = CMTime(value: 1, timescale: targetFps)
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.queueDepth = 3
        // CRITICAL: Strip hardware mouse cursor natively at macOS compositor level!
        config.showsCursor = false

        let scStream = SCStream(filter: filter, configuration: config, delegate: self)
        try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: sampleQueue)
        try await scStream.startCapture()
        self.stream = scStream

        emitEvent([
            "type": "ready",
            "width": Int(outW),
            "height": Int(outH),
            "fps": Int(targetFps),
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
        encoder?.encode(pixelBuffer: pixelBuffer, pts: pts, capturedEpochMs: capturedEpochMs)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        if !stopped {
            emitEvent(["type": "error", "message": error.localizedDescription])
            stop()
            Darwin.exit(1)
        }
    }

    func stop() {
        if stopped { return }
        stopped = true
        let activeStream = stream
        stream = nil
        encoder?.stop()
        encoder = nil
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

        var winId: CGWindowID? = nil
        if let wIdx = args.firstIndex(of: "--window-id"), wIdx + 1 < args.count,
           let parsed = UInt32(args[wIdx + 1])
        {
            winId = CGWindowID(parsed)
        }

        var fps: Int32 = 60
        if let fIdx = args.firstIndex(of: "--fps"), fIdx + 1 < args.count,
           let parsed = Int32(args[fIdx + 1]), parsed >= 15, parsed <= 60
        {
            fps = parsed
        }

        // Initialize CoreGraphics WindowServer connection required by ScreenCaptureKit
        _ = CGMainDisplayID()
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)

        signal(SIGPIPE, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)

        let controller = WindowCaptureController(targetPid: pid, targetWindowId: winId, fps: fps)

        let cleanupAndExit: @Sendable () -> Void = {
            controller.stop()
            Darwin.exit(0)
        }

        let sigQueue = DispatchQueue(label: "com.universal.translator.video-signals")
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

        withExtendedLifetime(sources) {
            dispatchMain()
        }
    }
}
