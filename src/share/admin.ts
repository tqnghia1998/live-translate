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

// 128x128 dark slate + teal Live Translate app icon
export const ADMIN_FAVICON_PNG = Buffer.from(
  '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',
  'base64',
);

const LANGUAGE_CHECKBOXES_HTML = SUPPORTED_LANGUAGES.map(
  (lang) =>
    `              <label class="lang-chip"><input type="checkbox" name="languages" value="${lang.code}"> ${lang.label}</label>`,
).join('\n');

export const ADMIN_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Live Translate — Settings</title>
    <link rel="icon" type="image/png" sizes="128x128" href="./favicon.png">
    <link rel="apple-touch-icon" href="./favicon.png">
    <link rel="stylesheet" href="./admin.css">
    <script src="./admin.js" defer></script>
  </head>
  <body>
    <div class="page">
      <header class="header">
        <div class="title-wrap">
          <img class="brand-icon" src="./favicon.png" alt="Live Translate" width="42" height="42">
          <div>
            <h1>Live Translate</h1>
            <p class="subtitle">Manage Soniox API key and desktop server access.</p>
          </div>
        </div>
        <span id="status-pill" class="status-pill" data-state="loading">Checking…</span>
      </header>

      <section class="card" aria-labelledby="connect-heading">
        <div class="card-head">
          <h2 id="connect-heading">Desktop Quick Connect</h2>
          <p class="hint">Paste these into Live Translator → Settings → Engine &amp; Keys → Translation Server.</p>
        </div>

        <div class="field-row">
          <label for="server-url">Server Address</label>
          <div class="copy-group">
            <input id="server-url" type="text" readonly>
            <button id="copy-url" type="button" class="btn-secondary">Copy</button>
          </div>
        </div>

        <div class="field-row">
          <label for="access-token">Access Token</label>
          <div class="copy-group token-group">
            <input id="access-token" type="password" readonly>
            <button id="toggle-token" type="button" class="btn-secondary">Show</button>
            <button id="copy-token" type="button" class="btn-secondary">Copy</button>
            <button id="rotate-token" type="button" class="btn-danger">Rotate</button>
          </div>
          <small id="token-hint" class="hint">Auto-generated and persisted automatically. Rotating immediately disconnects clients using the old token.</small>
        </div>
      </section>

      <section class="card" aria-labelledby="engine-heading">
        <div class="card-head">
          <h2 id="engine-heading">Translation Engine</h2>
          <p id="storage-hint" class="hint">Changes save and apply immediately without restarting the server.</p>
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
              <label for="soniox-key">Soniox API Key</label>
              <input id="soniox-key" type="password" autocomplete="off" placeholder="Enter SONIOX_API_KEY">
              <small id="soniox-hint" class="hint"></small>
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
            <legend>Default Room Languages</legend>
            <div class="lang-grid">
${LANGUAGE_CHECKBOXES_HTML}
            </div>
          </fieldset>

          <div class="actions">
            <p id="form-feedback" class="feedback" role="status" aria-live="polite"></p>
            <button id="save-btn" type="submit" class="btn-primary">Save &amp; Apply</button>
          </div>
        </form>
      </section>
    </div>
  </body>
