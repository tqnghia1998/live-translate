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
