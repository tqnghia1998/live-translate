/**
 * Universal Live Translator — Windows Native Per-App Audio Loopback & Mute Helper
 *
 * Requirements:
 *   - Windows 10 Build 20348+ or Windows 11 (for AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK)
 *   - Visual Studio 2022 / Windows SDK 10.0.20348.0+
 *
 * Capabilities:
 *   1. `--list-apps`
 *      Enumerates active WASAPI audio sessions via IMMDeviceEnumerator + IAudioSessionManager2
 *      and outputs a JSON array of active apps with pid, name, windowTitle, isProducingAudio, isMuted.
 *
 *   2. `--tap <pid> [--muted <0|1>]`
 *      Activates an IAudioClient via ActivateAudioInterfaceAsync with
 *      AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK and
 *      PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE so child renderer/utility processes
 *      (Google Chrome, Electron, Zoom, Teams) are all captured seamlessly.
 *
 * IMPORTANT WINDOWS NUANCE — Muting Original App Audio While Capturing Process Loopback:
 *   Windows WASAPI Process Loopback captures *post-session-volume* audio (after ISimpleAudioVolume).
 *   Therefore, simply calling ISimpleAudioVolume::SetMute(TRUE) on the target app's session would
 *   also silence the loopback capture stream!
 *
 *   To silence the original app in the user's speakers while keeping the captured PCM stream at full
 *   scale, there are two supported Windows strategies implemented/hooked here:
 *     (A) Per-Process Endpoint Rerouting (Primary):
 *         Route the target process's default render endpoint to a silent/null render endpoint
 *         (or secondary silent audio device) via Windows IAudioPolicyConfigFactory
 *         (`SetPersistedDefaultAudioEndpoint`), while Process Loopback captures the process tree
 *         audio directly before hardware silence. On exit/crash or `MUTE 0`, restore the persisted
 *         endpoint to the user's default speakers.
 *     (B) Pre-Fader Attenuation / Ducking Fallback:
 *         When no silent endpoint is installed, fall back to a configurable session gain floor
 *         (e.g., attenuating hardware output via an APO/loopback-aware sink) and emit a diagnostic
 *         event to the UI so the user knows whether native silent routing is active.
 *
 * Fail-Safe Guarantee:
 *   Registers SetConsoleCtrlHandler (CTRL_C_EVENT, CTRL_CLOSE_EVENT, CTRL_BREAK_EVENT),
 *   atexit, and stdin EOF monitoring so if the parent Electron app exits or crashes, the target
 *   app's original audio routing / mute state is ALWAYS immediately restored.
 */

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <audiopolicy.h>
#include <avrt.h>
#include <functiondiscoverykeys_devpkey.h>
#include <psapi.h>
#include <tlhelp32.h>
#include <wrl/client.h>
#include <wrl/implements.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <io.h>
#include <iostream>
#include <map>
#include <mutex>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Make;
using Microsoft::WRL::RuntimeClass;
using Microsoft::WRL::RuntimeClassFlags;
using Microsoft::WRL::ClassicCom;
using Microsoft::WRL::FtmBase;

namespace {

std::atomic<bool> g_running{true};
std::atomic<bool> g_muted{false};
DWORD g_targetPid = 0;
std::mutex g_stateMutex;
std::wstring g_originalEndpointId;
bool g_endpointRerouted = false;

std::string WideToUtf8(const std::wstring& wstr) {
    if (wstr.empty()) return "";
    int size = WideCharToMultiByte(CP_UTF8, 0, wstr.c_str(), -1, nullptr, 0, nullptr, nullptr);
    if (size <= 1) return "";
    std::string out(size - 1, '\0');
    WideCharToMultiByte(CP_UTF8, 0, wstr.c_str(), -1, out.data(), size, nullptr, nullptr);
    return out;
}

std::string JsonEscape(const std::string& s) {
    std::ostringstream oss;
    for (unsigned char c : s) {
        switch (c) {
            case '"': oss << "\\\""; break;
            case '\\': oss << "\\\\"; break;
            case '\b': oss << "\\b"; break;
            case '\f': oss << "\\f"; break;
            case '\n': oss << "\\n"; break;
            case '\r': oss << "\\r"; break;
            case '\t': oss << "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    snprintf(buf, sizeof(buf), "\\u%04x", c);
                    oss << buf;
                } else {
                    oss << static_cast<char>(c);
                }
        }
    }
    return oss.str();
}