</html>`;

export const ADMIN_CSS = `:root {
  color-scheme: dark;
  --bg: #0b1020;
  --surface: #151e30;
  --surface-2: #0e1727;
  --border: #33415b;
  --text: #f0f3fb;
  --muted: #b0bdd2;
  --accent: #a6bfff;
  --ok: #82dfad;
  --warn: #f2d199;
  --danger: #ffb5ab;
}
* { box-sizing: border-box; }
html { min-height: 100%; background: var(--bg); }
body {
  min-height: 100vh;
  margin: 0;
  color: var(--text);
  background: var(--bg);
  font: 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
button, input, select { font: inherit; }
button { cursor: pointer; }
[hidden] { display: none !important; }
.page {
  width: min(100% - 32px, 760px);
  margin: 0 auto;
  padding: 24px 0 40px;
  display: grid;
  gap: 12px;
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
.brand-icon {
  width: 36px;
  height: 36px;
  border-radius: 8px;
  display: block;
  flex-shrink: 0;
}
h1 { margin: 0; font-size: 20px; }
h2 { margin: 0; font-size: 16px; }
.subtitle { margin: 2px 0 0; color: var(--muted); font-size: 13px; }
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 9px;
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
.status-pill[data-state='ready'] { color: var(--ok); border-color: rgba(130, 223, 173, 0.35); }
.status-pill[data-state='needs-key'] { color: var(--warn); border-color: rgba(242, 209, 153, 0.35); }
.status-pill[data-state='error'] { color: var(--danger); border-color: rgba(255, 181, 171, 0.35); }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px 14px;
  display: grid;
  gap: 10px;
}
.subcard {
  border-top: 1px solid var(--border);
  padding-top: 8px;
  display: grid;
  gap: 8px;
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
  background: rgba(166, 191, 255, 0.12);
  color: var(--muted);
}
.saved-badge {
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: 999px;
  color: var(--ok);
  background: rgba(130, 223, 173, 0.14);
}
.field-label { font-size: 13px; font-weight: 600; color: var(--text); }
.segmented {
  display: inline-grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  justify-self: start;
  max-width: 100%;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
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
  padding: 6px 10px;
  border-radius: 5px;
  text-align: center;
}
.speed-option input:checked + .seg-btn {
  background: #233a5c;
  color: var(--text);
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
.card-head { display: grid; gap: 2px; }
.hint { margin: 0; color: var(--muted); font-size: 12.5px; }
form { display: grid; gap: 10px; }
.field-row {
  display: grid;
  grid-template-columns: 10rem minmax(0, 1fr);
  align-items: center;
  gap: 3px 10px;
}
.field-row > .hint { grid-column: 2; }
label, legend { font-size: 13px; font-weight: 600; color: var(--text); }
input[type='text'], input[type='password'], input[type='url'] {
  width: 100%;
  min-width: 0;
  min-height: 32px;
  padding: 5px 9px;
  color: var(--text);
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 6px;
}
input:focus-visible, button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.copy-group {
  display: flex;
  align-items: center;
  gap: 5px;
}
.copy-group input {
  flex: 1;
  min-width: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
}
.btn-primary, .btn-secondary, .btn-danger {
  min-height: 32px;
  padding: 0 10px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
}
.btn-primary {
  background: #b9ccff;
  color: #0b1020;
  border: 0;
}
.btn-primary:hover:not(:disabled) { background: #d0ddff; }
.btn-secondary {
  background: #203655;
  color: var(--text);
  border: 1px solid #526a91;
}
.btn-secondary:hover:not(:disabled) { background: #294469; }
.btn-danger {
  background: rgba(229, 72, 77, 0.16);
  color: var(--danger);
  border: 1px solid rgba(255, 181, 171, 0.35);
}
.btn-danger:hover:not(:disabled) { background: rgba(229, 72, 77, 0.28); }
button:disabled { opacity: 0.55; cursor: not-allowed; }
.lang-fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.lang-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 4px;
}
.lang-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  font-weight: 500;
  cursor: pointer;
}
.lang-chip input { accent-color: var(--accent); margin: 0; }
.actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}
.feedback { margin: 0; font-size: 13px; color: var(--ok); }
.feedback[data-error='true'] { color: var(--danger); }
@media (max-width: 540px) {
  .page { padding-top: 14px; }
  .field-row { grid-template-columns: minmax(0, 1fr); }
  .field-row > .hint { grid-column: 1; }
  .token-group { flex-wrap: wrap; }
  .token-group input { flex-basis: 100%; }
}
`;

export const ADMIN_JS = `'use strict';

const statusPill = document.getElementById('status-pill');
const serverUrlInput = document.getElementById('server-url');
const accessTokenInput = document.getElementById('access-token');
const copyUrlBtn = document.getElementById('copy-url');
const toggleTokenBtn = document.getElementById('toggle-token');
const copyTokenBtn = document.getElementById('copy-token');
const rotateTokenBtn = document.getElementById('rotate-token');
const form = document.getElementById('config-form');
const storageHint = document.getElementById('storage-hint');
const tokenHint = document.getElementById('token-hint');
const sonioxSaved = document.getElementById('soniox-saved');
const sonioxInput = document.getElementById('soniox-key');
const sonioxHint = document.getElementById('soniox-hint');
const speedGroup = document.getElementById('tts-speed');
const speedCustom = document.getElementById('tts-speed-custom');
const speedOptions = [...speedGroup.querySelectorAll('input')];
const feedback = document.getElementById('form-feedback');
const saveBtn = document.getElementById('save-btn');

const baseUrl = location.href.replace(/\\/admin(?:\\/.*)?(?:[?#].*)?$/, '');
serverUrlInput.value = baseUrl;

let currentToken = '';
let preferredSpeed = ${SONIOX_CONFIG.DEFAULT_TTS_SPEED};
let rotateArmed = false;
let rotateTimer = null;

function setFeedback(text, isError = false) {
  feedback.textContent = text;
  feedback.dataset.error = isError ? 'true' : 'false';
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
  statusPill.textContent = cfg.configured ? 'Ready' : 'Needs Soniox API Key';

  const where = cfg.storage === 'redis' ? 'in Redis (encrypted)' : 'on disk';
  storageHint.textContent = cfg.storage === 'redis'
    ? 'Encrypted in Redis — persists across redeploys and syncs across replicas immediately.'
    : 'Stored on local disk (.data/live-translate) — use Redis or Devtools Backup & Restore to persist across redeploys.';
  tokenHint.textContent = 'Auto-generated and stored ' + where + '. Rotating immediately disconnects clients using the old token.';

  sonioxSaved.hidden = !cfg.hasSonioxKey;
  sonioxInput.value = '';
  sonioxInput.placeholder = cfg.hasSonioxKey
    ? '•••••••• (saved — enter new key to replace)'
    : 'Enter SONIOX_API_KEY';
  sonioxHint.textContent = cfg.hasSonioxKey
    ? 'Soniox API key is saved ' + where + '.'
    : 'Required for real-time STT translation and voice output.';

  preferredSpeed = Number(cfg.ttsSpeed) || ${SONIOX_CONFIG.DEFAULT_TTS_SPEED};
  renderSpeed();

  const selectedLangs = new Set(Array.isArray(cfg.languages) ? cfg.languages : ['vi', 'zh']);
  for (const box of form.querySelectorAll('input[name="languages"]')) {
    box.checked = selectedLangs.has(box.value);
  }
}

speedGroup.addEventListener('change', (event) => {
  if (event.target.checked) preferredSpeed = Number(event.target.value);
});

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    const prev = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = prev; }, 1400);
  } catch {
    setFeedback('Could not copy to clipboard.', true);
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
  if (!rotateArmed) {
    rotateArmed = true;
    rotateTokenBtn.textContent = 'Confirm Rotate';
    clearTimeout(rotateTimer);
    rotateTimer = setTimeout(() => {
      rotateArmed = false;
      rotateTokenBtn.textContent = 'Rotate';
    }, 4000);
    return;
  }
  rotateArmed = false;
  clearTimeout(rotateTimer);
  rotateTokenBtn.textContent = 'Rotating…';
  rotateTokenBtn.disabled = true;
  try {
    const res = await fetch('./api/rotate-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not rotate token.');
    applyConfig(data);
    setFeedback('Access token rotated and applied.');
  } catch (err) {
    setFeedback(err.message || 'Could not rotate token.', true);
  } finally {
    rotateTokenBtn.textContent = 'Rotate';
    rotateTokenBtn.disabled = false;
  }
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  saveBtn.disabled = true;
  setFeedback('');
  try {
    const languages = [...form.querySelectorAll('input[name="languages"]:checked')].map((b) => b.value);
    const payload = {
      ttsSpeed: preferredSpeed,
      languages,
    };
    if (sonioxInput.value.trim()) payload.sonioxApiKey = sonioxInput.value.trim();

    const res = await fetch('./api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not save settings.');
    applyConfig(data);
    setFeedback(data.configured ? 'Settings saved and applied live.' : 'Settings saved (enter Soniox API key to activate).');
  } catch (err) {
    setFeedback(err.message || 'Could not save settings.', true);
  } finally {
    saveBtn.disabled = false;
  }
});

async function load() {
  try {
    const res = await fetch('./api/config', { cache: 'no-store' });
    if (res.status === 401) {
      location.reload();
      return;
    }
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Unable to load configuration.');
    applyConfig(data);
  } catch (err) {
    statusPill.dataset.state = 'error';
    statusPill.textContent = 'Error';
    setFeedback(err.message || 'Unable to load configuration.', true);
  }
}

void load();`;
