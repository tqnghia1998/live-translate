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

const BASE_PATH_PATTERN = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/;

function normalizeServerPath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '') || '';
  if (!trimmed) return '';
  if (!BASE_PATH_PATTERN.test(trimmed) || trimmed.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw new Error('Use a valid server URL path without query strings, fragments, or traversal.');
  }
  return trimmed;
}

export function parseOrigin(input: string): URL {
  const raw = input.trim();
  if (/(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(raw.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '')) || raw.includes('\\')) {
    throw new Error('Use a valid server URL path without traversal.');
  }
  const url = new URL(raw);
  const isLoopbackHttp =
    url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !isLoopbackHttp)
  ) {
    throw new Error('Use an HTTPS server address, or HTTP on this device only.');
  }
  const basePath = normalizeServerPath(url.pathname);
  const normalized = new URL(url.origin);
  normalized.pathname = basePath || '/';
  return normalized;
}

export function parseServerBaseUrl(input: string): string {
  const url = parseOrigin(input);
  const basePath = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  return `${url.origin}${basePath}`;
}

export function socketUrl(origin: string, pathname: string): URL {
  const url = parseOrigin(origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  const suffix = pathname.startsWith('/') ? pathname : `/${pathname}`;
  url.pathname = `${basePath}${suffix}`;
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
