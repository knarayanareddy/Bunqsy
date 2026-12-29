import { describe, expect, it } from 'vitest';
import {
  extractBearerToken,
  extractQueryToken,
  isAuthorizedRequest,
  isProtectedPath,
} from './apiAuth.js';

describe('daemon API auth helpers', () => {
  it('extracts bearer and query tokens', () => {
    expect(extractBearerToken({ authorization: 'Bearer secret' })).toBe('secret');
    expect(extractBearerToken({ authorization: 'bearer  secret ' })).toBe('secret');
    expect(extractBearerToken({})).toBeNull();
    expect(extractBearerToken({ authorization: 'Basic abc' })).toBeNull();
    expect(extractQueryToken('/ws?token=abc')).toBe('abc');
    expect(extractQueryToken('/ws')).toBeNull();
  });

  it('authorizes headers for API and query token only for WebSocket', () => {
    expect(isAuthorizedRequest({}, '/api/score', '')).toBe(true);
    expect(isAuthorizedRequest({}, '/api/score', 'secret')).toBe(false);
    expect(isAuthorizedRequest({ authorization: 'Bearer secret' }, '/api/score', 'secret')).toBe(true);
    expect(isAuthorizedRequest({ authorization: 'Bearer wrong' }, '/api/score', 'secret')).toBe(false);

    // Query tokens are accepted for /ws, but not arbitrary API paths.
    expect(isAuthorizedRequest({}, '/ws?token=secret', 'secret')).toBe(true);
    expect(isAuthorizedRequest({}, '/api/score?token=secret', 'secret')).toBe(false);
    expect(isAuthorizedRequest({}, '/ws?token=wrong', 'secret')).toBe(false);
  });

  it('protects API and WS paths but leaves the signed webhook open', () => {
    expect(isProtectedPath('/api/score?x=1')).toBe(true);
    expect(isProtectedPath('/ws?token=x')).toBe(true);
    expect(isProtectedPath('/api/webhook')).toBe(false);
    expect(isProtectedPath('/api/webhook?x=1')).toBe(false);
    expect(isProtectedPath('/health')).toBe(false);
  });
});
