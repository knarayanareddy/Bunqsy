import { createHash, timingSafeEqual } from 'crypto';
import type { IncomingHttpHeaders } from 'http';

function safeEqual(a: string, b: string): boolean {
  const ah = createHash('sha256').update(a).digest();
  const bh = createHash('sha256').update(b).digest();
  return timingSafeEqual(ah, bh);
}

function getHeader(headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name.toLowerCase() as keyof typeof headers] as string | string[] | undefined;
  if (Array.isArray(value)) return value[0];
  return typeof value === 'string' ? value : undefined;
}

/** Extract a bearer token from the Authorization header. */
export function extractBearerToken(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
): string | null {
  const auth = getHeader(headers, 'authorization');
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || null;
}

/**
 * Extract a token from `?token=...` in a request URL. Used for WebSocket
 * connections, where browsers cannot set arbitrary request headers.
 */
export function extractQueryToken(url: string): string | null {
  try {
    const parsed = new URL(url, 'http://localhost');
    const token = parsed.searchParams.get('token');
    return token?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Returns true when the request carries the configured API token either as
 * `Authorization: Bearer <token>` or, when `allowQueryToken` is set (WebSocket
 * upgrades), as `?token=<token>`.
 */
export function isAuthorizedRequest(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
  url: string,
  configuredToken: string,
  allowQueryToken = url.split('?')[0] === '/ws',
): boolean {
  if (!configuredToken) return true;
  const bearer = extractBearerToken(headers);
  const candidate = bearer ?? (allowQueryToken ? extractQueryToken(url) : null);
  if (!candidate) return false;
  return safeEqual(candidate, configuredToken);
}

export function isProtectedPath(url: string): boolean {
  const pathname = url.split('?')[0] ?? '';
  if (pathname === '/api/webhook') return false;
  return pathname.startsWith('/api/') || pathname === '/ws';
}