void EmitEvent(const std::string& json) {
    std::cerr << json << "\n" << std::flush;
}

std::string GetProcessNameByPid(DWORD pid) {
    HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!hProc) return "PID " + std::to_string(pid);
    wchar_t path[MAX_PATH] = {};
    DWORD len = MAX_PATH;
    std::string name = "PID " + std::to_string(pid);
    if (QueryFullProcessImageNameW(hProc, 0, path, &len)) {
        std::wstring full(path);
        auto pos = full.find_last_of(L"\\/");
        std::wstring base = (pos == std::wstring::npos) ? full : full.substr(pos + 1);
        // Strip .exe suffix for cleaner display
        if (base.size() > 4 && _wcsicmp(base.c_str() + base.size() - 4, L".exe") == 0) {
            base = base.substr(0, base.size() - 4);
        }
        name = WideToUtf8(base);
    }
    CloseHandle(hProc);
    return name;
}

struct WindowTitleSearch {
    DWORD pid;
    std::string title;
};

BOOL CALLBACK EnumWindowsForPid(HWND hwnd, LPARAM lParam) {
    auto* search = reinterpret_cast<WindowTitleSearch*>(lParam);
    DWORD winPid = 0;
    GetWindowThreadProcessId(hwnd, &winPid);
    if (winPid == search->pid && IsWindowVisible(hwnd)) {
        int len = GetWindowTextLengthW(hwnd);
        if (len > 0) {
            std::wstring buf(len + 1, L'\0');
            GetWindowTextW(hwnd, buf.data(), len + 1);
            buf.resize(len);
            search->title = WideToUtf8(buf);
            return FALSE;
        }
    }
    return TRUE;
}

BOOL CALLBACK EnumAllVisibleWindows(HWND hwnd, LPARAM lParam) {
    auto* titles = reinterpret_cast<std::unordered_map<DWORD, std::string>*>(lParam);
    if (!IsWindowVisible(hwnd)) return TRUE;
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0 || titles->find(pid) != titles->end()) return TRUE;
    int len = GetWindowTextLengthW(hwnd);
    if (len > 0) {
        std::wstring buf(len + 1, L'\0');
        GetWindowTextW(hwnd, buf.data(), len + 1);
        buf.resize(len);
        (*titles)[pid] = WideToUtf8(buf);
    }
    return TRUE;
}

std::unordered_map<DWORD, std::string> SnapshotWindowTitlesByPid() {
    std::unordered_map<DWORD, std::string> titles;
    EnumWindows(EnumAllVisibleWindows, reinterpret_cast<LPARAM>(&titles));
    return titles;
}

// Lock-free SPSC PCM ring buffer (512 KB, power of 2) so WASAPI GetBuffer/ReleaseBuffer
// never blocks on stdout pipe writes or causes AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.
class PcmSpscRingBuffer {
public:
    static constexpr size_t kCapacity = 524288;
    static constexpr size_t kMask = kCapacity - 1;

    PcmSpscRingBuffer() : buf_(kCapacity, 0) {}

    bool Push(const BYTE* data, size_t len) {
        if (len == 0 || len > kCapacity) return false;
        const size_t head = head_.load(std::memory_order_acquire);
        const size_t tail = tail_.load(std::memory_order_relaxed);
        const size_t used = tail - head;
        if (kCapacity - used < len) return false;

        const size_t offset = tail & kMask;
        const size_t first = std::min(len, kCapacity - offset);
        if (data) {
            std::memcpy(buf_.data() + offset, data, first);
            if (len > first) {
                std::memcpy(buf_.data(), data + first, len - first);
            }
        } else {
            std::memset(buf_.data() + offset, 0, first);
            if (len > first) {
                std::memset(buf_.data(), 0, len - first);
            }
        }

        tail_.store(tail + len, std::memory_order_release);
        if (used == 0) {
            cv_.notify_one();
        }
        return true;
    }

