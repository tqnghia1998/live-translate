import AppKit
import AudioToolbox
import CoreAudio
import CoreGraphics
import Darwin
import Foundation
import os

// MARK: - JSON Models

struct DiscoveredApp: Codable {
    let pid: Int32
    let name: String
    let bundleId: String
    let isProducingAudio: Bool
    let audioChildPids: [Int32]
    let windowIds: [Int32]
    let iconDataUrl: String?
}

// MARK: - Process Tree Utilities (libproc)

func getParentPid(_ pid: pid_t) -> pid_t? {
    var info = proc_bsdinfo()
    let size = MemoryLayout<proc_bsdinfo>.stride
    let ret = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(size))
    guard ret == size else { return nil }
    return pid_t(info.pbi_ppid)
}

func getAncestorPids(of pid: pid_t) -> Set<pid_t> {
    var ancestors = Set<pid_t>()
    var current = pid
    var depth = 0
    while current > 1 && depth < 16 {
        ancestors.insert(current)
        guard let parent = getParentPid(current), parent != current else { break }
        current = parent
        depth += 1
    }
    return ancestors
}

// MARK: - CoreAudio Process Inspection

struct AudioProcessInfo {
    let objectID: AudioObjectID
    let pid: pid_t
    let bundleId: String
    let isRunningOutput: Bool
}

func getAllAudioProcessObjectIDs() -> [AudioObjectID] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyProcessObjectList,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var dataSize: UInt32 = 0
    let sizeStatus = AudioObjectGetPropertyDataSize(
        AudioObjectID(kAudioObjectSystemObject),
        &address,
        0,
        nil,
        &dataSize
    )
    guard sizeStatus == noErr, dataSize > 0 else { return [] }

    let count = Int(dataSize) / MemoryLayout<AudioObjectID>.stride
    var objectIDs = [AudioObjectID](repeating: 0, count: count)
    let status = AudioObjectGetPropertyData(
        AudioObjectID(kAudioObjectSystemObject),
        &address,
        0,
        nil,
        &dataSize,
        &objectIDs
    )
    guard status == noErr else { return [] }
    return objectIDs
}

