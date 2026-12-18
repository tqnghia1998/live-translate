import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { SONIOX_CONFIG } from '../config/constants';
import { SmartPhraseBuffer } from './phraseBuffer';
import { AppleVoiceInfo, SonioxLanguageCode } from './types';

export interface AppleTtsClientOptions {
  initialLanguage: SonioxLanguageCode;
  /** User speed multiplier (0.7..1.3, mapped smoothly onto AVSpeechUtterance rate ~0.46..0.60) */
  speed?: number;
  /** Override helper binary path (useful for testing) */
  binaryPath?: string;
  /** Override phrase debounce ms (default 280ms) */
  debounceMs?: number;
}

const ISO_TO_BCP47: Record<string, string> = {
  en: 'en-US',
  zh: 'zh-CN',
  ja: 'ja-JP',
  ko: 'ko-KR',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
};

export function toBcp47Language(lang: string): string {
  const trimmed = lang.trim();
  if (trimmed.includes('-')) return trimmed;
  return ISO_TO_BCP47[trimmed.toLowerCase()] ?? trimmed;
}

/**
 * Map a user speed multiplier (0.7..1.3, default 1.1) onto AVSpeechUtterance's rate scale
 * (where AVSpeechUtteranceDefaultSpeechRate = 0.50; 1.1x -> 0.52 is crisp and energetic).
 */
export function mapSpeedToAppleRate(speed: number = SONIOX_CONFIG.DEFAULT_TTS_SPEED): number {
  const clamped = Math.max(0.7, Math.min(1.3, Number.isFinite(speed) ? speed : 1.1));
  // 1.0 -> 0.50 (Apple default), 1.1 -> 0.52 (crisp natural), 1.22 -> 0.544, 1.3 -> 0.56
  const rate = 0.5 + (clamped - 1.0) * 0.2;
  return Number(Math.max(0.35, Math.min(0.65, rate)).toFixed(3));
}

export function resolveAppleTtsBinaryPath(): string | null {
  if (process.platform !== 'darwin') return null;
  const binPath = path.resolve(__dirname, '..', '..', 'native', 'bin', 'apple_tts');
  return fs.existsSync(binPath) ? binPath : null;
}

/**
 * Inspect the highest-quality installed Apple system voice for a target language
 * (priority: .premium > .enhanced > .default) without starting a full speaking session.
 */