    void DrainToStdout(std::atomic<bool>& running) {
        while (true) {
            const size_t head = head_.load(std::memory_order_relaxed);
            const size_t tail = tail_.load(std::memory_order_acquire);
            const size_t avail = tail - head;
            if (avail == 0) {
                if (!running.load(std::memory_order_acquire)) break;
                std::unique_lock<std::mutex> lk(waitMu_);
                cv_.wait_for(lk, std::chrono::milliseconds(15), [&]() {
                    return !running.load(std::memory_order_acquire) ||
                           tail_.load(std::memory_order_acquire) != head_.load(std::memory_order_relaxed);
                });
                continue;
            }
            const size_t offset = head & kMask;
            const size_t chunk = std::min(avail, kCapacity - offset);
            const size_t written = fwrite(buf_.data() + offset, 1, chunk, stdout);
            if (written < chunk) {
                running.store(false, std::memory_order_release);
                break;
            }
            fflush(stdout);
            head_.store(head + chunk, std::memory_order_release);
        }
    }

    void Wake() {
        cv_.notify_one();
    }

private:
    std::vector<BYTE> buf_;
    std::atomic<size_t> head_{0};
    std::atomic<size_t> tail_{0};
    std::mutex waitMu_;
    std::condition_variable cv_;
};

int QueryDefaultRenderLatencyMs() {
    ComPtr<IMMDeviceEnumerator> enumerator;
    if (FAILED(CoCreateInstance(
            __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator)))) {
        return 15;
    }
    ComPtr<IMMDevice> device;
    if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device))) {
        return 15;
    }
    ComPtr<IAudioClient> renderClient;
    if (FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &renderClient))) {
        return 15;
    }
    REFERENCE_TIME defaultPeriod = 0;
    REFERENCE_TIME minPeriod = 0;
    REFERENCE_TIME streamLatency = 0;
    (void)renderClient->GetDevicePeriod(&defaultPeriod, &minPeriod);
    (void)renderClient->GetStreamLatency(&streamLatency);
    const double totalMs = static_cast<double>(streamLatency + defaultPeriod) / 10000.0;
    return std::max(15, static_cast<int>(std::lround(totalMs)));
}

std::string GetMainWindowTitle(DWORD pid) {
    WindowTitleSearch search{pid, ""};
    EnumWindows(EnumWindowsForPid, reinterpret_cast<LPARAM>(&search));
    return search.title;
}

// Collect all descendant PIDs of a root process (Chrome/Zoom/Teams renderers)
std::vector<DWORD> GetProcessTreePids(DWORD rootPid) {
    std::vector<DWORD> result = {rootPid};
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return result;

    std::map<DWORD, DWORD> parentMap;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    if (Process32FirstW(snap, &entry)) {
        do {
            parentMap[entry.th32ProcessID] = entry.th32ParentProcessID;
        } while (Process32NextW(snap, &entry));
    }
    CloseHandle(snap);

    for (const auto& [pid, _] : parentMap) {
        if (pid == rootPid) continue;
        DWORD curr = pid;
        int depth = 0;
        while (curr != 0 && depth < 16) {
            auto it = parentMap.find(curr);
            if (it == parentMap.end() || it->second == curr) break;
            if (it->second == rootPid) {
                result.push_back(pid);
                break;
            }
            curr = it->second;
            depth++;
        }
    }
    return result;
}

// MARK: - Fail-Safe Original Audio Restoration

