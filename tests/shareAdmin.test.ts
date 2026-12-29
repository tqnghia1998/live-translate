import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { crc32, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_CSS,
  ADMIN_FAVICON_PNG,
  ADMIN_HTML,
  ADMIN_JS,
  applyHostedConfigPatch,
  createHostedShareServer,
  isHostedConfigReady,
  normalizeHostedConfig,
  rotateHostedAccessToken,
  toPublicHostedConfig,
} from '../src/share/admin';

async function loadAdminUi(
  config: Record<string, unknown>,
  options: {
    fetchImpl?: (url: string, init?: { method?: string; body?: string }) => Promise<unknown>;
    expectLoadOk?: boolean;
  } = {},
) {
  const ids = new Map<string, any>();
  function element(properties: Record<string, unknown> = {}) {
    const listeners = new Map<string, (event?: unknown) => unknown>();
    return {
      value: '',
      textContent: '',
      placeholder: '',
      title: '',
      hidden: false,
      disabled: false,
      checked: false,
      type: 'text',
      dataset: {} as Record<string, string>,
      setAttribute() {},
      addEventListener(type: string, listener: (event?: unknown) => unknown) {
        listeners.set(type, listener);
      },
      fire(type: string, event?: unknown) {
        return listeners.get(type)?.(event);
      },
      ...properties,
    };
  }
  for (const [, id] of ADMIN_HTML.matchAll(/\bid="([^"]+)"/g)) {
    const labelMatch = new RegExp(`id="${id}"[^>]*data-label="([^"]+)"`).exec(ADMIN_HTML);
    ids.set(id, element(labelMatch ? { dataset: { label: labelMatch[1] } } : {}));
  }
  const get = (id: string) => {
    const el = ids.get(id);
    if (!el) throw new Error(`missing element #${id}`);
    return el;
  };
  const speedGroup = get('tts-speed');
  const radios = [...ADMIN_HTML.matchAll(/<input type="radio" name="tts-speed"([^>]*)>/g)].map(
    ([, attrs]) =>
      element({
        value: attrs.match(/value="([^"]+)"/)?.[1] ?? '',
        checked: attrs.includes('checked'),
        disabled: attrs.includes('disabled'),
      }),
  );
  const [custom, , , fast] = radios;
  const customLabel = get('tts-speed-custom');
  for (const [label, radio] of [
    [customLabel, custom],
    [get('tts-speed-fast'), fast],
  ] as const) {
    const caption = element();
    label.querySelector = (selector: string) => (selector === 'input' ? radio : caption);
  }
  speedGroup.querySelectorAll = () => radios;

  const ttsEngineGroup = get('tts-engine');
  const engineRadios = [...ADMIN_HTML.matchAll(/<input type="radio" name="tts-engine"([^>]*)>/g)].map(
    ([, attrs]) =>
      element({
        value: attrs.match(/value="([^"]+)"/)?.[1] ?? '',
        checked: attrs.includes('checked'),
      }),
  );
  ttsEngineGroup.querySelectorAll = () => engineRadios;

  const form = get('config-form');

  const posts: Record<string, unknown>[] = [];
  let reloaded = 0;
  const copied: string[] = [];
  runInNewContext(ADMIN_JS, {
    document: {
      getElementById: get,
    },
    navigator: {
      clipboard: {
        async writeText(text: string) {
          copied.push(text);
        },
      },
    },
    location: {
      href: 'https://example.test/live-translate/admin/',
      reload() {
        reloaded++;
      },
    },
    setTimeout,
    clearTimeout,
    fetch:
      options.fetchImpl ??
      (async (url: string, init?: { method?: string; body?: string }) => {
        expect(url).toBe('./api/config');
        if (init?.method === 'POST') {
          posts.push(JSON.parse(init.body ?? '{}'));
        }
        const last = posts.at(-1) ?? {};
        return {
          ok: true,
          status: 200,
          async json() {
            const hasSonioxKey = Boolean(config.hasSonioxKey || last.sonioxApiKey);
            const ttsProvider = (last.ttsProvider ?? config.ttsProvider ?? 'soniox') as string;
            const hasInworldKey = Boolean(config.hasInworldKey || last.inworldApiKey);
            return {
              configured: hasSonioxKey && (ttsProvider !== 'inworld' || hasInworldKey),
              hasSonioxKey,
              ttsProvider,
              hasInworldKey,
              inworldModel: last.inworldModel ?? config.inworldModel ?? 'inworld-tts-2-flash',
              languages: ['en'],
              accessToken: 'token_1234567890123456789012',
              storage: 'file',
              ...config,
              ...last,
            };
          },
        };
      }),
  });
  await setImmediate();
  if (options.expectLoadOk !== false) {
    expect(get('status-pill').dataset.state).not.toBe('error');
  }
  return {
    get,
    customLabel,
    custom,
    fast,
    posts,
    copied,
    getReloaded: () => reloaded,
    checkedSpeed: () => {
      const checked = radios.filter((r) => r.checked);
      expect(checked).toHaveLength(1);
      return checked[0].value;
    },
    chooseSpeed: (value: string) => {
      const radio = radios.find((option) => option.value === value && !option.disabled);
      if (!radio) throw new Error(`missing speed ${value}`);
      for (const option of radios) option.checked = option === radio;
      speedGroup.fire('change', { target: radio });
    },
    chooseEngine: (value: 'soniox' | 'inworld') => {
      const radio = engineRadios.find((option) => option.value === value);
      if (!radio) throw new Error(`missing engine ${value}`);
      for (const option of engineRadios) option.checked = option === radio;
      ttsEngineGroup.fire('change', { target: radio });
    },
    save: () => form.fire('submit', { preventDefault() {} }),
  };
}

