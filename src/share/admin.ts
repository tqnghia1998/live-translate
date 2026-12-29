import { randomBytes } from 'node:crypto';
import {
  clampTtsSpeed,
  isSupportedLanguage,
  isValidSonioxApiKey,
  resolveSonioxEndpointEnv,
  SONIOX_CONFIG,
  SUPPORTED_LANGUAGES,
  type SupportedLanguage,
} from '../config/constants';
import { createShareServer } from './server';
import { sonioxTranslation } from './translation';

const TOKEN_RE = /^[A-Za-z0-9_-]{22,128}$/;

export interface HostedServerConfig {
  sonioxApiKey: string;
  ttsSpeed: number;
  languages: SupportedLanguage[];
  accessToken: string;
  ownerToken: string;
  publisherToken: string;
  listenerToken: string;
}

export interface HostedServerPublicConfig {
  configured: boolean;
  hasSonioxKey: boolean;
  ttsSpeed: number;
  languages: SupportedLanguage[];
  accessToken: string;
  storage: string;
}

export interface HostedShareServerOptions {
  publicOrigin: string;
  publicDir?: string;
  env?: NodeJS.ProcessEnv;
}

function randomToken(): string {
  return randomBytes(24).toString('base64url');
}

function validTokenOrRandom(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return TOKEN_RE.test(trimmed) ? trimmed : randomToken();
}

function normalizeLanguages(raw: unknown): SupportedLanguage[] {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',').map((s) => s.trim())
      : ['vi', 'zh'];
  const valid = [...new Set(arr.filter((code): code is SupportedLanguage => isSupportedLanguage(code)))];
  return valid.length ? valid : ['vi', 'zh'];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function normalizeHostedConfig(
  stored: unknown,
  env: NodeJS.ProcessEnv = process.env,
): HostedServerConfig {
  const rec = asRecord(stored);
  const envDefaults = resolveSonioxEndpointEnv(env);
  const storedKey = typeof rec.sonioxApiKey === 'string' ? rec.sonioxApiKey.trim() : '';

  const cfg: HostedServerConfig = {
    sonioxApiKey: isValidSonioxApiKey(storedKey)
      ? storedKey
      : isValidSonioxApiKey(envDefaults.apiKey)
        ? envDefaults.apiKey
        : '',
    ttsSpeed:
      typeof rec.ttsSpeed === 'number' && Number.isFinite(rec.ttsSpeed)
        ? clampTtsSpeed(rec.ttsSpeed)
        : envDefaults.ttsSpeed,
    languages: normalizeLanguages(rec.languages ?? env.SHARE_LANGUAGES),
    accessToken: validTokenOrRandom(rec.accessToken ?? env.TRANSLATION_ACCESS_TOKEN),
    ownerToken: validTokenOrRandom(rec.ownerToken ?? env.SHARE_OWNER_TOKEN),
    publisherToken: validTokenOrRandom(rec.publisherToken ?? env.SHARE_PUBLISHER_TOKEN),
    listenerToken: validTokenOrRandom(rec.listenerToken ?? env.SHARE_LISTENER_TOKEN),
  };

  const seen = new Set<string>();
  const tokenFields = ['accessToken', 'ownerToken', 'publisherToken', 'listenerToken'] as const;
  for (const field of tokenFields) {
    while (seen.has(cfg[field])) cfg[field] = randomToken();
    seen.add(cfg[field]);
  }
  return cfg;
}

export function isHostedConfigReady(cfg: Pick<HostedServerConfig, 'sonioxApiKey'>): boolean {
  return isValidSonioxApiKey(cfg.sonioxApiKey);
}

export function applyHostedConfigPatch(
  current: HostedServerConfig,
  patch: unknown,
): HostedServerConfig {
  const body = asRecord(patch);
  const next: HostedServerConfig = {
    ...current,
    languages: [...current.languages],
  };

  if (typeof body.sonioxApiKey === 'string') {
    const trimmed = body.sonioxApiKey.trim();
    if (trimmed) {
      if (!isValidSonioxApiKey(trimmed)) {
        throw new Error('Enter a valid Soniox API key.');
      }
      next.sonioxApiKey = trimmed;
    }
  }

  if (typeof body.ttsSpeed === 'number' && Number.isFinite(body.ttsSpeed)) {
    next.ttsSpeed = clampTtsSpeed(body.ttsSpeed);
  }

  if (Array.isArray(body.languages)) {
    const valid = [
      ...new Set(body.languages.filter((code): code is SupportedLanguage => isSupportedLanguage(code))),
    ];
    if (!valid.length) {
      throw new Error('Select at least one supported language.');
    }
    next.languages = valid;
  }

  return next;
}