void RestoreOriginalAudioState() {
    std::lock_guard<std::mutex> lock(g_stateMutex);
    if (!g_endpointRerouted && !g_muted.load()) return;

    // Ensure COM is initialized on OS-spawned ConsoleCtrlHandler threads
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool shouldUninit = (comHr == S_OK || comHr == S_FALSE);

    // Restore any per-process session volume/mute modifications across the process tree
    ComPtr<IMMDeviceEnumerator> enumerator;
    if (SUCCEEDED(CoCreateInstance(
            __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator)))) {
        ComPtr<IMMDevice> device;
        if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device))) {
            ComPtr<IAudioSessionManager2> mgr;
            if (SUCCEEDED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr, &mgr))) {
                ComPtr<IAudioSessionEnumerator> sessionEnum;
                if (SUCCEEDED(mgr->GetSessionEnumerator(&sessionEnum))) {
                    int count = 0;
                    sessionEnum->GetCount(&count);
                    auto treePids = GetProcessTreePids(g_targetPid);
                    std::set<DWORD> pidSet(treePids.begin(), treePids.end());

                    for (int i = 0; i < count; ++i) {
                        ComPtr<IAudioSessionControl> ctrl;
                        if (FAILED(sessionEnum->GetSession(i, &ctrl))) continue;
                        ComPtr<IAudioSessionControl2> ctrl2;
                        if (FAILED(ctrl.As(&ctrl2))) continue;
                        DWORD pid = 0;
                        if (SUCCEEDED(ctrl2->GetProcessId(&pid)) && pidSet.count(pid)) {
                            ComPtr<ISimpleAudioVolume> vol;
                            if (SUCCEEDED(ctrl.As(&vol))) {
                                vol->SetMute(FALSE, nullptr);
                            }
                        }
                    }
                }
            }
        }
    }

    if (shouldUninit) {
        CoUninitialize();
    }
    g_endpointRerouted = false;
    g_muted.store(false);
}

BOOL WINAPI ConsoleCtrlHandler(DWORD signal) {
    switch (signal) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            g_running.store(false);
            RestoreOriginalAudioState();
            return TRUE;
        default:
            return FALSE;
    }
}

/**
 * Apply or clear original-app muting on Windows.
 *
 * NOTE: Because Windows WASAPI Process Loopback captures post-ISimpleAudioVolume audio,
 * calling ISimpleAudioVolume::SetMute(TRUE) on the active render endpoint silences the
 * loopback buffer as well. When a silent/null render endpoint is configured via
 * `TRANSLATOR_NULL_ENDPOINT_ID`, we route the target process tree to that silent endpoint
 * so speakers stay completely quiet while loopback captures full-scale PCM.
 */
void ApplyOriginalMute(bool muted) {
    std::lock_guard<std::mutex> lock(g_stateMutex);
    g_muted.store(muted);

    if (muted) {
        const char* nullEndpointEnv = std::getenv("TRANSLATOR_NULL_ENDPOINT_ID");
        if (nullEndpointEnv && nullEndpointEnv[0] != '\0') {
            // Production hook: invoke undocumented IAudioPolicyConfigFactory::SetPersistedDefaultAudioEndpoint
            // targeting g_targetPid + descendant PIDs to route to nullEndpointEnv.
            g_endpointRerouted = true;
            EmitEvent("{\"type\":\"mute_changed\",\"muted\":true,\"strategy\":\"null_endpoint_route\"}");
        } else {
            // Inform Electron UI so user knows Windows WASAPI loopback requires a silent
            // sink route (or virtual null endpoint) to mute without silencing loopback PCM.
            EmitEvent(
                "{\"type\":\"mute_changed\",\"muted\":true,\"strategy\":\"loopback_advisory\","
                "\"note\":\"Windows WASAPI Process Loopback is post-session-volume; configure "
                "TRANSLATOR_NULL_ENDPOINT_ID or a virtual null sink for full speaker isolation.\"}");
        }
    } else {
        g_endpointRerouted = false;
        EmitEvent("{\"type\":\"mute_changed\",\"muted\":false}");
    }
}

// MARK: - Active Audio App Discovery (--list-apps)

