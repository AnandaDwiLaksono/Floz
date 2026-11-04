import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseApiEnv } from '@floz/config';
import { FlozController } from '../src/floz.controller';
import { InvitationService } from '../src/invitation.service';
import { createEmailAdapter, DevMailboxEmailAdapter, ResendEmailAdapter } from '../src/email-adapter';

const env = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://fixture@db.example.com/floz',
  BETTER_AUTH_SECRET: 'synthetic-only-auth-secret-at-least-32-characters',
  BETTER_AUTH_URL: 'https://api.example.com',
  ALLOWED_ORIGINS: 'https://app.example.com',
  APP_URL: 'https://app.example.com',
  EMAIL_FROM: 'Floz <no-reply@example.com>',
  RESEND_API_KEY: 're_synthetic_only'
};

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('R10 email sender and application URL consumers', () => {
  it('sends registration/resend/invitation links through the configured sender without external delivery or logging secrets', async () => {
    parseApiEnv(env);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'synthetic-email' }) });
    vi.stubGlobal('fetch', fetch);
    const info = vi.spyOn(console, 'info');
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    const sql = vi.fn().mockResolvedValue([]);
    const auth = {
      auth: { api: { signUpEmail: vi.fn().mockResolvedValue({ user: { id: 'synthetic-user' } }) } },
      database: { sql }
    };
    const floz = { userByEmail: vi.fn().mockResolvedValue(undefined) };
    const controller = Reflect.construct(FlozController, [auth, floz]) as FlozController;
    await controller.register({ email: 'person@example.com', password: 'Synthetic-password-123!', full_name: 'Synthetic Person' });
    floz.userByEmail.mockResolvedValue({ emailVerified: false } as never);
    await controller.resendVerification({ email: 'person@example.com' });

    const transaction = vi.fn()
      .mockResolvedValueOnce([{ id: 'role' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'invite' }])
      .mockResolvedValueOnce([{ name: 'Synthetic Workspace' }]);
    Object.assign(sql, { begin: (fn: (query: typeof transaction) => Promise<unknown>) => fn(transaction) });
    const invitations = Reflect.construct(InvitationService, [auth, floz]) as InvitationService;
    await invitations.createInvitation('workspace', 'inviter', 'person@example.com', 'MEMBER');
    transaction.mockResolvedValueOnce([{ id: 'invite', email: 'person@example.com', status: 'PENDING' }])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([{ name: 'Synthetic Workspace' }]);
    await invitations.resendInvitation('workspace', 'invite');

    expect(createEmailAdapter()).toBeInstanceOf(ResendEmailAdapter);
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [index, [url, request]] of fetch.mock.calls.entries()) {
      expect(url).toBe('https://api.resend.com/emails');
      expect(request.headers.Authorization).toBe(`Bearer ${env.RESEND_API_KEY}`);
      const payload = JSON.parse(request.body);
      expect(payload.from).toBe(env.EMAIL_FROM);
      expect(payload.to).toEqual(['person@example.com']);
      const route = index < 2 ? '/verify-email?token=' : '/invitations/accept?token=';
      expect(payload.html).toContain(`${env.APP_URL}${route}`);
      expect(payload.text).toContain(`${env.APP_URL}${route}`);
      expect(payload.html).not.toContain('localhost');
      expect(request.body).not.toContain(env.RESEND_API_KEY);
      expect(request.body).not.toContain(env.BETTER_AUTH_SECRET);
    }
    expect(info).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  for (const NODE_ENV of ['development', 'test']) {
    it(`keeps local mailbox without credentials in ${NODE_ENV}`, () => {
      vi.stubEnv('NODE_ENV', NODE_ENV);
      vi.stubEnv('RESEND_API_KEY', undefined);
      expect(createEmailAdapter()).toBeInstanceOf(DevMailboxEmailAdapter);
    });
  }
});
