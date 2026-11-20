import { describe, expect, it } from 'vitest';
import { parseWebEnv } from '../src/index.js';

describe('R09 public Web build origin', () => {
  it.each([
    undefined, '', ' ', 'not-a-url', 'http://api.example.com',
    'https://localhost', 'https://127.0.0.2', 'https://[::1]',
    'https://10.0.0.1', 'https://api', 'https://api.internal',
    'https://user:credential@api.example.com', 'https://api.example.com/path',
    'https://api.example.com?token=credential', 'https://api.example.com#credential',
    ' https://api.example.com', 'https://api.example.com/',
  ])('rejects unsafe production input without echoing it: %s', (value) => {
    expect(() => parseWebEnv({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: value }))
      .toThrow('NEXT_PUBLIC_API_URL must be a public HTTPS origin in production');
  });

  it('accepts only public Web input, without service secrets', () => {
    expect(parseWebEnv({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: 'https://api.example.com:8443', DATABASE_URL: 'sentinel' }))
      .toEqual({ NODE_ENV: 'production', NEXT_PUBLIC_API_URL: 'https://api.example.com:8443' });
  });

  it.each(['development', 'test'])('preserves explicit local QA and defaults in %s', (NODE_ENV) => {
    expect(parseWebEnv({ NODE_ENV }).NEXT_PUBLIC_API_URL).toBe('http://localhost:3001');
    expect(parseWebEnv({ NODE_ENV, NEXT_PUBLIC_API_URL: 'http://127.0.0.1:13001' }).NEXT_PUBLIC_API_URL).toBe('http://127.0.0.1:13001');
  });
});