describe('share hosted admin config', () => {
  it('normalizes empty, env, and legacy multi-provider configs to Soniox + optional Inworld TTS-2 with distinct tokens', () => {
    const empty = normalizeHostedConfig(null, {});
    expect(empty.sonioxApiKey).toBe('');
    expect(empty.ttsProvider).toBe('soniox');
    expect(empty.inworldApiKey).toBe('');
    expect(empty.inworldModel).toBe('inworld-tts-2-flash');
    expect(empty.ttsSpeed).toBe(1.15);
    expect(empty.languages).toEqual(['vi', 'zh']);
    expect(isHostedConfigReady(empty)).toBe(false);
    expect(new Set([empty.accessToken, empty.ownerToken, empty.publisherToken, empty.listenerToken]).size).toBe(4);

    const fromLegacy = normalizeHostedConfig(
      {
        translationMode: 'gemini-sts',
        ttsProvider: 'elevenlabs',
        geminiApiKey: 'AIzaLegacyKey',
        elevenLabsApiKey: 'sk_legacy',
        cartesiaApiKey: 'cartesia_legacy',
        sonioxApiKey: '  soniox-live-key-123  ',
        ttsSpeed: 1.5,
        languages: ['en', 'invalid', 'vi', 'en'],
        accessToken: 'same_token_1234567890123456',
        ownerToken: 'same_token_1234567890123456',
        publisherToken: 'short',
        listenerToken: 'valid_listener_123456789012',
      },
      {},
    );
    expect(fromLegacy.sonioxApiKey).toBe('soniox-live-key-123');
    expect(fromLegacy.ttsProvider).toBe('soniox');
    expect(fromLegacy.inworldModel).toBe('inworld-tts-2-flash');
    expect(fromLegacy.ttsSpeed).toBe(1.3);
    expect(fromLegacy.languages).toEqual(['en', 'vi']);
    expect(Object.keys(fromLegacy).sort()).toEqual([
      'accessToken',
      'inworldApiKey',
      'inworldModel',
      'languages',
      'listenerToken',
      'ownerToken',
      'publisherToken',
      'sonioxApiKey',
      'ttsProvider',
      'ttsSpeed',
    ]);
    expect(new Set([
      fromLegacy.accessToken,
      fromLegacy.ownerToken,
      fromLegacy.publisherToken,
      fromLegacy.listenerToken,
    ]).size).toBe(4);
    expect(isHostedConfigReady(fromLegacy)).toBe(true);

    // Env defaults for Inworld
    const fromEnv = normalizeHostedConfig(null, {
      SONIOX_API_KEY: 'snx-env-key',
      TTS_PROVIDER: 'inworld',
      INWORLD_API_KEY: 'inw-env-key',
      INWORLD_TTS_MODEL: 'inworld-tts-2',
    });
    expect(fromEnv.ttsProvider).toBe('inworld');
    expect(fromEnv.inworldApiKey).toBe('inw-env-key');
    expect(fromEnv.inworldModel).toBe('inworld-tts-2');
    expect(isHostedConfigReady(fromEnv)).toBe(true);
  });

  it('validates and applies patches (including Inworld TTS-2) without mutating saved secrets on empty key input', () => {
    const base = normalizeHostedConfig(
      { sonioxApiKey: 'saved-soniox-key', inworldApiKey: 'saved-inworld-key', ttsSpeed: 1.15, languages: ['vi'] },
      {},
    );

    expect(() => applyHostedConfigPatch(base, { sonioxApiKey: 'your_soniox_api_key_here' })).toThrow(
      /valid Soniox API key/i,
    );
    expect(() => applyHostedConfigPatch(base, { inworldApiKey: 'your_inworld_api_key_here' })).toThrow(
      /valid Inworld API key/i,
    );
    expect(() => applyHostedConfigPatch(base, { ttsProvider: 'elevenlabs' })).toThrow(
      /Unsupported TTS provider/i,
    );
    expect(() => applyHostedConfigPatch(base, { languages: ['xx'] })).toThrow(/at least one supported language/i);

    const updated = applyHostedConfigPatch(base, {
      sonioxApiKey: '   ',
      inworldApiKey: '   ',
      ttsProvider: 'inworld',
      inworldModel: 'inworld-tts-2',
      ttsSpeed: 1.3,
      languages: ['en', 'zh'],
      translationMode: 'gemini-sts',
      geminiApiKey: 'ignored',
    });
    expect(updated.sonioxApiKey).toBe('saved-soniox-key');
    expect(updated.inworldApiKey).toBe('saved-inworld-key');
    expect(updated.ttsProvider).toBe('inworld');
    expect(updated.inworldModel).toBe('inworld-tts-2');
    expect(updated.ttsSpeed).toBe(1.3);
    expect(updated.languages).toEqual(['en', 'zh']);
    expect('geminiApiKey' in updated).toBe(false);
    expect('translationMode' in updated).toBe(false);
  });

  it('rotates accessToken cleanly and never leaks secrets in public view', () => {
    const base = normalizeHostedConfig(
      {
        sonioxApiKey: 'secret-key-xyz',
        ttsProvider: 'inworld',
        inworldApiKey: 'secret-inworld-key',
        inworldModel: 'inworld-tts-2',
      },
      {},
    );
    const rotated = rotateHostedAccessToken(base);
    expect(rotated.accessToken).not.toBe(base.accessToken);
    expect(rotated.ownerToken).toBe(base.ownerToken);
    expect(rotated.publisherToken).toBe(base.publisherToken);
    expect(rotated.listenerToken).toBe(base.listenerToken);

    const view = toPublicHostedConfig(rotated, 'redis');
    expect(view).toEqual({
      configured: true,
      hasSonioxKey: true,
      ttsProvider: 'inworld',
      hasInworldKey: true,
      inworldModel: 'inworld-tts-2',
      ttsSpeed: 1.15,
      languages: ['vi', 'zh'],
      accessToken: rotated.accessToken,
      storage: 'redis',
    });
    expect('sonioxApiKey' in view).toBe(false);
    expect('inworldApiKey' in view).toBe(false);
    expect('ownerToken' in view).toBe(false);
  });

  it('creates a share server only when required provider keys are configured', async () => {
    const unconfigured = normalizeHostedConfig(null, {});
    expect(createHostedShareServer(unconfigured, { publicOrigin: 'https://example.test' })).toBeNull();

    const missingInworldKey = normalizeHostedConfig(
      { sonioxApiKey: 'valid-soniox-key', ttsProvider: 'inworld', languages: ['en'] },
      {},
    );
    expect(isHostedConfigReady(missingInworldKey)).toBe(false);
    expect(createHostedShareServer(missingInworldKey, { publicOrigin: 'https://example.test' })).toBeNull();

    const configured = normalizeHostedConfig(
      {
        sonioxApiKey: 'valid-soniox-key',
        ttsProvider: 'inworld',
        inworldApiKey: 'valid-inworld-key',
        languages: ['en'],
      },
      {},
    );
    const hosted = createHostedShareServer(configured, { publicOrigin: 'https://example.test' });
    expect(hosted).not.toBeNull();
    await hosted!.close();
  });
});

