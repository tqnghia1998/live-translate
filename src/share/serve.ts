import path from 'node:path';
import { randomBytes } from 'node:crypto';
import dotenv from 'dotenv';
import {
  clampTtsSpeed,
  isSupportedLanguage,
  isValidInworldApiKey,
  isValidSonioxApiKey,
  resolveSonioxEndpointEnv,
} from '../config/constants';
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
} from './admin';
import { parseServerBaseUrl } from './protocol';
import { createShareServer } from './server';
import { sonioxTranslation } from './translation';

export {
  ADMIN_CSS,
  ADMIN_FAVICON_PNG,
  ADMIN_HTML,
  ADMIN_JS,
  applyHostedConfigPatch,
  clampTtsSpeed,
  createHostedShareServer,
  createShareServer,
  isHostedConfigReady,
  isSupportedLanguage,
  isValidSonioxApiKey,
  normalizeHostedConfig,
  parseServerBaseUrl,
  resolveSonioxEndpointEnv,
  rotateHostedAccessToken,
  sonioxTranslation,
  toPublicHostedConfig,
};

export function startShareServerFromEnv(env: NodeJS.ProcessEnv = process.env): ReturnType<typeof createShareServer> {
  if (env.SHARE_SKIP_DOTENV !== '1') {
    dotenv.config({ path: path.resolve(__dirname, '../../.env') });
  }

  const endpointConfig = resolveSonioxEndpointEnv(env);
  if (!isValidSonioxApiKey(endpointConfig.apiKey)) {
    throw new Error('Set SONIOX_API_KEY on the sharing server.');
  }
  if (endpointConfig.ttsProvider === 'inworld' && !isValidInworldApiKey(endpointConfig.inworldApiKey)) {
    throw new Error('Set INWORLD_API_KEY on the sharing server when TTS_PROVIDER=inworld.');
  }

  const host = env.SHARE_HOST || env.HOST || '127.0.0.1';
  const port = Number(env.SHARE_PORT || env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid SHARE_PORT.');
  }

  const rawOrigin = (env.SHARE_ORIGIN || `http://127.0.0.1:${port}`).trim();
  const baseUrl = parseServerBaseUrl(rawOrigin);
  const origin = new URL(baseUrl);
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && origin.protocol !== 'https:') {
    throw new Error('Set SHARE_ORIGIN to the HTTPS URL of your reverse proxy for remote access.');
  }

  const languages = [...new Set((env.SHARE_LANGUAGES || 'vi,zh').split(',').map((code) => code.trim()).filter(Boolean))];
  if (!languages.every(isSupportedLanguage)) {
    throw new Error('Unknown language in SHARE_LANGUAGES.');
  }

  const secret = (name: string) => {
    const configured = env[name]?.trim();
    if (configured && !/^[A-Za-z0-9_-]{22,128}$/.test(configured)) {
      throw new Error(`Invalid ${name}: use a random base64url token.`);
    }
    return configured || randomBytes(24).toString('base64url');
  };

  const ownerToken = secret('SHARE_OWNER_TOKEN');
  const publisherToken = secret('SHARE_PUBLISHER_TOKEN');
  const listenerToken = secret('SHARE_LISTENER_TOKEN');
  const accessToken = secret('TRANSLATION_ACCESS_TOKEN');

  const sharing = createShareServer({
    languages,
    ownerToken,
    publisherToken,
    listenerToken,
    accessToken,
    publicOrigin: origin.origin,
    publicDir: env.SHARE_PUBLIC_DIR?.trim() || undefined,
    startTranslation: sonioxTranslation(endpointConfig),
  });

  sharing.server.once('error', (err) => {
    console.error(`Sharing server: ${err.message}`);
    process.exitCode = 1;
  });

  sharing.server.listen(port, host, () => {
    console.log(`Translation server: ${baseUrl}`);
    if (!env.TRANSLATION_ACCESS_TOKEN?.trim()) console.log(`Desktop server access token: ${accessToken}`);
    for (const language of languages) {
      console.log(`Listen (${language}): ${baseUrl}/#${new URLSearchParams({ language, token: listenerToken })}`);
    }
    console.log('Keep publisher and owner tokens private.');
    if (!env.SHARE_PUBLISHER_TOKEN?.trim()) console.log(`Publisher token: ${publisherToken}`);
    if (!env.SHARE_OWNER_TOKEN?.trim()) console.log(`Owner token: ${ownerToken}`);
  });

  process.once('SIGINT', () => { void sharing.close(); });
  process.once('SIGTERM', () => { void sharing.close(); });
  return sharing;
}

if (process.env.SHARE_NO_AUTOSTART !== '1') {
  try {
    startShareServerFromEnv();
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'Unable to start sharing server.');
    process.exitCode = 1;
  }
}