func getAudioProcessInfo(objectID: AudioObjectID) -> AudioProcessInfo? {
    var pidAddress = AudioObjectPropertyAddress(
        mSelector: kAudioProcessPropertyPID,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var pid: pid_t = 0
    var pidSize = UInt32(MemoryLayout<pid_t>.stride)
    guard AudioObjectGetPropertyData(objectID, &pidAddress, 0, nil, &pidSize, &pid) == noErr,
          pid > 0
    else {
        return nil
    }

    var bundleId = ""
    var bundleAddress = AudioObjectPropertyAddress(
        mSelector: kAudioProcessPropertyBundleID,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var cfBundle: Unmanaged<CFString>?
    var bundleSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.stride)
    if AudioObjectGetPropertyData(objectID, &bundleAddress, 0, nil, &bundleSize, &cfBundle) == noErr,
       let str = cfBundle?.takeRetainedValue()
    {
        bundleId = str as String
    }

    var runningAddress = AudioObjectPropertyAddress(
        mSelector: kAudioProcessPropertyIsRunningOutput,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var isRunning: UInt32 = 0
    var runningSize = UInt32(MemoryLayout<UInt32>.stride)
    _ = AudioObjectGetPropertyData(objectID, &runningAddress, 0, nil, &runningSize, &isRunning)

    return AudioProcessInfo(
        objectID: objectID,
        pid: pid,
        bundleId: bundleId,
        isRunningOutput: isRunning != 0
    )
}

func getAllAudioProcesses() -> [AudioProcessInfo] {
    return getAllAudioProcessObjectIDs().compactMap(getAudioProcessInfo)
}

func resolveProcessTreeAudioObjects(
    targetPid: pid_t,
    targetBundleId: String?
) -> [AudioProcessInfo] {
    let allAudioProcs = getAllAudioProcesses()
    var matched: [AudioProcessInfo] = []

    for proc in allAudioProcs {
        if proc.pid == targetPid {
            matched.append(proc)
            continue
        }
        let ancestors = getAncestorPids(of: proc.pid)
        if ancestors.contains(targetPid) {
            matched.append(proc)
            continue
        }
        if let bundle = targetBundleId,
           !bundle.isEmpty,
           bundle != "com.github.Electron",
           !proc.bundleId.isEmpty
        {
            if proc.bundleId == bundle || proc.bundleId.hasPrefix(bundle + ".") {
                matched.append(proc)
                continue
            }
            // Safari routes tab audio through out-of-process com.apple.WebKit.GPU (ppid=1)
            if bundle == "com.apple.Safari"
                && (proc.bundleId == "com.apple.WebKit.GPU" || proc.bundleId == "com.apple.WebKit.WebContent")
            {
                matched.append(proc)
                continue
            }
            // FaceTime routes call audio through out-of-process com.apple.avconferenced (ppid=1)
            if bundle == "com.apple.FaceTime" && proc.bundleId == "com.apple.avconferenced" {
                matched.append(proc)
                continue
            }
            // Chrome PWAs (com.google.Chrome.app.*) route audio through Chrome's helper AudioService
            if bundle.hasPrefix("com.google.Chrome.app.")
                && (proc.bundleId == "com.google.Chrome" || proc.bundleId.hasPrefix("com.google.Chrome.helper"))
            {
                matched.append(proc)
                continue
            }
        }
    }

    return matched
}

// MARK: - App Discovery (--list-apps)

func iconToPngDataUrl(_ icon: NSImage?) -> String? {
    guard let icon else { return nil }
    let targetSize = NSSize(width: 32, height: 32)
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: Int(targetSize.width),
        pixelsHigh: Int(targetSize.height),
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else { return nil }

    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    icon.draw(
        in: NSRect(origin: .zero, size: targetSize),
        from: .zero,
        operation: .copy,
        fraction: 1.0
    )
    NSGraphicsContext.restoreGraphicsState()

    guard let pngData = rep.representation(using: .png, properties: [:]) else { return nil }
    return "data:image/png;base64," + pngData.base64EncodedString()
}

func getWindowIdsByPid() -> [pid_t: [Int32]] {
    var map: [pid_t: [Int32]] = [:]
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return map
    }
    for win in list {
        guard let ownerPid = win[kCGWindowOwnerPID as String] as? Int32,
              let windowNum = win[kCGWindowNumber as String] as? Int32
        else { continue }
        let layer = (win[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        if let bounds = win[kCGWindowBounds as String] as? [String: Any],
           let w = bounds["Width"] as? Double,
           let h = bounds["Height"] as? Double,
           (w < 120 || h < 80)
        {
            continue
        }
        map[ownerPid, default: []].append(windowNum)
    }
    return map
}

func isAutomationBrowserProcess(_ pid: pid_t) -> Bool {
    var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
    var size: Int = 0
    guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size, size < 262_144 else {
        return false
    }
    var buf = [UInt8](repeating: 0, count: size)
    guard sysctl(&mib, 3, &buf, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size else {
        return false
    }
    let argc: Int32 = buf.withUnsafeBytes { raw in
        raw.load(as: Int32.self)
    }
    guard argc > 0, argc < 4096 else { return false }

    // KERN_PROCARGS2 layout: [argc: Int32][exec_path\0][\0 padding][argv[0]\0 ... argv[argc-1]\0][envp...]
    // Inspect only exec_path and argv[0..<argc] so inherited envp never causes false positives.
    var idx = MemoryLayout<Int32>.size
    let execStart = idx
    while idx < size && buf[idx] != 0 { idx += 1 }
    if idx > execStart {
        let execPath = String(decoding: buf[execStart..<idx], as: UTF8.self)
        if execPath.contains("ms-playwright") { return true }
    }
    while idx < size && buf[idx] == 0 { idx += 1 }

    var parsedArgs = 0
    while idx < size && parsedArgs < Int(argc) {
        let start = idx
        while idx < size && buf[idx] != 0 { idx += 1 }
        if idx > start {
            let arg = String(decoding: buf[start..<idx], as: UTF8.self)
            if arg == "--remote-debugging-pipe" || arg.contains("ms-playwright") {
                return true
            }
        }
        parsedArgs += 1
        idx += 1
    }
    return false
}

func listAppsCommand(includeIcons: Bool) {
    let myPid = ProcessInfo.processInfo.processIdentifier
    let myParentPid = getParentPid(myPid) ?? -1
    let rawRunningApps = NSWorkspace.shared.runningApplications.filter { app in
        app.activationPolicy == .regular
            && !app.isTerminated
            && app.processIdentifier != myPid
            && app.processIdentifier != myParentPid
            && (app.localizedName != nil)
    }
    let appsByBundle = Dictionary(grouping: rawRunningApps, by: { $0.bundleIdentifier ?? "" })
    var hiddenAutomationPids = Set<pid_t>()
    for (bundleId, group) in appsByBundle where !bundleId.isEmpty && group.count > 1 {
        let flagged = group.filter { isAutomationBrowserProcess($0.processIdentifier) }
        // Only hide automation instances when at least one regular instance of that bundle exists.
        if flagged.count < group.count {
            for app in flagged { hiddenAutomationPids.insert(app.processIdentifier) }
        }
    }
    let runningApps = rawRunningApps.filter { !hiddenAutomationPids.contains($0.processIdentifier) }

    // Exclude our own parent Electron app's audio helpers so its translated speech output
    // doesn't falsely mark IDE/terminal ancestors (e.g. Antigravity) as producing audio!
    var ancestorsByPid: [pid_t: Set<pid_t>] = [:]
    let rawAudioProcesses = getAllAudioProcesses()
    for proc in rawAudioProcesses {
        if ancestorsByPid[proc.pid] == nil {
            ancestorsByPid[proc.pid] = getAncestorPids(of: proc.pid)
        }
    }
    let audioProcesses = rawAudioProcesses.filter { proc in
        if proc.pid == myPid || proc.pid == myParentPid { return false }
        if myParentPid > 1 && (ancestorsByPid[proc.pid]?.contains(myParentPid) ?? false) { return false }
        return true
    }
    let windowsByPid = getWindowIdsByPid()
    var results: [DiscoveredApp] = []
    var seenPids = Set<pid_t>()

    for app in runningApps {
        let pid = app.processIdentifier
        seenPids.insert(pid)
        let bundleId = app.bundleIdentifier ?? ""

        // Find all audio processes belonging to this app's process tree or helper bundle IDs
        let matchingAudio = audioProcesses.filter { proc in
            if proc.pid == pid { return true }
            if ancestorsByPid[proc.pid]?.contains(pid) ?? false { return true }
            if !bundleId.isEmpty && !proc.bundleId.isEmpty && bundleId != "com.github.Electron" {
                if proc.bundleId == bundleId || proc.bundleId.hasPrefix(bundleId + ".") {
                    return true
                }
                if bundleId == "com.apple.Safari"
                    && (proc.bundleId == "com.apple.WebKit.GPU" || proc.bundleId == "com.apple.WebKit.WebContent")
                {
                    return true
                }
                if bundleId == "com.apple.FaceTime" && proc.bundleId == "com.apple.avconferenced" {
                    return true
                }
                if bundleId.hasPrefix("com.google.Chrome.app.")
                    && (proc.bundleId == "com.google.Chrome" || proc.bundleId.hasPrefix("com.google.Chrome.helper"))
                {
                    return true
                }
            }
            return false
        }

        let isProducing = matchingAudio.contains { $0.isRunningOutput }
        let childPids = Array(Set(matchingAudio.map { $0.pid })).sorted()

        results.append(
            DiscoveredApp(
                pid: pid,
                name: app.localizedName ?? "PID \(pid)",
                bundleId: bundleId,
                isProducingAudio: isProducing,
                audioChildPids: childPids,
                windowIds: windowsByPid[pid] ?? [],
                iconDataUrl: includeIcons ? iconToPngDataUrl(app.icon) : nil
            )
        )
    }

    // Sort: active audio-producing apps first, then alphabetically by name
    results.sort { lhs, rhs in
        if lhs.isProducingAudio != rhs.isProducingAudio {
            return lhs.isProducingAudio && !rhs.isProducingAudio
        }
        return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
    }

    let encoder = JSONEncoder()
    if let data = try? encoder.encode(results), let json = String(data: data, encoding: .utf8) {
        print(json)
        fflush(stdout)
    } else {
        print("[]")
        fflush(stdout)
    }
}

// MARK: -Stderr JSON Event Helper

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

func getDefaultOutputLatencyInfo() -> (latencyMs: Int, transport: String, deviceName: String) {
    var defAddr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var dev: AudioDeviceID = kAudioObjectUnknown
    var sz = UInt32(MemoryLayout<AudioDeviceID>.stride)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &defAddr, 0, nil, &sz, &dev) == noErr,
          dev != kAudioObjectUnknown
    else {
        return (15, "unknown", "Default Output")
    }

    var nameAddr = AudioObjectPropertyAddress(
        mSelector: kAudioObjectPropertyName,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var cfName: Unmanaged<CFString>?
    var nSz = UInt32(MemoryLayout<Unmanaged<CFString>?>.stride)
    var deviceName = "Default Output"
    if AudioObjectGetPropertyData(dev, &nameAddr, 0, nil, &nSz, &cfName) == noErr,
       let s = cfName?.takeRetainedValue()
    {
        deviceName = s as String
    }

    var sr: Double = 48000
    var srSz = UInt32(MemoryLayout<Double>.stride)
    var srAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyNominalSampleRate,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    _ = AudioObjectGetPropertyData(dev, &srAddr, 0, nil, &srSz, &sr)
    if sr <= 0 { sr = 48000 }

    var devLat: UInt32 = 0
    var safety: UInt32 = 0
    var bufFrames: UInt32 = 0
    var u32Sz = UInt32(MemoryLayout<UInt32>.stride)
    var latAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyLatency,
        mScope: kAudioObjectPropertyScopeOutput,
        mElement: kAudioObjectPropertyElementMain
    )
    var safAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertySafetyOffset,
        mScope: kAudioObjectPropertyScopeOutput,
        mElement: kAudioObjectPropertyElementMain
    )
    var bufAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyBufferFrameSize,
        mScope: kAudioObjectPropertyScopeOutput,
        mElement: kAudioObjectPropertyElementMain
    )
    _ = AudioObjectGetPropertyData(dev, &latAddr, 0, nil, &u32Sz, &devLat)
    _ = AudioObjectGetPropertyData(dev, &safAddr, 0, nil, &u32Sz, &safety)
    _ = AudioObjectGetPropertyData(dev, &bufAddr, 0, nil, &u32Sz, &bufFrames)

    // Include kAudioStreamPropertyLatency from the device's output stream (where USB DACs,
    // HDMI/DP monitors, and Bluetooth codecs report additional hardware/interface latency).
    var streamLat: UInt32 = 0
    var streamsAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreams,
        mScope: kAudioObjectPropertyScopeOutput,
        mElement: kAudioObjectPropertyElementMain
    )
    var streamsSize: UInt32 = 0
    if AudioObjectGetPropertyDataSize(dev, &streamsAddr, 0, nil, &streamsSize) == noErr,
       streamsSize >= UInt32(MemoryLayout<AudioStreamID>.stride)
    {
        let count = Int(streamsSize) / MemoryLayout<AudioStreamID>.stride
        var streams = [AudioStreamID](repeating: kAudioObjectUnknown, count: count)
        if AudioObjectGetPropertyData(dev, &streamsAddr, 0, nil, &streamsSize, &streams) == noErr,
           let firstStream = streams.first, firstStream != kAudioObjectUnknown
        {
            var sLatAddr = AudioObjectPropertyAddress(
                mSelector: kAudioStreamPropertyLatency,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            _ = AudioObjectGetPropertyData(firstStream, &sLatAddr, 0, nil, &u32Sz, &streamLat)
        }
    }

    var transportType: UInt32 = 0
    var trAddr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyTransportType,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    _ = AudioObjectGetPropertyData(dev, &trAddr, 0, nil, &u32Sz, &transportType)

    let halMs = Int(round(Double(devLat + safety + bufFrames + streamLat) * 1000.0 / sr))
    let isBluetooth =
        transportType == kAudioDeviceTransportTypeBluetooth
        || transportType == kAudioDeviceTransportTypeBluetoothLE
        || deviceName.lowercased().contains("airpods")
    let isAirPlay = transportType == kAudioDeviceTransportTypeAirPlay

    if isBluetooth {
        // Bluetooth A2DP stereo (sr >= 44.1kHz) adds ~185ms codec + AirPods DSP latency;
        // HFP/eSCO call mode (sr <= 24kHz, e.g. AirPods mic active in Zoom) runs at ~65ms.
        let btFloorMs = sr <= 24000 ? 65 : 185
        return (max(halMs, btFloorMs), "bluetooth", deviceName)
    }
    if isAirPlay {
        return (max(halMs, 250), "airplay", deviceName)
    }
    let transportLabel = transportType == kAudioDeviceTransportTypeBuiltIn ? "builtin" : "other"
    return (max(halMs, 15), transportLabel, deviceName)
}

// MARK: - CoreAudio Process Tap Engine (macOS 14.2+)

@available(macOS 14.2, *)
final class ProcessTapController: @unchecked Sendable {
    private let targetPid: pid_t
    private let targetBundleId: String?
    private var isMuted: Bool

    private var tapID: AudioObjectID = kAudioObjectUnknown
    private var tapDescription: CATapDescription?
    private var aggregateDeviceID: AudioObjectID = kAudioObjectUnknown
    private var ioProcID: AudioDeviceIOProcID?
    private var processListListenerBlock: AudioObjectPropertyListenerBlock?
    private var defaultOutputListenerBlock: AudioObjectPropertyListenerBlock?
    private var outputDeviceRateListenerBlock: AudioObjectPropertyListenerBlock?
    private var watchedOutputDeviceID: AudioDeviceID = kAudioObjectUnknown
    private var tapListListenerBlock: AudioObjectPropertyListenerBlock?
    private var processRefreshWorkItem: DispatchWorkItem?
    private let listenerQueue = DispatchQueue(
        label: "com.universal.translator.ca-listeners",
        qos: .utility
    )

    private var currentSampleRate: Double = 48000
    private var currentChannels: UInt32 = 2
    private var isNonInterleaved: Bool = false
    private var isStopped: Bool = false
    private let stateLock = NSLock()
    private let cleanupLock = NSLock()
    private let writeQueue = DispatchQueue(
        label: "com.universal.translator.pcm-stdout",
        qos: .userInteractive
    )
    // Pre-allocated real-time SPSC PCM ring buffer (512 KB ≈ 1.36s @ 48kHz stereo f32le)
    // + pre-allocated planar interleave scratch so the 5.33ms CoreAudio IOProc performs
    // zero heap allocations, zero ARC retains, zero Obj-C NSLocks, and zero DispatchQueue.async calls.
    private let ringCapacity: Int = 524_288
    private let ringBuffer: UnsafeMutablePointer<UInt8>
    private let interleaveScratchCap: Int = 32_768
    private let interleaveScratch: UnsafeMutablePointer<Float>
    private var ringIndexLock = os_unfair_lock_s()
    private var ringHead: Int = 0
    private var ringTail: Int = 0
    private var ringCount: Int = 0
    private var writerStopped: Bool = false
    private let dataReadySem = DispatchSemaphore(value: 0)
    private var lastTappedObjectIDs: [AudioObjectID] = []
    private var emptyPollTimer: DispatchSourceTimer?

    init(targetPid: pid_t, initialMuted: Bool) {
        self.targetPid = targetPid
        self.isMuted = initialMuted
        self.targetBundleId = NSRunningApplication(processIdentifier: targetPid)?.bundleIdentifier
        self.ringBuffer = UnsafeMutablePointer<UInt8>.allocate(capacity: ringCapacity)
        self.interleaveScratch = UnsafeMutablePointer<Float>.allocate(capacity: interleaveScratchCap)
    }

    deinit {
        ringBuffer.deallocate()
        interleaveScratch.deallocate()
    }

    func start() throws {
        // 1. Resolve process tree audio objects
        let matched = resolveProcessTreeAudioObjects(
            targetPid: targetPid,
            targetBundleId: targetBundleId
        )
        let initialObjectIDs = matched.map { $0.objectID }.sorted()
        lastTappedObjectIDs = initialObjectIDs

        // 2. Start dedicated stdout PCM writer loop and build Process Tap + Aggregate Device + IOProc
        startStdoutWriterLoop()
        try buildTapAndAggregateDeviceLocked(objectIDs: initialObjectIDs)

        // 3. Watch for new child processes, output route switches (Speakers <-> AirPods),
        //    Bluetooth A2DP <-> HFP profile switches (NominalSampleRate / Latency on active device),
        //    and external system-audio taps (screen recorders) that can disturb CoreAudio mute state
        installProcessListListener()
        installDefaultOutputListener()
        installActiveOutputDeviceListener()
        installTapListListener()

        // If no audio process existed yet when Start was clicked, poll lightly every 250ms
        // so we rebuild the tap the instant the target app opens its first audio stream!
        if initialObjectIDs.isEmpty {
            startEmptyProcessPoll()
        }

        // macOS CoreAudio quirk: when starting with --muted 1, re-applying kAudioTapPropertyDescription
        // AFTER AudioDeviceStart ensures .mutedWhenTapped engages immediately on active output streams.
        if self.isMuted && !initialObjectIDs.isEmpty {
            self.reapplyTapDescription(emitChangeEvent: false)
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.35) { [weak self] in
                guard let self else { return }
                self.refreshTappedProcesses(forceReapplyMute: true)
            }
        }

        let outInfo = getDefaultOutputLatencyInfo()
        emitEvent([
            "type": "ready",
            "sampleRate": self.currentSampleRate,
            "channels": self.currentChannels,
            "format": "f32le",
            "muted": self.isMuted,
            "tappedPids": matched.map { Int($0.pid) },
            "targetPid": Int(self.targetPid),
            "outputHwLatencyMs": outInfo.latencyMs,
            "outputTransport": outInfo.transport,
            "outputDeviceName": outInfo.deviceName,
        ])
    }

    private func buildTapAndAggregateDeviceLocked(objectIDs: [AudioObjectID]) throws {
        // Build CATapDescription targeting the process tree
        // Use .muted (unconditional mute while tap exists) instead of .mutedWhenTapped so
        // Bluetooth devices like AirPods Pro and Chrome helper streams never leak original sound!
        let desc = CATapDescription(stereoMixdownOfProcesses: objectIDs)
        desc.name = "UniversalLiveTranslator-\(targetPid)"
        desc.uuid = UUID()
        desc.isPrivate = true
        desc.muteBehavior = isMuted ? .muted : .unmuted
        self.tapDescription = desc

        var createdTapID: AudioObjectID = kAudioObjectUnknown
        let tapStatus = AudioHardwareCreateProcessTap(desc, &createdTapID)
        guard tapStatus == noErr, createdTapID != kAudioObjectUnknown else {
            throw NSError(
                domain: "CoreAudioTap",
                code: Int(tapStatus),
                userInfo: [
                    NSLocalizedDescriptionKey:
                        "AudioHardwareCreateProcessTap failed (OSStatus \(tapStatus)). Ensure System Audio Recording permission is granted in System Settings > Privacy & Security."
                ]
            )
        }
        self.tapID = createdTapID

        // Query Tap UID & Format
        let tapUID = try getTapUID(tapID: createdTapID)
        let format = try getTapFormat(tapID: createdTapID)
        self.currentSampleRate = format.mSampleRate > 0 ? format.mSampleRate : 48000
        self.currentChannels = format.mChannelsPerFrame > 0 ? format.mChannelsPerFrame : 2
        self.isNonInterleaved = (format.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0

        // Create Private Aggregate Device hosting the Process Tap
        let aggUID = "com.universal.translator.agg.\(UUID().uuidString)"
        let aggregateDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey: "UniversalTranslatorTapDevice",
            kAudioAggregateDeviceUIDKey: aggUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [
                [
                    kAudioSubTapUIDKey: tapUID,
                    kAudioSubTapDriftCompensationKey: true,
                ]
            ],
        ]

        var aggID: AudioObjectID = kAudioObjectUnknown
        let aggStatus = AudioHardwareCreateAggregateDevice(aggregateDesc as CFDictionary, &aggID)
        guard aggStatus == noErr, aggID != kAudioObjectUnknown else {
            teardownTapAndAggregateDeviceLocked()
            throw NSError(
                domain: "CoreAudioTap",
                code: Int(aggStatus),
                userInfo: [
                    NSLocalizedDescriptionKey: "AudioHardwareCreateAggregateDevice failed (OSStatus \(aggStatus))"
                ]
            )
        }
        self.aggregateDeviceID = aggID

        // Request ultra-low-latency 256-frame (~5.3ms at 48kHz) CoreAudio IOProc buffer size
        var requestedFrames: UInt32 = 256
        var bufSizeAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyBufferFrameSize,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        _ = AudioObjectSetPropertyData(
            aggID,
            &bufSizeAddr,
            0,
            nil,
            UInt32(MemoryLayout<UInt32>.stride),
            &requestedFrames
        )

        // Attach IOProc to read raw Float32 PCM buffers and forward to stdout
        let channels = Int(self.currentChannels)
        let nonInterleaved = self.isNonInterleaved

        var createdIOProcID: AudioDeviceIOProcID?
        let ioStatus = AudioDeviceCreateIOProcIDWithBlock(
            &createdIOProcID,
            aggID,
            nil
        ) { [weak self] _, inInputData, _, _, _ in
            guard let self else { return }
            self.handleAudioBufferList(
                inInputData,
                expectedChannels: channels,
                isNonInterleaved: nonInterleaved
            )
        }

        guard ioStatus == noErr, let procID = createdIOProcID else {
            teardownTapAndAggregateDeviceLocked()
            throw NSError(
                domain: "CoreAudioTap",
                code: Int(ioStatus),
                userInfo: [
                    NSLocalizedDescriptionKey: "AudioDeviceCreateIOProcIDWithBlock failed (OSStatus \(ioStatus))"
                ]
            )
        }
        self.ioProcID = procID

        let startStatus = AudioDeviceStart(aggID, procID)
        guard startStatus == noErr else {
            teardownTapAndAggregateDeviceLocked()
            throw NSError(
                domain: "CoreAudioTap",
                code: Int(startStatus),
                userInfo: [
                    NSLocalizedDescriptionKey: "AudioDeviceStart failed (OSStatus \(startStatus))"
                ]
            )
        }
    }

    private func teardownTapAndAggregateDeviceLocked() {
        if let procID = ioProcID, aggregateDeviceID != kAudioObjectUnknown {
            AudioDeviceStop(aggregateDeviceID, procID)
            AudioDeviceDestroyIOProcID(aggregateDeviceID, procID)
            ioProcID = nil
        }
        if aggregateDeviceID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggregateDeviceID)
            aggregateDeviceID = kAudioObjectUnknown
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = kAudioObjectUnknown
        }
        tapDescription = nil
    }

    private func startEmptyProcessPoll() {
        emptyPollTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
        timer.schedule(deadline: .now() + 0.2, repeating: 0.25)
        timer.setEventHandler { [weak self] in
            self?.refreshTappedProcesses(forceReapplyMute: false)
        }
        timer.resume()
        emptyPollTimer = timer
    }

    private func stopEmptyProcessPollLocked() {
        emptyPollTimer?.cancel()
        emptyPollTimer = nil
    }

    private func reapplyTapDescription(emitChangeEvent: Bool) {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !isStopped, tapID != kAudioObjectUnknown, let desc = tapDescription else { return }

        desc.muteBehavior = self.isMuted ? .muted : .unmuted
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyDescription,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var descRef: Unmanaged<CATapDescription>? = Unmanaged.passRetained(desc)
        let size = UInt32(MemoryLayout<Unmanaged<CATapDescription>?>.stride)
        let status = AudioObjectSetPropertyData(tapID, &address, 0, nil, size, &descRef)
        descRef?.release()

        if emitChangeEvent {
            if status == noErr {
                emitEvent(["type": "mute_changed", "muted": self.isMuted])
            } else {
                emitEvent([
                    "type": "error",
                    "message": "Failed to update tap muteBehavior (OSStatus \(status))",
                ])
            }
        }
    }

    func setMuted(_ muted: Bool) {
        stateLock.lock()
        guard !isStopped else {
            stateLock.unlock()
            return
        }
        let changed = self.isMuted != muted
        self.isMuted = muted
        let currentIDs = lastTappedObjectIDs
        if changed && !currentIDs.isEmpty {
            // Rebuild tap cleanly so Bluetooth output devices (e.g. AirPods Pro) honor mute change immediately
            teardownTapAndAggregateDeviceLocked()
            do {
                try buildTapAndAggregateDeviceLocked(objectIDs: currentIDs)
                stateLock.unlock()
                emitEvent(["type": "mute_changed", "muted": muted])
                return
            } catch {
                stateLock.unlock()
                emitEvent(["type": "error", "message": "Failed to toggle mute: \(error.localizedDescription)"])
                return
            }
        }
        stateLock.unlock()
        reapplyTapDescription(emitChangeEvent: true)
    }

    private func installProcessListListener() {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self else { return }
            // Debounce browser helper process bursts by 120ms to avoid back-to-back tap rebuilds
            self.listenerQueue.async { [weak self] in
                guard let self else { return }
                self.processRefreshWorkItem?.cancel()
                let item = DispatchWorkItem { [weak self] in
                    self?.refreshTappedProcesses(forceReapplyMute: false)
                }
                self.processRefreshWorkItem = item
                self.listenerQueue.asyncAfter(deadline: .now() + 0.12, execute: item)
            }
        }
        self.processListListenerBlock = block
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            listenerQueue,
            block
        )
    }

    private func installDefaultOutputListener() {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            // Delay briefly so Bluetooth A2DP / AirPods finish settling on the new route, then rebuild tap cleanly
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.25) { [weak self] in
                self?.installActiveOutputDeviceListener()
                self?.rebuildTapOnRouteChange()
            }
        }
        self.defaultOutputListenerBlock = block
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            listenerQueue,
            block
        )
    }

    private func removeActiveOutputDeviceListener(deviceID: AudioDeviceID, block: AudioObjectPropertyListenerBlock?) {
        guard deviceID != kAudioObjectUnknown, let block else { return }
        var srAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var latAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyLatency,
            mScope: kAudioObjectPropertyScopeOutput,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectRemovePropertyListenerBlock(deviceID, &srAddr, listenerQueue, block)
        AudioObjectRemovePropertyListenerBlock(deviceID, &latAddr, listenerQueue, block)
    }

    /// Watches `NominalSampleRate` and `Latency` on the active default output device so Bluetooth
    /// A2DP (48 kHz, ~185 ms) <-> HFP call mode (16/24 kHz, ~65 ms) transitions emit `output_route_changed`
    /// even when the default output `AudioDeviceID` stays unchanged!
    private func installActiveOutputDeviceListener() {
        var defAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var dev: AudioDeviceID = kAudioObjectUnknown
        var sz = UInt32(MemoryLayout<AudioDeviceID>.stride)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &defAddr, 0, nil, &sz, &dev) == noErr,
              dev != kAudioObjectUnknown
        else { return }

        stateLock.lock()
        let prevDev = watchedOutputDeviceID
        let prevBlock = outputDeviceRateListenerBlock
        if prevDev == dev && prevBlock != nil {
            stateLock.unlock()
            return
        }
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.15) { [weak self] in
                guard let self else { return }
                self.stateLock.lock()
                let active = !self.isStopped && self.tapID != kAudioObjectUnknown
                self.stateLock.unlock()
                guard active else { return }
                let outInfo = getDefaultOutputLatencyInfo()
                emitEvent([
                    "type": "output_route_changed",
                    "outputHwLatencyMs": outInfo.latencyMs,
                    "outputTransport": outInfo.transport,
                    "outputDeviceName": outInfo.deviceName,
                ])
            }
        }
        watchedOutputDeviceID = dev
        outputDeviceRateListenerBlock = block
        stateLock.unlock()

        removeActiveOutputDeviceListener(deviceID: prevDev, block: prevBlock)

        var srAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var latAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyLatency,
            mScope: kAudioObjectPropertyScopeOutput,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectAddPropertyListenerBlock(dev, &srAddr, listenerQueue, block)
        AudioObjectAddPropertyListenerBlock(dev, &latAddr, listenerQueue, block)
    }

    private func installTapListListener() {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyTapList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            // macOS CoreAudio quirk: when another app (e.g. Screen Recording / CleanShot) creates
            // or tears down a system-audio tap, an existing `.muted` tap can lose its mute state
            // on the output device until kAudioTapPropertyDescription is re-applied.
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.2) { [weak self] in
                guard let self else { return }
                self.stateLock.lock()
                let shouldReapply = !self.isStopped && self.isMuted && self.tapID != kAudioObjectUnknown
                self.stateLock.unlock()
                if shouldReapply {
                    self.reapplyTapDescription(emitChangeEvent: false)
                }
            }
        }
        self.tapListListenerBlock = block
        AudioObjectAddPropertyListenerBlock(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            DispatchQueue.global(qos: .utility),
            block
        )
    }

    private func rebuildTapOnRouteChange() {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !isStopped, tapID != kAudioObjectUnknown else { return }
        let outInfo = getDefaultOutputLatencyInfo()
        emitEvent([
            "type": "output_route_changed",
            "outputHwLatencyMs": outInfo.latencyMs,
            "outputTransport": outInfo.transport,
            "outputDeviceName": outInfo.deviceName,
        ])
        let matched = resolveProcessTreeAudioObjects(
            targetPid: targetPid,
            targetBundleId: targetBundleId
        )
        let objectIDs = matched.map { $0.objectID }.sorted()
        guard !objectIDs.isEmpty else { return }
        let prevSampleRate = currentSampleRate
        let prevChannels = currentChannels
        lastTappedObjectIDs = objectIDs
        stopEmptyProcessPollLocked()
        teardownTapAndAggregateDeviceLocked()
        do {
            try buildTapAndAggregateDeviceLocked(objectIDs: objectIDs)
            if currentSampleRate != prevSampleRate || currentChannels != prevChannels {
                emitEvent([
                    "type": "format_changed",
                    "sampleRate": Int(currentSampleRate),
                    "channels": currentChannels,
                    "format": "f32le",
                ])
            }
            emitEvent([
                "type": "processes_updated",
                "tappedPids": matched.map { Int($0.pid) },
            ])
        } catch {
            emitEvent(["type": "error", "message": "Failed to rebuild tap on route change: \(error.localizedDescription)"])
        }
    }

    private func refreshTappedProcesses(forceReapplyMute: Bool = false) {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !isStopped, tapID != kAudioObjectUnknown, let desc = tapDescription else { return }

        let matched = resolveProcessTreeAudioObjects(
            targetPid: targetPid,
            targetBundleId: targetBundleId
        )
        let newObjectIDs = matched.map { $0.objectID }.sorted()
        let wasEmpty = lastTappedObjectIDs.isEmpty
        let hasNewProcess = !Set(newObjectIDs).isSubset(of: Set(lastTappedObjectIDs))
        let listChanged = newObjectIDs != lastTappedObjectIDs && !newObjectIDs.isEmpty
        guard listChanged || forceReapplyMute else { return }

        // CRITICAL macOS CoreAudio fix:
        // 1) If the tap started with 0 processes (Start clicked before Play), mutating desc.processes
        //    leaves the IOProc dead.
        // 2) If a brand-new audio process joins (e.g., Chrome spawns a new Helper (Aperitif) AudioService
        //    when a tab starts playing), mutating kAudioTapPropertyDescription in-place does NOT reliably
        //    mute the newly added process! Rebuilding cleanly guarantees mute engages on every new process,
        //    while closing background tabs (subset of existing IDs) skips rebuild to avoid glitches.
        if (wasEmpty || hasNewProcess) && !newObjectIDs.isEmpty {
            let prevSampleRate = currentSampleRate
            let prevChannels = currentChannels
            lastTappedObjectIDs = newObjectIDs
            stopEmptyProcessPollLocked()
            teardownTapAndAggregateDeviceLocked()
            do {
                try buildTapAndAggregateDeviceLocked(objectIDs: newObjectIDs)
                if currentSampleRate != prevSampleRate || currentChannels != prevChannels {
                    emitEvent([
                        "type": "format_changed",
                        "sampleRate": Int(currentSampleRate),
                        "channels": currentChannels,
                        "format": "f32le",
                    ])
                }
                emitEvent([
                    "type": "processes_updated",
                    "tappedPids": matched.map { Int($0.pid) },
                ])
            } catch {
                emitEvent(["type": "error", "message": "Failed to rebuild tap: \(error.localizedDescription)"])
            }
            return
        }

        if !newObjectIDs.isEmpty {
            lastTappedObjectIDs = newObjectIDs
            stopEmptyProcessPollLocked()
            desc.processes = newObjectIDs
        }
        desc.muteBehavior = isMuted ? .muted : .unmuted

        var address = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyDescription,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var descRef: Unmanaged<CATapDescription>? = Unmanaged.passRetained(desc)
        let size = UInt32(MemoryLayout<Unmanaged<CATapDescription>?>.stride)
        let status = AudioObjectSetPropertyData(tapID, &address, 0, nil, size, &descRef)
        descRef?.release()

        if status == noErr && listChanged {
            emitEvent([
                "type": "processes_updated",
                "tappedPids": matched.map { Int($0.pid) },
            ])
        }
    }

    private func handleAudioBufferList(
        _ bufferListPtr: UnsafePointer<AudioBufferList>,
        expectedChannels: Int,
        isNonInterleaved: Bool
    ) {
        let audioBufferList = UnsafeMutableAudioBufferListPointer(
            UnsafeMutablePointer(mutating: bufferListPtr)
        )
        guard !audioBufferList.isEmpty else { return }

        if !isNonInterleaved || audioBufferList.count == 1 {
            // Interleaved Float32 PCM (standard for stereo/mono mixdown tap) — zero heap allocs
            let buf = audioBufferList[0]
            guard let mData = buf.mData, buf.mDataByteSize > 0 else { return }
            enqueuePcmBytesRT(
                mData.assumingMemoryBound(to: UInt8.self),
                count: Int(buf.mDataByteSize)
            )
        } else {
            // Non-interleaved planar Float32 -> interleave into pre-allocated scratch (zero heap allocs)
            let channelCount = min(audioBufferList.count, expectedChannels)
            guard channelCount > 0, audioBufferList[0].mData != nil else { return }
            let frameCount = Int(audioBufferList[0].mDataByteSize) / MemoryLayout<Float>.stride
            let totalFloats = frameCount * channelCount
            guard frameCount > 0, totalFloats <= interleaveScratchCap else { return }

            for ch in 0..<channelCount {
                guard let chData = audioBufferList[ch].mData else { continue }
                let chSamples = chData.bindMemory(to: Float.self, capacity: frameCount)
                for frame in 0..<frameCount {
                    interleaveScratch[frame * channelCount + ch] = chSamples[frame]
                }
            }
            let rawBytes = UnsafeRawPointer(interleaveScratch).assumingMemoryBound(to: UInt8.self)
            enqueuePcmBytesRT(rawBytes, count: totalFloats * MemoryLayout<Float>.stride)
        }
    }

    /// Real-time safe SPSC enqueue into pre-allocated ring buffer (zero heap allocations, zero ARC,
    /// zero blocking syscalls; `os_unfair_lock` protects only O(1) index updates, ~10 ns).
    @inline(__always)
    private func enqueuePcmBytesRT(_ src: UnsafePointer<UInt8>, count: Int) {
        guard count > 0, count <= ringCapacity else { return }
        os_unfair_lock_lock(&ringIndexLock)
        if writerStopped || (ringCapacity - ringCount) < count {
            os_unfair_lock_unlock(&ringIndexLock)
            return
        }
        let tail = ringTail
        os_unfair_lock_unlock(&ringIndexLock)

        let first = min(count, ringCapacity - tail)
        memcpy(ringBuffer.advanced(by: tail), src, first)
        let rem = count - first
        if rem > 0 {
            memcpy(ringBuffer, src.advanced(by: first), rem)
        }

        os_unfair_lock_lock(&ringIndexLock)
        let wasEmpty = (ringCount == 0)
        ringTail = (tail + count) & (ringCapacity - 1)
        ringCount += count
        os_unfair_lock_unlock(&ringIndexLock)

        if wasEmpty {
            dataReadySem.signal()
        }
    }

    private func startStdoutWriterLoop() {
        os_unfair_lock_lock(&ringIndexLock)
        writerStopped = false
        ringHead = 0
        ringTail = 0
        ringCount = 0
        os_unfair_lock_unlock(&ringIndexLock)

        writeQueue.async { [weak self] in
            guard let self else { return }
            while true {
                os_unfair_lock_lock(&self.ringIndexLock)
                let stopped = self.writerStopped
                let avail = self.ringCount
                let head = self.ringHead
                os_unfair_lock_unlock(&self.ringIndexLock)

                if avail == 0 {
                    if stopped { return }
                    self.dataReadySem.wait()
                    continue
                }

                let chunkLen = min(avail, self.ringCapacity - head)
                let base = self.ringBuffer.advanced(by: head)
                var remaining = chunkLen
                var offset = 0
                while remaining > 0 {
                    let written = Darwin.write(STDOUT_FILENO, base.advanced(by: offset), remaining)
                    if written <= 0 {
                        if errno == EINTR { continue }
                        // Pipe broken -> parent process died; trigger fail-safe cleanup!
                        self.cleanup()
                        Darwin.exit(0)
                    }
                    offset += written
                    remaining -= written
                }

                os_unfair_lock_lock(&self.ringIndexLock)
                self.ringHead = (head + chunkLen) & (self.ringCapacity - 1)
                self.ringCount -= chunkLen
                os_unfair_lock_unlock(&self.ringIndexLock)
            }
        }
    }

    func cleanup() {
        // Serialize concurrent SIGTERM/stdin/stdout callers with cleanupLock so no thread exits
        // early before CoreAudio unmute finishes, while removing CoreAudio property listeners
        // OUTSIDE stateLock to prevent deadlock with an in-flight processListListenerBlock!
        cleanupLock.lock()
        defer { cleanupLock.unlock() }

        stateLock.lock()
        if isStopped {
            stateLock.unlock()
            return
        }
        isStopped = true
        stopEmptyProcessPollLocked()

        let procListener = processListListenerBlock
        processListListenerBlock = nil
        let outListener = defaultOutputListenerBlock
        defaultOutputListenerBlock = nil
        let watchedDev = watchedOutputDeviceID
        watchedOutputDeviceID = kAudioObjectUnknown
        let rateListener = outputDeviceRateListenerBlock
        outputDeviceRateListenerBlock = nil
        let tapListener = tapListListenerBlock
        tapListListenerBlock = nil

        os_unfair_lock_lock(&ringIndexLock)
        writerStopped = true
        os_unfair_lock_unlock(&ringIndexLock)
        dataReadySem.signal()

        // Fail-safe: explicitly unmute BEFORE destroying tap or waiting on property listeners
        if tapID != kAudioObjectUnknown, let desc = tapDescription {
            desc.muteBehavior = .unmuted
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioTapPropertyDescription,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            var descRef: Unmanaged<CATapDescription>? = Unmanaged.passRetained(desc)
            let size = UInt32(MemoryLayout<Unmanaged<CATapDescription>?>.stride)
            _ = AudioObjectSetPropertyData(tapID, &address, 0, nil, size, &descRef)
            descRef?.release()
        }

        if aggregateDeviceID != kAudioObjectUnknown {
            if let procID = ioProcID {
                _ = AudioDeviceStop(aggregateDeviceID, procID)
                _ = AudioDeviceDestroyIOProcID(aggregateDeviceID, procID)
                ioProcID = nil
            }
            _ = AudioHardwareDestroyAggregateDevice(aggregateDeviceID)
            aggregateDeviceID = kAudioObjectUnknown
        }

        if tapID != kAudioObjectUnknown {
            _ = AudioHardwareDestroyProcessTap(tapID)
            tapID = kAudioObjectUnknown
        }
        tapDescription = nil
        stateLock.unlock()

        // Remove CoreAudio property listeners outside stateLock (safe if callback awaits stateLock)
        removeActiveOutputDeviceListener(deviceID: watchedDev, block: rateListener)

        if let block = procListener {
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyProcessObjectList,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                listenerQueue,
                block
            )
        }

        if let block = outListener {
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                listenerQueue,
                block
            )
        }

        if let block = tapListener {
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyTapList,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            AudioObjectRemovePropertyListenerBlock(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                DispatchQueue.global(qos: .utility),
                block
            )
        }
    }

    private func getTapUID(tapID: AudioObjectID) throws -> String {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var cfUID: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.stride)
        let status = AudioObjectGetPropertyData(tapID, &address, 0, nil, &size, &cfUID)
        guard status == noErr, let uid = cfUID?.takeRetainedValue() else {
            throw NSError(
                domain: "CoreAudioTap",
                code: Int(status),
                userInfo: [NSLocalizedDescriptionKey: "Failed to read tap UID (OSStatus \(status))"]
            )
        }
        return uid as String
    }

    private func getTapFormat(tapID: AudioObjectID) throws -> AudioStreamBasicDescription {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.stride)
        let status = AudioObjectGetPropertyData(tapID, &address, 0, nil, &size, &asbd)
        guard status == noErr else {
            throw NSError(
                domain: "CoreAudioTap",
                code: Int(status),
                userInfo: [NSLocalizedDescriptionKey: "Failed to read tap format (OSStatus \(status))"]
            )
        }
        return asbd
    }
}

