import path from 'node:path';
import { randomBytes } from 'node:crypto';
import dotenv from 'dotenv';
import { isSupportedLanguage, isValidSonioxApiKey, resolveSonioxEndpointEnv } from '../config/constants';
import { createShareServer } from './server';
import { sonioxTranslation } from './translation';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

function main(): void {
  const endpointConfig = resolveSonioxEndpointEnv(process.env);
  if (!isValidSonioxApiKey(endpointConfig.apiKey)) throw new Error('Set SONIOX_API_KEY on the sharing server.');
  const host = process.env.SHARE_HOST || '127.0.0.1';
  const port = Number(process.env.SHARE_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SHARE_PORT.');
  const origin = new URL(process.env.SHARE_ORIGIN || `http://127.0.0.1:${port}`);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.href !== `${origin.origin}/` ||
      (!['127.0.0.1', 'localhost', '::1'].includes(host) && origin.protocol !== 'https:')) {
    throw new Error('Set SHARE_ORIGIN to the HTTPS origin of your reverse proxy for remote access.');
  }
  const languages = [...new Set((process.env.SHARE_LANGUAGES || 'vi,zh').split(',').map((code) => code.trim()))];
  if (!languages.every(isSupportedLanguage)) throw new Error('Unknown language in SHARE_LANGUAGES.');
  const secret = (name: string) => {
    const configured = process.env[name]?.trim();
    if (configured && !/^[A-Za-z0-9_-]{22,128}$/.test(configured)) throw new Error(`Invalid ${name}: use a random base64url token.`);
    return configured || randomBytes(24).toString('base64url');
  };
  const ownerToken = secret('SHARE_OWNER_TOKEN');
  const publisherToken = secret('SHARE_PUBLISHER_TOKEN');
  const listenerToken = secret('SHARE_LISTENER_TOKEN');
  const accessToken = secret('TRANSLATION_ACCESS_TOKEN');
  const sharing = createShareServer({
    languages, ownerToken, publisherToken, listenerToken, accessToken, publicOrigin: origin.origin,
    startTranslation: sonioxTranslation(endpointConfig),
  });
  sharing.server.once('error', (err) => {
    console.error(`Sharing server: ${err.message}`);
    process.exitCode = 1;
  });
  sharing.server.listen(port, host, () => {
    console.log(`Translation server: ${origin.origin}`);
    if (!process.env.TRANSLATION_ACCESS_TOKEN?.trim()) console.log(`Desktop server access token: ${accessToken}`);
    for (const language of languages) {
      console.log(`Listen (${language}): ${origin.origin}/#${new URLSearchParams({ language, token: listenerToken })}`);
    }
    console.log('Keep publisher and owner tokens private.');
    if (!process.env.SHARE_PUBLISHER_TOKEN?.trim()) console.log(`Publisher token: ${publisherToken}`);
    if (!process.env.SHARE_OWNER_TOKEN?.trim()) console.log(`Owner token: ${ownerToken}`);
  });
  process.once('SIGINT', () => { void sharing.close(); });
  process.once('SIGTERM', () => { void sharing.close(); });
}

try { main(); } catch (err) {
  console.error(err instanceof Error ? err.message : 'Unable to start sharing server.');
  process.exitCode = 1;
}