describe('share hosted admin UI', () => {
  it('renders Soniox + optional Inworld TTS-2 controls without Gemini, Cartesia, ElevenLabs, or server-wide Glossary', () => {
    expect(ADMIN_HTML).toMatch(/id="tts-speed-label"[^>]*>Default Voice Speed</);
    expect(ADMIN_HTML).toMatch(/id="tts-speed"[^>]*role="radiogroup" aria-labelledby="tts-speed-label"/);
    expect(ADMIN_HTML).toMatch(/type="radio" name="tts-speed" value="1\.15" checked/);
    expect(ADMIN_HTML).toContain('id="tts-engine"');
    expect(ADMIN_HTML).toContain('id="inworld-key"');
    expect(ADMIN_HTML).toContain('id="inworld-model"');
    expect(ADMIN_HTML).not.toContain('id="glossary-heading"');
    expect(ADMIN_HTML).not.toContain('Room Languages');
    expect(ADMIN_HTML).not.toContain('name="languages"');
    expect(ADMIN_HTML).not.toMatch(/gemini|cartesia|elevenlabs|translationMode/i);
    expect(ADMIN_JS).not.toMatch(/gemini|cartesia|elevenlabs|translationMode/i);
    expect(ADMIN_CSS.length).toBeGreaterThan(100);
    expect(ADMIN_FAVICON_PNG.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    // Verify every PNG chunk CRC and IDAT decompression so corrupt icons fail CI
    let offset = 8;
    const idatChunks: Buffer[] = [];
    let sawIend = false;
    while (offset + 12 <= ADMIN_FAVICON_PNG.length) {
      const length = ADMIN_FAVICON_PNG.readUInt32BE(offset);
      const type = ADMIN_FAVICON_PNG.subarray(offset + 4, offset + 8).toString('ascii');
      const data = ADMIN_FAVICON_PNG.subarray(offset + 8, offset + 8 + length);
      const expectedCrc = ADMIN_FAVICON_PNG.readUInt32BE(offset + 8 + length);
      const actualCrc = crc32(ADMIN_FAVICON_PNG.subarray(offset + 4, offset + 8 + length)) >>> 0;
      expect(actualCrc).toBe(expectedCrc);
      if (type === 'IDAT') idatChunks.push(data);
      offset += 12 + length;
      if (type === 'IEND') {
        sawIend = true;
        break;
      }
    }
    expect(sawIend).toBe(true);
    expect(offset).toBe(ADMIN_FAVICON_PNG.length);
    expect(inflateSync(Buffer.concat(idatChunks)).length).toBe(128 * (1 + 128 * 4));
  });

  it('preserves a saved custom speed and submits TTS engine and Inworld model', async () => {
    const admin = await loadAdminUi({ ttsSpeed: 0.95, hasSonioxKey: true, languages: ['en'] });
    expect(admin.customLabel.hidden).toBe(false);
    expect(admin.custom.disabled).toBe(false);
    expect(admin.checkedSpeed()).toBe('0.95');
    expect(admin.get('status-pill').dataset.state).toBe('ready');
    expect(admin.get('inworld-section').hidden).toBe(true);

    await admin.save();
    expect(admin.posts).toHaveLength(1);
    expect(admin.posts[0]).toEqual({
      ttsProvider: 'soniox',
      inworldModel: 'inworld-tts-2-flash',
      ttsSpeed: 0.95,
    });

    admin.chooseSpeed('1.3');
    admin.chooseEngine('inworld');
    expect(admin.get('inworld-section').hidden).toBe(false);
    admin.get('soniox-key').value = 'new-soniox-key';
    admin.get('inworld-key').value = 'new-inworld-key';
    admin.get('inworld-model').value = 'inworld-tts-2';
    admin.get('inworld-model').fire('change');

    await admin.save();
    expect(admin.posts[1]).toEqual({
      ttsProvider: 'inworld',
      inworldModel: 'inworld-tts-2',
      ttsSpeed: 1.3,
      sonioxApiKey: 'new-soniox-key',
      inworldApiKey: 'new-inworld-key',
    });
    expect(admin.checkedSpeed()).toBe('1.3');
  });

  it('recovers cleanly from non-JSON server errors via Retry', async () => {
    let attempt = 0;
    const admin = await loadAdminUi(
      {},
      {
        expectLoadOk: false,
        async fetchImpl() {
          attempt++;
          if (attempt === 1) {
            return {
              ok: false,
              status: 502,
              async json() {
                throw new SyntaxError('Unexpected token <');
              },
            };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                configured: true,
                hasSonioxKey: true,
                ttsSpeed: 1.15,
                languages: ['en'],
                accessToken: 'token_1234567890123456789012',
                storage: 'redis',
              };
            },
          };
        },
      },
    );

    expect(admin.get('status-pill').dataset.state).toBe('error');
    expect(admin.get('retry-load').hidden).toBe(false);
    expect(admin.get('save-btn').disabled).toBe(true);
    expect(admin.get('form-feedback').textContent).toBe('Request failed (502)');

    // Retry recovers cleanly and populates storage badge tooltip
    admin.get('retry-load').fire('click');
    await setImmediate();
    expect(admin.get('status-pill').dataset.state).toBe('ready');
    expect(admin.get('retry-load').hidden).toBe(true);
    expect(admin.get('save-btn').disabled).toBe(false);
    expect(admin.get('storage-badge').textContent).toBe('Redis');
    expect(admin.get('storage-badge').title).toBe('Encrypted in Redis');
  });

  it('reloads on 401 during save and handles repeated Copy clicks cleanly', async () => {
    let call = 0;
    const admin = await loadAdminUi(
      {},
      {
        async fetchImpl() {
          call++;
          if (call === 1) {
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  configured: true,
                  hasSonioxKey: true,
                  ttsSpeed: 1.15,
                  languages: ['en'],
                  accessToken: 'token_1234567890123456789012',
                  storage: 'file',
                };
              },
            };
          }
          return { ok: false, status: 401, async json() { return {}; } };
        },
      },
    );

    admin.get('copy-token').fire('click');
    admin.get('copy-token').fire('click');
    await setImmediate();
    expect(admin.copied).toEqual([
      'token_1234567890123456789012',
      'token_1234567890123456789012',
    ]);
    expect(admin.get('copy-token').textContent).toBe('Copied');

    await admin.save();
    expect(admin.getReloaded()).toBe(1);
  });
});
