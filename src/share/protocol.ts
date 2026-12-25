import type { SupportedLanguage } from '../config/constants';

export const STREAM_PATH = '/stream';
export const PERSONAL_PATH = '/v1/translate';
export const CLIENT_BUFFER_LIMIT = 32 * 1024;
export const SERVER_MESSAGE_LIMIT = 256 * 1024;
export const ROOM_ID_PATTERN = /^[\w-]{16,64}$/;
export const TOKEN_PATTERN = /^[\w-]{22,128}$/;

export type ProviderStatus = 'connecting' | 'ready' | 'unavailable';
export type Speaking = 'listen-only' | 'target-language';
export interface ServerCredentials { origin: string; token: string }
export interface RoomInvite extends ServerCredentials {
  room: string;
  language: SupportedLanguage;
  role: 'listen' | 'publish';
}
export interface RoomAccess {
  origin: string;
  room: string;
  languages: SupportedLanguage[];
  ownerToken: string;
  listenerToken: string;
  publisherToken: string;
}

export function parseOrigin(input: string): URL {
  const url = new URL(input.trim());
  if (url.href !== `${url.origin}/` ||
      (url.protocol !== 'https:' &&
       !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('Use an HTTPS server origin, or HTTP on this device only.');
  }
  return url;
}

export function socketUrl(origin: string, pathname: string): URL {
  const url = parseOrigin(origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = pathname;
  return url;
}

export function parseMessage(raw: Buffer | string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw.toString());
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