// MARK: - CLI Entry Point

@main
struct CoreAudioTapCLI {
    static func main() {
        let args = CommandLine.arguments

        if args.contains("--list-apps") {
            let includeIcons = !args.contains("--no-icons")
            listAppsCommand(includeIcons: includeIcons)
            return
        }

        guard let tapIdx = args.firstIndex(of: "--tap"), tapIdx + 1 < args.count,
              let targetPid = Int32(args[tapIdx + 1])
        else {
            emitEvent([
                "type": "error",
                "message": "Usage: coreaudio_tap --list-apps [--no-icons] | --tap <pid> [--muted <0|1>]",
            ])
            Darwin.exit(1)
        }

        var initialMuted = false
        if let muteIdx = args.firstIndex(of: "--muted"), muteIdx + 1 < args.count {
            initialMuted = args[muteIdx + 1] == "1" || args[muteIdx + 1].lowercased() == "true"
        }

        guard #available(macOS 14.2, *) else {
            emitEvent([
                "type": "error",
                "message": "macOS 14.2+ (Sonoma/Sequoia/Tahoe) is required for CoreAudio Process Tap API.",
            ])
            Darwin.exit(1)
        }

        // Ignore SIGPIPE so write() returns EPIPE instead of killing us before cleanup
        signal(SIGPIPE, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)
        signal(SIGHUP, SIG_IGN)

