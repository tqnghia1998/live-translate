import AVFoundation
import Darwin
import Foundation

// MARK: - Stderr NDJSON Emitter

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

// MARK: - Voice Quality Selection (.premium > .enhanced > .default)

struct SelectedVoiceInfo {
    let voice: AVSpeechSynthesisVoice?
    let language: String
    let name: String
    let identifier: String
    let qualityLabel: String
    let isCompactOnly: Bool

    func toDict() -> [String: Any] {
        return [
            "language": language,
            "voiceName": name,
            "voiceIdentifier": identifier,
            "quality": qualityLabel,
            "isCompactOnly": isCompactOnly,
        ]
    }
}

func qualityRank(_ quality: AVSpeechSynthesisVoiceQuality) -> Int {
    if #available(macOS 13.0, iOS 16.0, *) {
        if quality == .premium { return 3 }
    }
    if quality == .enhanced { return 2 }
    return 1
}

func qualityName(_ quality: AVSpeechSynthesisVoiceQuality) -> String {
    if #available(macOS 13.0, iOS 16.0, *) {
        if quality == .premium { return "premium" }
    }
    if quality == .enhanced { return "enhanced" }
    return "default"
}

func naturalnessRank(_ voice: AVSpeechSynthesisVoice) -> Int {
    let id = voice.identifier.lowercased()
    if id.contains(".voice.premium.") || id.contains(".siri.natural.") { return 50 }
    if id.contains(".voice.enhanced.") { return 40 }
    if id.contains(".voice.compact.") { return 30 }
    if id.contains(".voice.super-compact.") { return 25 }
    if id.contains(".ttsbundle.") { return 20 }
    if id.contains(".eloquence.") { return 5 }
    if id.contains("com.apple.speech.synthesis.voice.") { return 1 }
    return 15
}

func energyRank(_ voice: AVSpeechSynthesisVoice, baseLang: String) -> Int {
    let n = voice.name.lowercased()
    if baseLang == "en" {
        // Prefer bright, lively, expressive English voices over flat compact Samantha
        if n.contains("zoe") { return 100 }
        if n.contains("ava") { return 95 }
        if n.contains("nicky") { return 90 }
        if n.contains("karen") { return 85 }     // Crisp, upbeat Australian female (installed by default)
        if n.contains("tessa") { return 82 }     // Lively South African female
        if n.contains("moira") { return 78 }     // Expressive Irish female
        if n.contains("allison") { return 75 }
        if n.contains("serena") { return 72 }
        if n.contains("stephanie") { return 70 }
        if n.contains("matilda") { return 68 }
        if n.contains("samantha") { return 55 }
        if n.contains("daniel") { return 50 }
        return 40
    }
    if baseLang == "zh" {
        if n.contains("lili") { return 95 }
        if n.contains("tingting") { return 88 }
        if n.contains("meijia") { return 84 }
        return 40
    }
    return 50
}

func selectBestVoice(for bcp47Language: String) -> SelectedVoiceInfo {
    let targetLower = bcp47Language.lowercased()
    let baseLang = targetLower.split(separator: "-").first.map(String.init) ?? targetLower

    let allVoices = AVSpeechSynthesisVoice.speechVoices()
    let systemDefaultId = AVSpeechSynthesisVoice(language: bcp47Language)?.identifier

    let exactMatches = allVoices.filter { $0.language.lowercased() == targetLower }
    let prefixMatches = allVoices.filter {
        let lang = $0.language.lowercased()
        return lang == baseLang || lang.hasPrefix(baseLang + "-")
    }

    // For English, search across all en-* voices so energetic voices (e.g. Zoe, Ava, Karen, Tessa)
    // can be chosen over flat compact Samantha; for other languages keep exact locale first.
    let candidates = (baseLang == "en" && !prefixMatches.isEmpty)
        ? prefixMatches
        : (!exactMatches.isEmpty ? exactMatches : prefixMatches)

    let best = candidates.max { lhs, rhs in
        // 1. Quality tier strictly first: .premium > .enhanced > .default
        let lRank = qualityRank(lhs.quality)
        let rRank = qualityRank(rhs.quality)
        if lRank != rRank { return lRank < rRank }

        // 2. Always keep modern voices above legacy Eloquence/novelty voices
        let lModern = naturalnessRank(lhs) >= 20 ? 1 : 0
        let rModern = naturalnessRank(rhs) >= 20 ? 1 : 0
        if lModern != rModern { return lModern < rModern }

        // 3. Prefer energetic, lively voices (e.g. Zoe/Ava/Karen/Tessa over flat Samantha)
        let lEnergy = energyRank(lhs, baseLang: baseLang)
        let rEnergy = energyRank(rhs, baseLang: baseLang)
        if lEnergy != rEnergy { return lEnergy < rEnergy }

        // 4. Higher naturalness tier
        let lNat = naturalnessRank(lhs)
        let rNat = naturalnessRank(rhs)
        if lNat != rNat { return lNat < rNat }

        // 5. Exact BCP-47 region match
        let lExact = lhs.language.lowercased() == targetLower ? 1 : 0
        let rExact = rhs.language.lowercased() == targetLower ? 1 : 0
        if lExact != rExact { return lExact < rExact }

        // 6. Prefer macOS system default voice if still tied
        let lDef = (systemDefaultId != nil && lhs.identifier == systemDefaultId) ? 1 : 0
        let rDef = (systemDefaultId != nil && rhs.identifier == systemDefaultId) ? 1 : 0
        if lDef != rDef { return lDef < rDef }

        return lhs.name > rhs.name
    }

    let chosen = best ?? AVSpeechSynthesisVoice(language: bcp47Language)
    if let v = chosen {
        let qLabel = qualityName(v.quality)
        return SelectedVoiceInfo(
            voice: v,
            language: v.language,
            name: v.name,
            identifier: v.identifier,
            qualityLabel: qLabel,
            isCompactOnly: qualityRank(v.quality) <= 1
        )
    }

    return SelectedVoiceInfo(
        voice: nil,
        language: bcp47Language,
        name: "System Default",
        identifier: "",
        qualityLabel: "default",
        isCompactOnly: true
    )
}

