import { describe, expect, it } from 'vitest';
import { parseApiEnv, parseWorkerEnv, parseWebEnv } from '../src/index.js';

const production = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://fixture@db.example.com/floz',
  BETTER_AUTH_SECRET: 'synthetic-only-auth-secret-at-least-32-characters',
  BETTER_AUTH_URL: 'https://api.example.com',
  ALLOWED_ORIGINS: 'https://app.example.com',
  RESEND_API_KEY: 're_synthetic_only',
  EMAIL_FROM: 'Floz <no-reply@example.com>',
  APP_URL: 'https://app.example.com'
};

describe('R10 production email contract', () => {
  it('retains validated runtime email configuration', () => {
    expect(parseApiEnv(production)).toMatchObject({
      RESEND_API_KEY: production.RESEND_API_KEY,
      EMAIL_FROM: production.EMAIL_FROM,
      APP_URL: production.APP_URL
    });
  });

  for (const key of ['RESEND_API_KEY', 'EMAIL_FROM', 'APP_URL']) {
    for (const value of [undefined, '', '   ']) {
      it(`rejects missing or blank ${key} without exposing values`, () => {
        expect(() => parseApiEnv({ ...production, [key]: value })).toThrow(key);
      });
    }
  }

  it.each([
    'not-a-url', 'http://app.example.com', 'https://localhost', 'https://127.0.0.1',
    'https://[::1]', 'https://app.localhost', 'https://user:private@app.example.com',
    'https://app.example.com/path', 'https://app.example.com?token=private',
    'https://app.example.com#private', 'https://unapproved.example.com',
    'https://app.example.com,https://other.example.com', ' https://app.example.com',
    'https://app.example.com\n', 'https://app.example.com/',
    'https://app.example.com\\path', 'https://app.example.com/../'
  ])('rejects unsafe or unapproved APP_URL without echoing it', (APP_URL) => {
    try {
      parseApiEnv({ ...production, APP_URL });
      expect.fail('Expected APP_URL rejection');
    } catch (error) {
      expect((error as Error).message).toMatch(/^APP_URL /);
      expect((error as Error).message).not.toContain(APP_URL);
      expect((error as Error).message).not.toContain('private');
    }
  });

  it.each(['invalid', 'Floz <invalid>', 'Floz <no-reply@localhost>', 'Floz <no-reply@floz.local>',
    'Floz\r\nBcc: victim@example.com <no-reply@example.com>'])('rejects invalid EMAIL_FROM', (EMAIL_FROM) => {
    expect(() => parseApiEnv({ ...production, EMAIL_FROM })).toThrow(/^EMAIL_FROM /);
  });

  it('accepts a bare sender and the exact approved application origin', () => {
    expect(parseApiEnv({ ...production, EMAIL_FROM: 'no-reply@example.com' }).APP_URL)
      .toBe('https://app.example.com');
  });

  it.each([
    'localhost', 'app.localhost', 'local', 'app.floz.local', 'app.floz.local.',
    'LOCALHOST.', 'internal', 'app.internal', 'app.home.arpa', 'app.lan',
    'app.test', 'app.invalid', 'app.example', 'app.onion', 'service',
    '0.0.0.0', '127.0.0.2', '127.1', '2130706433', '0x7f000001',
    '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '192.0.0.1', '192.0.2.1',
    '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255',
    '[::]', '[::1]', '[fc00::1]', '[fd12::1]', '[fe80::1]', '[ff02::1]',
    '[::ffff:127.0.0.1]', '[::ffff:192.168.1.1]', '[2001:db8::1]', '[2002:7f00:1::]'
  ])('rejects non-public APP_URL even when allowlisted: %s', (host) => {
    const APP_URL = new URL(`https://${host}`).origin;
    expect(() => parseApiEnv({ ...production, APP_URL, ALLOWED_ORIGINS: APP_URL }))
      .toThrow();
  });

  it.each([
    'https://app.example.com', 'https://app.example.com:8443',
    'https://app.local.example.com', 'https://8.8.8.8', 'https://[2606:4700:4700::1111]'
  ])('accepts a canonical approved public APP_URL: %s', (APP_URL) => {
    expect(parseApiEnv({ ...production, APP_URL, ALLOWED_ORIGINS: APP_URL }).APP_URL).toBe(APP_URL);
  });

  it.each(['https://app.example.com:443', 'https://app.example.com:8443/path'])
    ('rejects non-canonical port or path: %s', (APP_URL) => {
      expect(() => parseApiEnv({ ...production, APP_URL, ALLOWED_ORIGINS: new URL(APP_URL).origin }))
        .toThrow(/^APP_URL /);
    });

  for (const NODE_ENV of ['development', 'test']) {
    it(`preserves ${NODE_ENV} defaults without email credentials`, () => {
      expect(parseApiEnv({ NODE_ENV }).RESEND_API_KEY).toBeUndefined();
      expect(parseWorkerEnv({ NODE_ENV }).REDIS_URL).toBe('redis://localhost:6379');
      for (const APP_URL of ['http://localhost:3000', 'https://app.floz.local', 'http://192.168.1.1:3000']) {
        expect(parseApiEnv({ NODE_ENV, APP_URL, ALLOWED_ORIGINS: APP_URL }).APP_URL).toBe(APP_URL);
      }
    });
  }

  it('does not require or return API email secrets for Web or Worker', () => {
    const web = parseWebEnv({ ...production, NEXT_PUBLIC_API_URL: 'https://api.example.com' });
    const worker = parseWorkerEnv({ ...production, REDIS_URL: 'rediss://redis.example.com' });
    for (const env of [web, worker]) {
      expect(env).not.toHaveProperty('RESEND_API_KEY');
      expect(env).not.toHaveProperty('BETTER_AUTH_SECRET');
    }
  });

  it('rejects missing production Redis configuration rather than using the development default', () => {
    expect(() => parseWorkerEnv({ NODE_ENV: 'production', DATABASE_URL: production.DATABASE_URL }))
      .toThrow('REDIS_URL');
  });
});