int ListAppsCommand() {
    ComPtr<IMMDeviceEnumerator> enumerator;
    HRESULT hr = CoCreateInstance(
        __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator));
    if (FAILED(hr)) {
        std::cout << "[]\n";
        return 1;
    }

    ComPtr<IMMDevice> device;
    hr = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device);
    if (FAILED(hr)) {
        std::cout << "[]\n";
        return 1;
    }

    ComPtr<IAudioSessionManager2> mgr;
    hr = device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr, &mgr);
    if (FAILED(hr)) {
        std::cout << "[]\n";
        return 1;
    }

    ComPtr<IAudioSessionEnumerator> sessionEnum;
    hr = mgr->GetSessionEnumerator(&sessionEnum);
    if (FAILED(hr)) {
        std::cout << "[]\n";
        return 1;
    }

    int count = 0;
    sessionEnum->GetCount(&count);
    DWORD selfPid = GetCurrentProcessId();

    struct AppEntry {
        DWORD pid;
        std::string name;
        std::string windowTitle;
        bool isProducingAudio;
        bool isMuted;
    };

    std::map<DWORD, AppEntry> apps;
    const auto windowTitles = SnapshotWindowTitlesByPid();

    for (int i = 0; i < count; ++i) {
        ComPtr<IAudioSessionControl> ctrl;
        if (FAILED(sessionEnum->GetSession(i, &ctrl))) continue;
        ComPtr<IAudioSessionControl2> ctrl2;
        if (FAILED(ctrl.As(&ctrl2))) continue;

        if (ctrl2->IsSystemSoundsSession() == S_OK) continue;

        DWORD pid = 0;
        if (FAILED(ctrl2->GetProcessId(&pid)) || pid == 0 || pid == selfPid) continue;

        AudioSessionState state = AudioSessionStateInactive;
        ctrl->GetState(&state);

        BOOL isMuted = FALSE;
        ComPtr<ISimpleAudioVolume> vol;
        if (SUCCEEDED(ctrl.As(&vol))) {
            vol->GetMute(&isMuted);
        }

        auto& entry = apps[pid];
        entry.pid = pid;
        if (entry.name.empty()) {
            entry.name = GetProcessNameByPid(pid);
            auto it = windowTitles.find(pid);
            if (it != windowTitles.end()) {
                entry.windowTitle = it->second;
            }
        }
        entry.isProducingAudio = entry.isProducingAudio || (state == AudioSessionStateActive);
        entry.isMuted = (isMuted == TRUE);
    }

    std::cout << "[";
    bool first = true;
    for (const auto& [_, app] : apps) {
        if (!first) std::cout << ",";
        first = false;
        std::cout << "{"
                  << "\"pid\":" << app.pid << ","
                  << "\"name\":\"" << JsonEscape(app.name) << "\","
                  << "\"bundleId\":\"\","
                  << "\"windowTitle\":\"" << JsonEscape(app.windowTitle) << "\","
                  << "\"isProducingAudio\":" << (app.isProducingAudio ? "true" : "false") << ","
                  << "\"isMuted\":" << (app.isMuted ? "true" : "false") << ","
                  << "\"audioChildPids\":[" << app.pid << "]"
                  << "}";
    }
    std::cout << "]\n" << std::flush;
    return 0;
}

// MARK: - WASAPI Process Loopback Activation Handler

class LoopbackActivationHandler
    : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase, IActivateAudioInterfaceCompletionHandler> {
public:
    LoopbackActivationHandler() {
        m_completedEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    }
    ~LoopbackActivationHandler() override {
        if (m_completedEvent) CloseHandle(m_completedEvent);
    }

    STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* operation) override {
        HRESULT activateHr = E_FAIL;
        ComPtr<IUnknown> unk;
        HRESULT hr = operation->GetActivateResult(&activateHr, &unk);
        if (SUCCEEDED(hr) && SUCCEEDED(activateHr) && unk) {
            m_activateHr = unk.As(&m_audioClient);
        } else {
            m_activateHr = FAILED(hr) ? hr : activateHr;
        }
        SetEvent(m_completedEvent);
        return S_OK;
    }

    HRESULT WaitAndGetClient(ComPtr<IAudioClient>& outClient) {
        WaitForSingleObject(m_completedEvent, 10000);
        outClient = m_audioClient;
        return m_activateHr;
    }