export function rotateHostedAccessToken(current: HostedServerConfig): HostedServerConfig {
  let nextToken = randomToken();
  const forbidden = new Set([
    current.ownerToken,
    current.publisherToken,
    current.listenerToken,
    current.accessToken,
  ]);
  while (forbidden.has(nextToken)) {
    nextToken = randomToken();
  }
  return {
    ...current,
    accessToken: nextToken,
  };
}

export function toPublicHostedConfig(
  cfg: HostedServerConfig,
  storage = 'file',
): HostedServerPublicConfig {
  const hasSonioxKey = isHostedConfigReady(cfg);
  return {
    configured: hasSonioxKey,
    hasSonioxKey,
    ttsSpeed: cfg.ttsSpeed,
    languages: [...cfg.languages],
    accessToken: cfg.accessToken,
    storage,
  };
}

export function createHostedShareServer(
  cfg: HostedServerConfig,
  options: HostedShareServerOptions,
): ReturnType<typeof createShareServer> | null {
  if (!isHostedConfigReady(cfg)) return null;
  const endpointConfig = {
    ...resolveSonioxEndpointEnv({
      ...(options.env ?? process.env),
      SONIOX_API_KEY: cfg.sonioxApiKey,
      SONIOX_TTS_SPEED: String(cfg.ttsSpeed),
    }),
    apiKey: cfg.sonioxApiKey,
    ttsSpeed: cfg.ttsSpeed,
  };
  return createShareServer({
    languages: cfg.languages,
    ownerToken: cfg.ownerToken,
    publisherToken: cfg.publisherToken,
    listenerToken: cfg.listenerToken,
    accessToken: cfg.accessToken,
    publicOrigin: options.publicOrigin,
    publicDir: options.publicDir,
    startTranslation: sonioxTranslation(endpointConfig),
  });
}

export { ADMIN_FAVICON_PNG } from './adminFavicon';

const LANGUAGE_CHECKBOXES_HTML = SUPPORTED_LANGUAGES.map(
  (lang) =>
    `              <label class="lang-chip"><input type="checkbox" name="languages" value="${lang.code}"> ${lang.label}</label>`,
).join('\n');