export function inspectAppleVoiceSync(language: string = 'en-US'): AppleVoiceInfo | null {
  const binPath = resolveAppleTtsBinaryPath();
  if (!binPath) return null;
  try {
    const out = execFileSync(binPath, ['--inspect-voice', toBcp47Language(language)], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return null;
    const parsed = JSON.parse(out) as Partial<AppleVoiceInfo>;
    return {
      language: parsed.language || toBcp47Language(language),
      voiceName: parsed.voiceName || 'System Default',
      voiceIdentifier: parsed.voiceIdentifier || '',
      quality:
        parsed.quality === 'premium' || parsed.quality === 'enhanced' ? parsed.quality : 'default',
      isCompactOnly: Boolean(parsed.isCompactOnly),
    };
  } catch {
    return null;
  }
}

/**
 * On-device Apple AVSpeechSynthesizer TTS client backed by `native/bin/apple_tts`
 * and `SmartPhraseBuffer` for smooth, low-latency continuous translated speech.
 */
export class AppleTtsClient extends EventEmitter {
  private readonly initialLanguage: SonioxLanguageCode;
  private readonly rate: number;
  private readonly binaryPath: string | null;
  private readonly phraseBuffer: SmartPhraseBuffer;

  private child: ChildProcess | null = null;
  private ready = false;
  private closedManually = false;
  private stderrBuffer = '';
  private voiceInfo: AppleVoiceInfo | null = null;

  constructor(options: AppleTtsClientOptions) {
    super();
    this.initialLanguage = options.initialLanguage;
    this.rate = mapSpeedToAppleRate(options.speed);
    this.binaryPath = options.binaryPath ?? resolveAppleTtsBinaryPath();
    this.phraseBuffer = new SmartPhraseBuffer({
      maxWords: 5,
      maxCjkChars: 28,
      debounceMs: options.debounceMs ?? 280,
      onFlush: (phrase, lang) => {
        this.speakPhrase(phrase, lang);
      },
    });
  }

  isReady(): boolean {
    return this.ready && this.child !== null;
  }

  getVoiceInfo(): AppleVoiceInfo | null {
    return this.voiceInfo;
  }

  async connect(timeoutMs = 5000): Promise<{ handshakeMs: number; voiceInfo: AppleVoiceInfo | null }> {
    if (!this.binaryPath || !fs.existsSync(this.binaryPath)) {
      throw new Error(
        'Apple on-device TTS helper (native/bin/apple_tts) is unavailable on this platform. Run "npm run build" on macOS.'
      );
    }

    this.closedManually = false;
    this.ready = false;
    this.stderrBuffer = '';
    const startMs = performance.now();
    const initialBcp47 = toBcp47Language(this.initialLanguage);

    return new Promise((resolve, reject) => {
      let settled = false;
      const proc = spawn(this.binaryPath!, ['--lang', initialBcp47], {
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      this.child = proc;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.close();
          reject(new Error('Timed out initializing Apple AVSpeechSynthesizer helper.'));
        }
      }, timeoutMs);

      proc.stderr?.on('data', (chunk: Buffer) => {
        this.stderrBuffer += chunk.toString('utf8');
        let idx: number;
        while ((idx = this.stderrBuffer.indexOf('\n')) !== -1) {
          const line = this.stderrBuffer.slice(0, idx).trim();
          this.stderrBuffer = this.stderrBuffer.slice(idx + 1);
          if (!line) continue;
          try {
            const evt = JSON.parse(line) as Record<string, unknown>;
            if (evt.type === 'ready' || evt.type === 'voice_info') {
              const info: AppleVoiceInfo = {
                language: String(evt.language || initialBcp47),
                voiceName: String(evt.voiceName || 'System Default'),
                voiceIdentifier: String(evt.voiceIdentifier || ''),
                quality:
                  evt.quality === 'premium' || evt.quality === 'enhanced'
                    ? evt.quality
                    : 'default',
                isCompactOnly: Boolean(evt.isCompactOnly),
              };
              this.voiceInfo = info;
              this.emit('voiceInfo', info);

              if (evt.type === 'ready' && !settled) {
                settled = true;
                clearTimeout(timer);
                this.ready = true;
                resolve({
                  handshakeMs: Math.round(performance.now() - startMs),
                  voiceInfo: info,
                });
              }
            } else if (evt.type === 'speech_start') {
              this.emit('speechStart', {
                ts: Number(evt.ts) || Date.now(),
                chars: Number(evt.chars) || 0,
              });
            } else if (evt.type === 'speech_finish') {
              this.emit('speechFinish');
            }
          } catch {
            // Non-JSON diagnostic line
          }
        }
      });

      proc.on('error', (err) => {
        clearTimeout(timer);
        this.ready = false;
        this.child = null;
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.emit('error', err);
        }
      });

      proc.on('close', (code) => {
        clearTimeout(timer);
        this.ready = false;
        this.child = null;
        if (!settled) {
          settled = true;
          reject(new Error(`Apple TTS helper exited prematurely (code=${code ?? 'unknown'})`));
        }
        this.emit('close', { code, manual: this.closedManually });
      });
    });
  }

  /**
   * Push finalized translated tokens into the SmartPhraseBuffer.
   * Flushes natural phrases automatically on punctuation, word/char threshold, or 280ms debounce.
   */
  sendTextChunk(text: string, language: SonioxLanguageCode = this.initialLanguage): boolean {
    if (!this.isReady() || !text) return false;
    this.phraseBuffer.push(text, language);
    return true;
  }

  /** Immediately silence AVSpeechSynthesizer (`stopSpeaking(at: .immediate)`) and clear pending buffer. */
  stopSpeaking(): void {
    this.phraseBuffer.clear();
    if (this.child?.stdin && !this.child.stdin.destroyed) {
      try {
        this.child.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n');
      } catch {
        // Ignore
      }
    }
  }

  close(): void {
    this.closedManually = true;
    this.ready = false;
    this.phraseBuffer.destroy();
    const proc = this.child;
    this.child = null;
    if (!proc) return;
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n');
        proc.stdin.end();
      }
    } catch {
      // Ignore
    }
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }, 300);
  }

  private speakPhrase(phrase: string, language: string): void {
    if (!this.isReady() || !this.child?.stdin || this.child.stdin.destroyed) return;
    const bcp47 = toBcp47Language(language);
    try {
      this.child.stdin.write(
        JSON.stringify({
          cmd: 'speak',
          text: phrase,
          language: bcp47,
          rate: this.rate,
        }) + '\n'
      );
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }
}