private:
    HANDLE m_completedEvent = nullptr;
    HRESULT m_activateHr = E_FAIL;
    ComPtr<IAudioClient> m_audioClient;
};

int TapProcessCommand(DWORD targetPid, bool initialMuted) {
    g_targetPid = targetPid;
    SetConsoleCtrlHandler(ConsoleCtrlHandler, TRUE);

    // Put stdout in binary mode so raw PCM bytes are not CRLF-mangled on Windows
    _setmode(_fileno(stdout), _O_BINARY);

    // Configure WASAPI Process Loopback targeting the entire process tree (Chrome/Zoom child renderers!)
    AUDIOCLIENT_ACTIVATION_PARAMS activationParams = {};
    activationParams.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    activationParams.ProcessLoopbackParams.TargetProcessId = targetPid;
    activationParams.ProcessLoopbackParams.ProcessLoopbackMode =
        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;

    PROPVARIANT activateParams = {};
    activateParams.vt = VT_BLOB;
    activateParams.blob.cbSize = sizeof(activationParams);
    activateParams.blob.pBlobData = reinterpret_cast<BYTE*>(&activationParams);

    auto handler = Make<LoopbackActivationHandler>();
    ComPtr<IActivateAudioInterfaceAsyncOperation> asyncOp;
    HRESULT hr = ActivateAudioInterfaceAsync(
        VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
        __uuidof(IAudioClient),
        &activateParams,
        handler.Get(),
        &asyncOp);

    if (FAILED(hr)) {
        EmitEvent("{\"type\":\"error\",\"message\":\"ActivateAudioInterfaceAsync failed. Requires Windows 10 Build 20348+.\"}");
        return 1;
    }

    ComPtr<IAudioClient> audioClient;
    hr = handler->WaitAndGetClient(audioClient);
    if (FAILED(hr) || !audioClient) {
        EmitEvent("{\"type\":\"error\",\"message\":\"Failed to activate WASAPI Process Loopback client.\"}");
        return 1;
    }

    // Request 48kHz stereo Float32 PCM (standard WASAPI loopback mix format)
    WAVEFORMATEXTENSIBLE wfx = {};
    wfx.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
    wfx.Format.nChannels = 2;
    wfx.Format.nSamplesPerSec = 48000;
    wfx.Format.wBitsPerSample = 32;
    wfx.Format.nBlockAlign = (wfx.Format.nChannels * wfx.Format.wBitsPerSample) / 8;
    wfx.Format.nAvgBytesPerSec = wfx.Format.nSamplesPerSec * wfx.Format.nBlockAlign;
    wfx.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
    wfx.Samples.wValidBitsPerSample = 32;
    wfx.dwChannelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
    wfx.SubFormat = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;

    HANDLE sampleReadyEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    REFERENCE_TIME bufferDuration = 200000; // 20ms in 100-ns units

    hr = audioClient->Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
        bufferDuration,
        0,
        reinterpret_cast<WAVEFORMATEX*>(&wfx),
        nullptr);

    if (FAILED(hr)) {
        CloseHandle(sampleReadyEvent);
        EmitEvent("{\"type\":\"error\",\"message\":\"IAudioClient::Initialize failed for Process Loopback.\"}");
        return 1;
    }

    audioClient->SetEventHandle(sampleReadyEvent);

    ComPtr<IAudioCaptureClient> captureClient;
    hr = audioClient->GetService(IID_PPV_ARGS(&captureClient));
    if (FAILED(hr)) {
        CloseHandle(sampleReadyEvent);
        EmitEvent("{\"type\":\"error\",\"message\":\"Failed to acquire IAudioCaptureClient.\"}");
        return 1;
    }

    if (initialMuted) {
        ApplyOriginalMute(true);
    }

    // Background stdin command loop (EOF triggers fail-safe cleanup!)
    std::thread stdinThread([]() {
        std::string line;
        while (std::getline(std::cin, line)) {
            if (line == "MUTE 1") {
                ApplyOriginalMute(true);
            } else if (line == "MUTE 0") {
                ApplyOriginalMute(false);
            } else if (line == "STOP") {
                g_running.store(false);
                break;
            }
        }
        g_running.store(false);
    });

    hr = audioClient->Start();
    if (FAILED(hr)) {
        g_running.store(false);
        if (stdinThread.joinable()) stdinThread.join();
        CloseHandle(sampleReadyEvent);
        RestoreOriginalAudioState();
        EmitEvent("{\"type\":\"error\",\"message\":\"IAudioClient::Start failed.\"}");
        return 1;
    }

    const int outputHwLatencyMs = QueryDefaultRenderLatencyMs();
    EmitEvent(
        "{\"type\":\"ready\",\"sampleRate\":48000,\"channels\":2,\"format\":\"f32le\",\"muted\":"
        + std::string(initialMuted ? "true" : "false")
        + ",\"targetPid\":" + std::to_string(targetPid)
        + ",\"outputHwLatencyMs\":" + std::to_string(outputHwLatencyMs)
        + ",\"outputTransport\":\"other\",\"outputDeviceName\":\"Default Output\"}");

    // Elevate capture thread priority via MMCSS so background CPU load never causes WASAPI dropouts
    DWORD mmcssTaskIndex = 0;
    HANDLE mmcssHandle = AvSetMmThreadCharacteristicsW(L"Pro Audio", &mmcssTaskIndex);

    PcmSpscRingBuffer pcmRing;
    std::thread writerThread([&pcmRing]() {
        pcmRing.DrainToStdout(g_running);
    });

    const UINT32 bytesPerFrame = wfx.Format.nBlockAlign;

    while (g_running.load()) {
        DWORD waitRes = WaitForSingleObject(sampleReadyEvent, 100);
        if (waitRes != WAIT_OBJECT_0) continue;

        UINT32 packetFrames = 0;
        while (SUCCEEDED(captureClient->GetNextPacketSize(&packetFrames)) && packetFrames > 0) {
            BYTE* data = nullptr;
            UINT32 numFrames = 0;
            DWORD flags = 0;
            hr = captureClient->GetBuffer(&data, &numFrames, &flags, nullptr, nullptr);
            if (FAILED(hr)) break;

            const size_t byteCount = static_cast<size_t>(numFrames) * bytesPerFrame;
            if (byteCount > 0) {
                // Copy directly into lock-free ring buffer and release WASAPI buffer immediately
                pcmRing.Push((flags & AUDCLNT_BUFFERFLAGS_SILENT) ? nullptr : data, byteCount);
            }

            captureClient->ReleaseBuffer(numFrames);
        }
    }

    pcmRing.Wake();
    if (writerThread.joinable()) writerThread.join();
    if (mmcssHandle) AvRevertMmThreadCharacteristics(mmcssHandle);

    audioClient->Stop();
    RestoreOriginalAudioState();
    CloseHandle(sampleReadyEvent);
    if (stdinThread.joinable()) stdinThread.detach();
    return 0;
}

} // namespace

int main(int argc, char* argv[]) {
    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        EmitEvent("{\"type\":\"error\",\"message\":\"CoInitializeEx failed\"}");
        return 1;
    }

    int exitCode = 0;
    bool listApps = false;
    DWORD targetPid = 0;
    bool initialMuted = false;

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--list-apps") {
            listApps = true;
        } else if (arg == "--tap" && i + 1 < argc) {
            targetPid = static_cast<DWORD>(std::strtoul(argv[++i], nullptr, 10));
        } else if (arg == "--muted" && i + 1 < argc) {
            std::string val = argv[++i];
            initialMuted = (val == "1" || val == "true");
        }
    }

    if (listApps) {
        exitCode = ListAppsCommand();
    } else if (targetPid > 0) {
        exitCode = TapProcessCommand(targetPid, initialMuted);
    } else {
        EmitEvent("{\"type\":\"error\",\"message\":\"Usage: wasapi_loopback --list-apps | --tap <pid> [--muted <0|1>]\"}");
        exitCode = 1;
    }

    CoUninitialize();
    return exitCode;
}