        let controller = ProcessTapController(targetPid: targetPid, initialMuted: initialMuted)

        let cleanupAndExit: @Sendable () -> Void = {
            controller.cleanup()
            Darwin.exit(0)
        }

        // Signal fail-safe sources
        let signalQueue = DispatchQueue(label: "com.universal.translator.signals")
        let signals: [Int32] = [SIGINT, SIGTERM, SIGHUP]
        var sources: [DispatchSourceSignal] = []
        for sig in signals {
            let source = DispatchSource.makeSignalSource(signal: sig, queue: signalQueue)
            source.setEventHandler { cleanupAndExit() }
            source.resume()
            sources.append(source)
        }

        do {
            try controller.start()
        } catch {
            emitEvent(["type": "error", "message": error.localizedDescription])
            controller.cleanup()
            Darwin.exit(1)
        }

        // Listen for control commands on stdin; EOF triggers automatic fail-safe unmute & exit
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed == "MUTE 1" {
                    controller.setMuted(true)
                } else if trimmed == "MUTE 0" {
                    controller.setMuted(false)
                } else if trimmed == "STOP" {
                    cleanupAndExit()
                }
            }
            // Stdin closed (parent Electron app crashed or exited) -> fail-safe restore!
            cleanupAndExit()
        }

        // Keep RunLoop alive
        withExtendedLifetime(sources) {
            dispatchMain()
        }
    }
}