export const ADMIN_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Live Translate — Server</title>
    <link rel="icon" type="image/png" sizes="128x128" href="./favicon.png">
    <link rel="apple-touch-icon" href="./favicon.png">
    <link rel="stylesheet" href="./admin.css">
    <script src="./admin.js" defer></script>
  </head>
  <body>
    <div class="page">
      <header class="header">
        <div class="title-wrap">
          <img class="brand-icon" src="./favicon.png" alt="Live Translate" width="36" height="36">
          <h1>Live Translate</h1>
        </div>
        <div class="header-status">
          <span id="status-pill" class="status-pill" data-state="loading">Checking…</span>
          <button id="retry-load" type="button" class="btn-secondary btn-sm" hidden>Retry</button>
        </div>
      </header>

      <section class="card" aria-labelledby="connect-heading">
        <div class="card-head">
          <h2 id="connect-heading">Desktop Connect</h2>
          <p class="hint">Paste into Settings → Engine &amp; Keys.</p>
        </div>

        <div class="field-row">
          <label for="server-url">Server URL</label>
          <div class="copy-group">
            <input id="server-url" type="text" readonly>
            <button id="copy-url" type="button" class="btn-secondary" data-label="Copy" title="Copy URL">Copy</button>
          </div>
        </div>

        <div class="field-row">
          <label for="access-token">Access Token</label>
          <div class="copy-group token-group">
            <input id="access-token" type="password" readonly>
            <button id="toggle-token" type="button" class="btn-secondary" title="Show or hide token" disabled>Show</button>
            <button id="copy-token" type="button" class="btn-secondary" data-label="Copy" title="Copy token" disabled>Copy</button>
            <button id="rotate-token" type="button" class="btn-danger" title="Disconnects active clients" disabled>Rotate</button>
          </div>
        </div>
      </section>

      <section class="card" aria-labelledby="engine-heading">
        <div class="card-head card-head-row">
          <h2 id="engine-heading">Engine</h2>
          <span id="storage-badge" class="chip" hidden></span>
        </div>

        <form id="config-form">
          <div class="subcard">
            <div class="subcard-head">
              <div class="subcard-title">
                <span>Soniox</span>
                <span class="chip">${SONIOX_CONFIG.STT_MODEL} · ${SONIOX_CONFIG.TTS_MODEL}</span>
              </div>
              <span id="soniox-saved" class="saved-badge" hidden>Saved</span>
            </div>

            <div class="field-row">
              <label for="soniox-key">API Key</label>
              <input id="soniox-key" type="password" autocomplete="off" placeholder="Soniox API key">
            </div>

            <div class="field-row">
              <span id="tts-speed-label" class="field-label">Default Voice Speed</span>
              <div id="tts-speed" class="segmented speed-segments" role="radiogroup" aria-labelledby="tts-speed-label">
                <label class="speed-option" id="tts-speed-custom" hidden>
                  <input type="radio" name="tts-speed" disabled><span class="seg-btn"></span>
                </label>
                <label class="speed-option">
                  <input type="radio" name="tts-speed" value="1"><span class="seg-btn">1.0×</span>
                </label>
                <label class="speed-option">
                  <input type="radio" name="tts-speed" value="1.15" checked><span class="seg-btn">1.15×</span>
                </label>
                <label class="speed-option" id="tts-speed-fast">
                  <input type="radio" name="tts-speed" value="1.3"><span class="seg-btn">1.3×</span>
                </label>
              </div>
            </div>
          </div>

          <fieldset class="lang-fieldset">
            <legend>Room Languages</legend>
            <div class="lang-grid">
${LANGUAGE_CHECKBOXES_HTML}
            </div>
          </fieldset>

          <div class="actions">
            <p id="form-feedback" class="feedback" role="status" aria-live="polite"></p>
            <button id="save-btn" type="submit" class="btn-primary" title="Applies immediately" disabled>Save</button>
          </div>
        </form>
      </section>
    </div>
  </body>