// MARK: - Apple AVSpeechSynthesizer Controller

final class AppleTtsController: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    private let synthesizer = AVSpeechSynthesizer()
    private var voiceCache: [String: SelectedVoiceInfo] = [:]
    private let lock = NSLock()

    override init() {
        super.init()
        configureAudioSessionIfNeeded()
        synthesizer.delegate = self
    }

    private func configureAudioSessionIfNeeded() {
        #if os(iOS)
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.defaultToSpeaker, .allowBluetooth]
            )
            try session.setActive(true)
            synthesizer.usesApplicationAudioSession = true
        } catch {
            emitEvent([
                "type": "warning",
                "message": "AVAudioSession voiceChat AEC setup failed: \(error.localizedDescription)",
            ])
        }
        #endif
    }

    func inspectVoice(language: String) -> SelectedVoiceInfo {
        lock.lock()
        defer { lock.unlock() }
        if let cached = voiceCache[language] {
            return cached
        }
        let info = selectBestVoice(for: language)
        voiceCache[language] = info
        return info
    }

    func speak(text: String, language: String, rate: Float?) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        let voiceInfo = inspectVoice(language: language)
        let utterance = AVSpeechUtterance(string: trimmed)
        utterance.voice = voiceInfo.voice ?? AVSpeechSynthesisVoice(language: language)

        // Clamp speaking rate safely inside AVSpeechUtterance bounds (default 0.52 = 1.1x crisp pacing)
        let targetRate = rate ?? 0.52
        utterance.rate = max(
            AVSpeechUtteranceMinimumSpeechRate,
            min(AVSpeechUtteranceMaximumSpeechRate, targetRate)
        )
        // Subtle +7% pitch lift gives noticeably brighter, livelier vocal energy
        utterance.pitchMultiplier = 1.07
        utterance.preUtteranceDelay = 0.0
        utterance.postUtteranceDelay = 0.0

        DispatchQueue.main.async {
            self.synthesizer.speak(utterance)
        }
    }

    func stopSpeaking() {
        DispatchQueue.main.async {
            if self.synthesizer.isSpeaking || self.synthesizer.isPaused {
                self.synthesizer.stopSpeaking(at: .immediate)
            }
        }
    }

    func stopSpeakingSync() {
        if Thread.isMainThread {
            _ = self.synthesizer.stopSpeaking(at: .immediate)
        } else {
            DispatchQueue.main.sync {
                _ = self.synthesizer.stopSpeaking(at: .immediate)
            }
        }
    }

    // MARK: AVSpeechSynthesizerDelegate

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        emitEvent([
            "type": "speech_start",
            "ts": Int64(Date().timeIntervalSince1970 * 1000.0),
            "chars": utterance.speechString.count,
        ])
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        emitEvent([
            "type": "speech_finish",
            "ts": Int64(Date().timeIntervalSince1970 * 1000.0),
        ])
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        emitEvent(["type": "speech_cancel"])
    }
}

// MARK: - CLI Entry Point

@main
struct AppleTtsCLI {
    static func main() {
        let args = CommandLine.arguments

        // One-shot inspection mode: `apple_tts --inspect-voice en-US`
        if let idx = args.firstIndex(of: "--inspect-voice"), idx + 1 < args.count {
            let lang = args[idx + 1]
            let info = selectBestVoice(for: lang)
            if let data = try? JSONSerialization.data(withJSONObject: info.toDict()),
               let json = String(data: data, encoding: .utf8)
            {
                print(json)
                fflush(stdout)
            }
            return
        }

        var initialLang = "en-US"
        if let idx = args.firstIndex(of: "--lang"), idx + 1 < args.count {
            initialLang = args[idx + 1]
        }

        signal(SIGPIPE, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        signal(SIGTERM, SIG_IGN)

        let controller = AppleTtsController()
        let initialVoice = controller.inspectVoice(language: initialLang)

        let cleanupAndExit: @Sendable () -> Void = {
            controller.stopSpeakingSync()
            Darwin.exit(0)
        }

        let sigQueue = DispatchQueue(label: "com.universal.translator.apple-tts-signals")
        var sources: [DispatchSourceSignal] = []
        for sig in [SIGINT, SIGTERM, SIGHUP] {
            let src = DispatchSource.makeSignalSource(signal: sig, queue: sigQueue)
            src.setEventHandler { cleanupAndExit() }
            src.resume()
            sources.append(src)
        }

        var readyPayload = initialVoice.toDict()
        readyPayload["type"] = "ready"
        emitEvent(readyPayload)

        // Read NDJSON commands from stdin
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let cmd = obj["cmd"] as? String
                else { continue }

                switch cmd {
                case "speak":
                    let text = (obj["text"] as? String) ?? ""
                    let lang = (obj["language"] as? String) ?? initialLang
                    let rate = (obj["rate"] as? NSNumber)?.floatValue
                    controller.speak(text: text, language: lang, rate: rate)

                case "stop":
                    controller.stopSpeaking()

                case "inspect":
                    let lang = (obj["language"] as? String) ?? initialLang
                    var payload = controller.inspectVoice(language: lang).toDict()
                    payload["type"] = "voice_info"
                    emitEvent(payload)

                case "quit":
                    cleanupAndExit()

                default:
                    break
                }
            }
            cleanupAndExit()
        }

        withExtendedLifetime(sources) {
            RunLoop.main.run()
        }
    }
}
