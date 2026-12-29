import { describe, expect, it } from 'vitest';
import { generateKeyPair, signRequestBody } from './signing.js';
import {
  getWebhookClientIp,
  isAllowedOrigin,
  verifyWebhookRequest,
} from './webhook.js';

const keys = generateKeyPair();

describe('webhook signature policy', () => {
  const body = JSON.stringify({ NotificationUrl: { event_type: 'PAYMENT', object: { id: 1 } } });
  const signature = signRequestBody(body, keys.privateKeyPem);

  it('accepts a valid signature over the exact raw body in production', () => {
    const result = verifyWebhookRequest({
      rawBody: body,
      headers: { 'x-bunq-client-signature': signature },
      serverPublicKey: keys.publicKeyPem,
      env: 'production',
    });
    expect(result.ok).toBe(true);
  });

  it('rejects missing key, missing signature, and tampered body in production', () => {
    expect(verifyWebhookRequest({
      rawBody: body,
      headers: { 'x-bunq-client-signature': signature },
      serverPublicKey: undefined,
      env: 'production',
    })).toMatchObject({ ok: false, status: 401 });

    expect(verifyWebhookRequest({
      rawBody: body,
      headers: {},
      serverPublicKey: keys.publicKeyPem,
      env: 'production',
    })).toMatchObject({ ok: false, status: 401 });

    // A semantically identical re-serialization (extra whitespace) must not verify.
    const reserialized = JSON.stringify(JSON.parse(body), null, 2);
    expect(verifyWebhookRequest({
      rawBody: reserialized,
      headers: { 'x-bunq-client-signature': signature },
      serverPublicKey: keys.publicKeyPem,
      env: 'production',
    })).toMatchObject({ ok: false, status: 401 });
  });

  it('allows missing key/signature in sandbox with a warning but rejects bad signatures', () => {
    const noKey = verifyWebhookRequest({
      rawBody: body,
      headers: {},
      serverPublicKey: undefined,
      env: 'sandbox',
    });
    expect(noKey.ok).toBe(true);
    expect(noKey.ok && noKey.warning).toBeTruthy();

    const noSig = verifyWebhookRequest({
      rawBody: body,
      headers: {},
      serverPublicKey: keys.publicKeyPem,
      env: 'sandbox',
    });
    expect(noSig.ok).toBe(true);

    const badSig = verifyWebhookRequest({
      rawBody: body + ' ',
      headers: { 'x-bunq-client-signature': signature },
      serverPublicKey: keys.publicKeyPem,
      env: 'sandbox',
    });
    expect(badSig).toMatchObject({ ok: false, status: 401 });
  });
});

describe('webhook IP handling', () => {
  it('ignores X-Forwarded-For unless proxy trust is explicit', () => {
    expect(getWebhookClientIp({ 'x-forwarded-for': '185.40.108.10' }, '203.0.113.7', false))
      .toBe('203.0.113.7');
    expect(getWebhookClientIp({ 'x-forwarded-for': '185.40.108.10, 10.0.0.1' }, '203.0.113.7', true))
      .toBe('185.40.108.10');
  });

  it('enforces bunq CIDR in production and validates malformed IPs', () => {
    const previous = process.env.BUNQ_ENV;
    process.env.BUNQ_ENV = 'production';
    try {
      expect(isAllowedOrigin('185.40.108.5')).toBe(true);
      expect(isAllowedOrigin('203.0.113.7')).toBe(false);
      expect(isAllowedOrigin('spoofed')).toBe(false);
      expect(isAllowedOrigin('999.1.1.1')).toBe(false);
      expect(isAllowedOrigin('::ffff:185.40.108.5')).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.BUNQ_ENV;
      else process.env.BUNQ_ENV = previous;
    }
  });
});