</html>`;

export const ADMIN_CSS = `:root {
  color-scheme: dark;
  --bg: #111318;
  --surface: #181b22;
  --surface-2: #12151b;
  --border: rgba(226, 232, 240, 0.12);
  --border-strong: rgba(226, 232, 240, 0.22);
  --text: #eef1f6;
  --muted: #98a2b3;
  --accent: #14b8a6;
  --accent-hover: #2dd4bf;
  --accent-soft: rgba(20, 184, 166, 0.16);
  --ok: #5eead4;
  --warn: #fbbf24;
  --danger: #f87171;
  --radius: 10px;
}
* { box-sizing: border-box; }
html { min-height: 100%; background: var(--bg); }
body {
  min-height: 100vh;
  margin: 0;
  color: var(--text);
  background: radial-gradient(ellipse 75% 45% at 50% 0%, rgba(20, 184, 166, 0.08), transparent 70%), var(--bg);
  font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
button, input, select { font: inherit; }
button { cursor: pointer; }
[hidden] { display: none !important; }
.page {
  width: min(100% - 32px, 680px);
  margin: 0 auto;
  padding: 28px 0 44px;
  display: grid;
  gap: 14px;
}
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  flex-wrap: wrap;
}
.title-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
}
.header-status {
  display: flex;
  align-items: center;
  gap: 8px;
}
.brand-icon {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: block;
  flex-shrink: 0;
}
h1 { margin: 0; font-size: 19px; font-weight: 600; letter-spacing: -0.01em; }
h2 { margin: 0; font-size: 15px; font-weight: 600; }
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: var(--surface);
  border: 1px solid var(--border);
  color: var(--muted);
}
.status-pill::before {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}
.status-pill[data-state='ready'] { color: var(--ok); border-color: rgba(94, 234, 212, 0.32); }
.status-pill[data-state='needs-key'] { color: var(--warn); border-color: rgba(251, 191, 36, 0.32); }
.status-pill[data-state='error'] { color: var(--danger); border-color: rgba(248, 113, 113, 0.36); }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 16px;
  display: grid;
  gap: 12px;
}
.card-head { display: grid; gap: 2px; }
.card-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.subcard {
  border-top: 1px solid var(--border);
  padding-top: 12px;
  display: grid;
  gap: 10px;
}
.subcard-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.subcard-title {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  font-size: 14px;
  font-weight: 600;
}
.chip {
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(226, 232, 240, 0.08);
  color: var(--muted);
  cursor: default;
}
.saved-badge {
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: 999px;
  color: var(--ok);
  background: var(--accent-soft);
}
.field-label { font-size: 13px; font-weight: 500; color: var(--muted); }
.segmented {
  display: inline-grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  justify-self: start;
  max-width: 100%;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--surface-2);
  border: 1px solid var(--border);
}
.seg-btn {
  display: block;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 600;
  padding: 5px 10px;
  border-radius: 6px;
  text-align: center;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.speed-option input:checked + .seg-btn {
  background: var(--accent-soft);
  color: var(--ok);
}
.speed-segments { display: inline-flex; flex-wrap: wrap; }
.speed-option { position: relative; cursor: pointer; }
.speed-option input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
}
.speed-option .seg-btn { font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.speed-option input:focus-visible + .seg-btn {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
@media (forced-colors: active) {
  .speed-option input:checked + .seg-btn { outline: 1px solid Highlight; outline-offset: -1px; }
  .speed-option input:focus-visible + .seg-btn { outline: 2px dashed Highlight; }
}
.hint { margin: 0; color: var(--muted); font-size: 12.5px; }
form { display: grid; gap: 12px; }
.field-row {
  display: grid;
  grid-template-columns: 9.5rem minmax(0, 1fr);
  align-items: center;
  gap: 4px 12px;
}
label, legend { font-size: 13px; font-weight: 500; color: var(--muted); }
input[type='text'], input[type='password'], input[type='url'] {
  width: 100%;
  min-width: 0;
  min-height: 34px;
  padding: 6px 10px;
  color: var(--text);
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 7px;
  transition: border-color 0.12s ease;
}
input:hover:not(:disabled) { border-color: var(--border-strong); }
input:focus-visible, button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.copy-group {
  display: flex;
  align-items: center;
  gap: 6px;
}
.copy-group input {
  flex: 1;
  min-width: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
}
.btn-primary, .btn-secondary, .btn-danger {
  min-height: 34px;
  padding: 0 12px;
  border-radius: 7px;
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  transition: background-color 0.12s ease, border-color 0.12s ease, opacity 0.12s ease;
}
.btn-sm { min-height: 28px; padding: 0 10px; font-size: 12px; }
.btn-primary {
  background: var(--accent);
  color: #061816;
  border: 0;
}
.btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
.btn-secondary {
  background: rgba(226, 232, 240, 0.08);
  color: var(--text);
  border: 1px solid var(--border);
}
.btn-secondary:hover:not(:disabled) { background: rgba(226, 232, 240, 0.14); border-color: var(--border-strong); }
.btn-danger {
  background: rgba(248, 113, 113, 0.14);
  color: var(--danger);
  border: 1px solid rgba(248, 113, 113, 0.3);
}
.btn-danger:hover:not(:disabled) { background: rgba(248, 113, 113, 0.24); }
button:disabled { opacity: 0.48; cursor: not-allowed; }
.lang-fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.lang-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.lang-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 10px;
  border-radius: 7px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  color: var(--text);
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.12s ease, background-color 0.12s ease;
}
.lang-chip:hover { border-color: var(--border-strong); }
.lang-chip input { accent-color: var(--accent); margin: 0; }
.actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.feedback { margin: 0; font-size: 13px; color: var(--ok); min-height: 1.4em; }
.feedback[data-error='true'] { color: var(--danger); }
@media (max-width: 540px) {
  .page { padding-top: 16px; }
  .field-row { grid-template-columns: minmax(0, 1fr); }
  .token-group { flex-wrap: wrap; }
  .token-group input { flex-basis: 100%; }
}
@media (prefers-reduced-motion: reduce) {
  .seg-btn, input, .btn-primary, .btn-secondary, .btn-danger, .lang-chip {
    transition: none;
  }
}
`;

export const ADMIN_JS = `'use strict';

const statusPill = document.getElementById('status-pill');
const retryLoadBtn = document.getElementById('retry-load');
const serverUrlInput = document.getElementById('server-url');
const accessTokenInput = document.getElementById('access-token');
const copyUrlBtn = document.getElementById('copy-url');
const toggleTokenBtn = document.getElementById('toggle-token');
const copyTokenBtn = document.getElementById('copy-token');
const rotateTokenBtn = document.getElementById('rotate-token');
const form = document.getElementById('config-form');
const storageBadge = document.getElementById('storage-badge');
const sonioxSaved = document.getElementById('soniox-saved');
const sonioxInput = document.getElementById('soniox-key');
const speedGroup = document.getElementById('tts-speed');
const speedCustom = document.getElementById('tts-speed-custom');
const speedOptions = [...speedGroup.querySelectorAll('input')];
const feedback = document.getElementById('form-feedback');
const saveBtn = document.getElementById('save-btn');

const baseUrl = location.href.replace(/\\/admin(?:\\/.*)?(?:[?#].*)?$/, '');
serverUrlInput.value = baseUrl;

let currentToken = '';
let preferredSpeed = ${SONIOX_CONFIG.DEFAULT_TTS_SPEED};
let configLoaded = false;
let busy = false;
let rotateArmed = false;
let rotateTimer = null;
let feedbackTimer = null;
const copyTimers = new WeakMap();
const schedule = typeof setTimeout === 'function' ? setTimeout : () => null;
const cancelSchedule = typeof clearTimeout === 'function' ? clearTimeout : () => {};

function setFeedback(text, isError = false) {
  cancelSchedule(feedbackTimer);
  feedbackTimer = null;
  feedback.textContent = text;
  feedback.dataset.error = isError ? 'true' : 'false';
  if (text && !isError) {
    feedbackTimer = schedule(() => {
      if (feedback.textContent === text) feedback.textContent = '';
    }, 3500);
  }
}

function setControlsReady(ready) {
  configLoaded = ready;
  toggleTokenBtn.disabled = !ready || !currentToken;
  copyTokenBtn.disabled = !ready || !currentToken;
  rotateTokenBtn.disabled = !ready || busy;
  saveBtn.disabled = !ready || busy;
}

async function fetchJson(url, options) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timeout = controller ? schedule(() => controller.abort(), 12000) : null;
  try {
    const res = await fetch(
      url,
      controller ? { ...options, signal: controller.signal } : options,
    );
    if (res.status === 401) {
      location.reload();
      return null;
    }
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) {
      throw new Error(data.error || ('Request failed (' + res.status + ')'));
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('Request timed out.');
    }
    throw err;
  } finally {
    if (timeout !== null) cancelSchedule(timeout);
  }
}

function renderSpeed() {
  const effectiveSpeed = String(Math.max(0.7, Math.min(1.3, preferredSpeed)));
  const customRadio = speedCustom.querySelector('input');
  const hasCustom = !speedOptions.some((radio) => radio !== customRadio && radio.value === effectiveSpeed);
  speedCustom.hidden = !hasCustom;
  customRadio.disabled = !hasCustom;
  customRadio.value = effectiveSpeed;
  speedCustom.querySelector('span').textContent = effectiveSpeed + '×';
  for (const radio of speedOptions) {
    radio.checked = !radio.disabled && radio.value === effectiveSpeed;
  }
}

function applyConfig(cfg) {
  currentToken = cfg.accessToken || '';
  accessTokenInput.value = currentToken;

  statusPill.dataset.state = cfg.configured ? 'ready' : 'needs-key';
  statusPill.textContent = cfg.configured ? 'Ready' : 'Needs API key';
  retryLoadBtn.hidden = true;

  const isRedis = cfg.storage === 'redis';
  storageBadge.hidden = false;
  storageBadge.textContent = isRedis ? 'Redis' : 'Local disk';
  storageBadge.title = isRedis
    ? 'Encrypted in Redis'
    : 'Local disk — back up before redeploy';

  sonioxSaved.hidden = !cfg.hasSonioxKey;
  sonioxInput.value = '';
  sonioxInput.placeholder = cfg.hasSonioxKey
    ? 'Saved (enter to replace)'
    : 'Soniox API key';

  preferredSpeed = Number(cfg.ttsSpeed) || ${SONIOX_CONFIG.DEFAULT_TTS_SPEED};
  renderSpeed();

  const selectedLangs = new Set(Array.isArray(cfg.languages) ? cfg.languages : ['vi', 'zh']);
  for (const box of form.querySelectorAll('input[name="languages"]')) {
    box.checked = selectedLangs.has(box.value);
  }

  setControlsReady(true);
}

speedGroup.addEventListener('change', (event) => {
  if (event.target.checked) preferredSpeed = Number(event.target.value);
});

async function copyText(text, btn) {
  if (!text) return;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else if (typeof document.execCommand === 'function') {
      const tmp = document.createElement('textarea');
      tmp.value = text;
      tmp.setAttribute('readonly', '');
      tmp.style.position = 'fixed';
      tmp.style.opacity = '0';
      document.body.appendChild(tmp);
      tmp.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(tmp);
      if (!copied) throw new Error('Copy failed');
    } else {
      throw new Error('Clipboard unavailable');
    }
    const baseLabel = (btn.dataset && btn.dataset.label) || 'Copy';
    btn.textContent = 'Copied';
    cancelSchedule(copyTimers.get(btn));
    copyTimers.set(btn, schedule(() => {
      btn.textContent = baseLabel;
    }, 1400));
  } catch {
    setFeedback('Could not copy.', true);
  }
}

copyUrlBtn.addEventListener('click', () => void copyText(serverUrlInput.value, copyUrlBtn));
copyTokenBtn.addEventListener('click', () => void copyText(currentToken, copyTokenBtn));
toggleTokenBtn.addEventListener('click', () => {
  const showing = accessTokenInput.type === 'text';
  accessTokenInput.type = showing ? 'password' : 'text';
  toggleTokenBtn.textContent = showing ? 'Show' : 'Hide';
});

rotateTokenBtn.addEventListener('click', async () => {
  if (!configLoaded || busy) return;
  if (!rotateArmed) {
    rotateArmed = true;
    rotateTokenBtn.textContent = 'Confirm?';
    cancelSchedule(rotateTimer);
    rotateTimer = schedule(() => {
      rotateArmed = false;
      rotateTokenBtn.textContent = 'Rotate';
    }, 4000);
    return;
  }
  rotateArmed = false;
  cancelSchedule(rotateTimer);
  busy = true;
  rotateTokenBtn.textContent = 'Rotating…';
  setControlsReady(true);
  setFeedback('');
  try {
    const data = await fetchJson('./api/rotate-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!data) return;
    applyConfig(data);
    setFeedback('Token rotated.');
  } catch (err) {
    setFeedback((err && err.message) || 'Could not rotate token.', true);
  } finally {
    busy = false;
    rotateTokenBtn.textContent = 'Rotate';
    setControlsReady(configLoaded);
  }
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!configLoaded || busy) return;
  const languages = [...form.querySelectorAll('input[name="languages"]:checked')].map((b) => b.value);
  if (!languages.length) {
    setFeedback('Select at least one language.', true);
    return;
  }
  busy = true;
  saveBtn.textContent = 'Saving…';
  setControlsReady(true);
  setFeedback('');
  try {
    const payload = {
      ttsSpeed: preferredSpeed,
      languages,
    };
    if (sonioxInput.value.trim()) payload.sonioxApiKey = sonioxInput.value.trim();

    const data = await fetchJson('./api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!data) return;
    applyConfig(data);
    setFeedback(data.configured ? 'Saved.' : 'Saved — add API key to start.');
  } catch (err) {
    setFeedback((err && err.message) || 'Could not save.', true);
  } finally {
    busy = false;
    saveBtn.textContent = 'Save';
    setControlsReady(configLoaded);
  }
});

async function load() {
  statusPill.dataset.state = 'loading';
  statusPill.textContent = 'Checking…';
  retryLoadBtn.hidden = true;
  setControlsReady(false);
  try {
    const data = await fetchJson('./api/config', { cache: 'no-store' });
    if (!data) return;
    applyConfig(data);
    setFeedback('');
  } catch (err) {
    statusPill.dataset.state = 'error';
    statusPill.textContent = 'Offline';
    retryLoadBtn.hidden = false;
    setFeedback((err && err.message) || 'Unable to load settings.', true);
  }
}

retryLoadBtn.addEventListener('click', () => void load());

void load();`;
