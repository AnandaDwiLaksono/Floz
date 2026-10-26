import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth';
import { FlozService } from '../src/floz.service';
import { configureApp } from '../src/configure-app';
import * as emailAdapters from '../src/email-adapter';
import request from './test-request.js';

// vitest.config.mts proves disposable database ownership before collecting this file.
describe('Phase 13.4 acquisition authorization', () => {
  let app: INestApplication;
  let auth: AuthService;
  const people: { id: string; email: string; cookie: string }[] = [];
  const roles: Record<string, string> = {};
  const api = '/api/v1';
  const sql = () => auth.database.sql;
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();
    auth = app.get(AuthService);
    for (const code of ['ADMIN', 'MANAGER', 'MEMBER', 'FIELD_WORKER']) {
      roles[code] = (await sql()`INSERT INTO roles(code,name) VALUES(${code},${code}) ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name RETURNING id`)[0].id;
    }
    for (let i = 0; i < 5; i++) {
      const email = `a1-${randomUUID()}@example.com`, password = randomUUID();
      const person = await auth.auth.api.signUpEmail({ body: { email, password, name: `A1 ${i}` } });
      await sql()`UPDATE users SET email_verified=true WHERE id=${person.user.id}`;
      const login = await request(app.getHttpServer()).post(`${api}/auth/login`).send({ email, password }).expect(200);
      people.push({ id: person.user.id, email, cookie: login.headers['set-cookie'][0].split(';')[0] });
    }
  });
  afterAll(async () => { await app?.close(); });

  async function workspace() {
    const id = (await sql()`INSERT INTO workspaces(name,slug,created_by,join_policy) VALUES('A1',${randomUUID()},${people[0].id},'JOIN_CODE') RETURNING id`)[0].id as string;
    await member(id, 0, 'ADMIN');
    return id;
  }
  async function member(wid: string, person: number, role: string, status = 'ACTIVE') {
    await sql()`INSERT INTO workspace_memberships(workspace_id,user_id,role_id,status) VALUES(${wid},${people[person].id},${roles[role]},${status}) ON CONFLICT(workspace_id,user_id) DO UPDATE SET role_id=EXCLUDED.role_id,status=EXCLUDED.status`;
  }
  async function invitation(wid: string, person: number, role = 'MEMBER') {
    const token = randomBytes(32).toString('hex');
    const row = (await sql()`INSERT INTO workspace_invitations(workspace_id,email,role_id,token_hash,status,invited_by,expires_at) VALUES(${wid},${people[person].email.toUpperCase()},${roles[role]},${hash(token)},'PENDING',${people[0].id},NOW()+INTERVAL '1 day') RETURNING id`)[0];
    return { token, id: row.id as string };
  }
  function post(path: string, person: number, body: object) {
    return request(app.getHttpServer()).post(api + path).set('Cookie', people[person].cookie).send(body);
  }
  async function state(wid: string, person: number) {
    return (await sql()`SELECT r.code AS role,m.status FROM workspace_memberships m JOIN roles r ON r.id=m.role_id WHERE m.workspace_id=${wid} AND m.user_id=${people[person].id}`)[0];
  }
  async function admins(wid: string) {
    return (await sql()`SELECT COUNT(*)::int AS n FROM workspace_memberships m JOIN roles r ON r.id=m.role_id WHERE m.workspace_id=${wid} AND m.status='ACTIVE' AND r.code='ADMIN'`)[0].n;
  }

  it('R02: stale invitation cannot replace the last active admin', async () => {
    const wid = await workspace();
    // Reachable stale invitation: invited while nonmember, then added/promoted by admin.
    const inv = await invitation(wid, 1);
    await member(wid, 1, 'ADMIN');
    await sql()`UPDATE workspace_memberships SET status='REMOVED' WHERE workspace_id=${wid} AND user_id=${people[0].id}`;
    const response = await post('/workspace-invitations/accept', 1, { token: inv.token });
    const persisted = { member: await state(wid, 1), admins: await admins(wid), invitation: (await sql()`SELECT status,accepted_by,accepted_at FROM workspace_invitations WHERE id=${inv.id}`)[0] };
    console.log('R02 read-back', JSON.stringify({ http: response.status, persisted }));
    expect(response.status).toBe(409);
    expect(persisted).toEqual({ member: { role: 'ADMIN', status: 'ACTIVE' }, admins: 1, invitation: { status: 'PENDING', accepted_by: null, accepted_at: null } });
  });

  it('R01: join code cannot replace an active admin', async () => {
    const wid = await workspace();
    const generated = await post(`/workspaces/${wid}/join-code`, 0, {}).expect(201);
    const response = await post('/workspace-joins', 0, { join_code: generated.body.data.join_code });
    const persisted = await state(wid, 0);
    console.log('R01 read-back', JSON.stringify({ http: response.status, persisted, admins: await admins(wid) }));
    expect(response.status).toBe(409);
    expect(persisted).toEqual({ role: 'ADMIN', status: 'ACTIVE' });
    expect(await admins(wid)).toBe(1);
  });

  it('R04: another authenticated user cannot decline a recipient invitation', async () => {
    const wid = await workspace(), inv = await invitation(wid, 1);
    const response = await post('/workspace-invitations/decline', 2, { token: inv.token });
    const persisted = (await sql()`SELECT status,declined_at FROM workspace_invitations WHERE id=${inv.id}`)[0];
    console.log('R04 read-back', JSON.stringify({ http: response.status, persisted }));
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Resource not found.', details: [] } });
    expect(persisted).toEqual({ status: 'PENDING', declined_at: null });
  });

  it('R02 sibling: approving a stale join request cannot overwrite an existing admin', async () => {
    const wid = await workspace();
    const pending = (await sql()`INSERT INTO workspace_join_requests(workspace_id,user_id,status,requested_via) VALUES(${wid},${people[1].id},'PENDING','WORKSPACE_ID') RETURNING id`)[0];
    await member(wid, 1, 'ADMIN');
    const response = await post(`/workspaces/${wid}/join-requests/${pending.id}/approve`, 0, {});
    console.log('approval sibling read-back', JSON.stringify({ http: response.status, member: await state(wid, 1), admins: await admins(wid) }));
    expect(response.status).toBe(409);
    expect(await state(wid, 1)).toEqual({ role: 'ADMIN', status: 'ACTIVE' });
    expect((await sql()`SELECT status,reviewed_by FROM workspace_join_requests WHERE id=${pending.id}`)[0]).toEqual({ status: 'PENDING', reviewed_by: null });
  });

  it('R04 lifecycle: declined invitation cannot subsequently be accepted', async () => {
    const wid = await workspace(), inv = await invitation(wid, 1);
    await post('/workspace-invitations/decline', 1, { token: inv.token }).expect(201);
    const response = await post('/workspace-invitations/accept', 1, { token: inv.token });
    console.log('declined accept read-back', JSON.stringify({ http: response.status, member: await state(wid, 1) ?? null }));
    expect(response.status).toBe(400);
    expect(await state(wid, 1)).toBeUndefined();
    expect((await sql()`SELECT status,accepted_at FROM workspace_invitations WHERE id=${inv.id}`)[0]).toEqual({ status: 'DECLINED', accepted_at: null });
  });

  it('rejects join-code acquisition over every existing role/status without partial mutation', async () => {
    const wid = await workspace();
    const code = (await post(`/workspaces/${wid}/join-code`, 0, {}).expect(201)).body.data.join_code;
    const inv = await invitation(wid, 1, 'ADMIN');
    for (const role of Object.keys(roles)) {
      for (const status of ['ACTIVE', 'INVITED', 'SUSPENDED', 'REMOVED']) {
        await member(wid, 1, role, status);
        for (const [route, body] of [['/workspace-joins', { join_code: code }]] as const) {
          const denied = await post(route, 1, body).expect(409);
          expect(denied.body.error.code).toBe('ALREADY_MEMBER');
          expect(await state(wid, 1)).toEqual({ role, status });
        }
        expect((await sql()`SELECT status,accepted_by,accepted_at FROM workspace_invitations WHERE id=${inv.id}`)[0]).toEqual({ status: 'PENDING', accepted_by: null, accepted_at: null });
      }
    }
    expect(await admins(wid)).toBe(1);
  });

  it('activates INVITED with a valid recipient invitation, preserving every assigned role', async () => {
    for (const role of Object.keys(roles)) {
      const wid = await workspace(), inv = await invitation(wid, 1, 'MEMBER');
      await member(wid, 1, role, 'INVITED');
      const results = await Promise.all([1, 1].map(p => post('/workspace-invitations/accept', p, { token: inv.token })));
      expect(results.map(r => r.status).sort()).toEqual([201, 400]);
      expect(await state(wid, 1)).toEqual({ role, status: 'ACTIVE' });
      expect((await sql()`SELECT status,accepted_by FROM workspace_invitations WHERE id=${inv.id}`)[0]).toEqual({ status: 'ACCEPTED', accepted_by: people[1].id });
    }
  });

  it('rejects invitation reactivation of SUSPENDED and stale invitations for REMOVED; fresh invitation works', async () => {
    const wid = await workspace(), stale = await invitation(wid, 1, 'MANAGER');
    await member(wid, 1, 'ADMIN', 'SUSPENDED');
    await post('/workspace-invitations/accept', 1, { token: stale.token }).expect(409);
    expect(await state(wid, 1)).toEqual({ role: 'ADMIN', status: 'SUSPENDED' });
    await sql()`UPDATE workspace_memberships SET status='REMOVED',updated_at=clock_timestamp() WHERE workspace_id=${wid} AND user_id=${people[1].id}`;
    await post('/workspace-invitations/accept', 1, { token: stale.token }).expect(409);
    expect((await sql()`SELECT status,accepted_at FROM workspace_invitations WHERE id=${stale.id}`)[0]).toEqual({ status: 'PENDING', accepted_at: null });
    await sql()`UPDATE workspace_invitations SET status='REVOKED' WHERE id=${stale.id}`;
    const fresh = await invitation(wid, 1, 'MANAGER');
    await post('/workspace-invitations/accept', 1, { token: fresh.token }).expect(201);
    expect(await state(wid, 1)).toEqual({ role: 'MANAGER', status: 'ACTIVE' });
    expect(await admins(wid)).toBe(1);
  });

  it('lets authorized ADMIN approve inactive memberships; INVITED retains role, others follow MEMBER approval contract', async () => {
    for (const status of ['INVITED', 'SUSPENDED', 'REMOVED']) {
      const wid = await workspace();
      await member(wid, 1, 'MANAGER', status);
      await member(wid, 2, 'MEMBER');
      const pending = (await sql()`INSERT INTO workspace_join_requests(workspace_id,user_id,status,requested_via) VALUES(${wid},${people[1].id},'PENDING','WORKSPACE_ID') RETURNING id`)[0];
      await post(`/workspaces/${wid}/join-requests/${pending.id}/approve`, 2, {}).expect(403);
      await post(`/workspaces/${wid}/join-requests/${pending.id}/approve`, 0, {}).expect(201);
      expect(await state(wid, 1)).toEqual({ role: status === 'INVITED' ? 'MANAGER' : 'MEMBER', status: 'ACTIVE' });
      expect((await sql()`SELECT status,reviewed_by FROM workspace_join_requests WHERE id=${pending.id}`)[0]).toEqual({ status: 'APPROVED', reviewed_by: people[0].id });
    }
  });

  it('allows ADMIN reactivation/demotion of an inactive ADMIN without falsely subtracting an active admin', async () => {
    const wid = await workspace();
    await member(wid, 1, 'ADMIN', 'SUSPENDED');
    await request(app.getHttpServer()).patch(`${api}/workspaces/${wid}/members/${people[1].id}`).set('Cookie', people[0].cookie).send({ role: 'MEMBER', status: 'ACTIVE' }).expect(200);
    expect(await state(wid, 1)).toEqual({ role: 'MEMBER', status: 'ACTIVE' });
    expect(await admins(wid)).toBe(1);
  });

  it.each(['updateMember', 'addMember'] as const)('rechecks ADMIN authorization inside %s after concurrent demotion', async method => {
    const wid = await workspace();
    await member(wid, 1, 'ADMIN');
    if (method === 'updateMember') await member(wid, 2, 'MEMBER', 'SUSPENDED');
    const floz = app.get(FlozService), original = floz[method].bind(floz);
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(floz, method).mockImplementationOnce(async (...args: unknown[]) => {
      entered(); await gate;
      return (original as (...values: unknown[]) => ReturnType<typeof floz.updateMember>)(...args);
    });
    try {
      const mutation = method === 'updateMember'
        ? request(app.getHttpServer()).patch(`${api}/workspaces/${wid}/members/${people[2].id}`).set('Cookie', people[1].cookie).send({ status: 'ACTIVE' })
        : post(`/workspaces/${wid}/members`, 1, { user_id: people[2].id, role: 'MEMBER', status: 'ACTIVE' });
      const pending = mutation.then(response => response);
      await waiting;
      await request(app.getHttpServer()).patch(`${api}/workspaces/${wid}/members/${people[1].id}`).set('Cookie', people[0].cookie).send({ role: 'MEMBER' }).expect(200);
      release();
      expect((await pending).status).toBe(403);
      expect(await state(wid, 2)).toEqual(method === 'updateMember' ? { role: 'MEMBER', status: 'SUSPENDED' } : undefined);
    } finally { release(); spy.mockRestore(); }
  });

  it('serializes concurrent joins and preserves safe retry semantics', async () => {
    const wid = await workspace();
    const code = (await post(`/workspaces/${wid}/join-code`, 0, {}).expect(201)).body.data.join_code;
    const responses = await Promise.all([1, 1].map((person) => post('/workspace-joins', person, { join_code: code })));
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await state(wid, 1)).toEqual({ role: 'MEMBER', status: 'ACTIVE' });
    expect(await sql()`SELECT user_id FROM workspace_memberships WHERE workspace_id=${wid} AND user_id=${people[1].id}`).toHaveLength(1);
    await post('/workspace-joins', 1, { join_code: code }).expect(409);
    expect(await admins(wid)).toBe(1);
  });

  it('accepts each inviter-selected role once under concurrent acceptance', async () => {
    for (const role of Object.keys(roles)) {
      const wid = await workspace(), inv = await invitation(wid, 1, role);
      const responses = await Promise.all([1, 1].map((person) => post('/workspace-invitations/accept', person, { token: inv.token })));
      expect(responses.map((r) => r.status).sort()).toEqual([201, 400]);
      expect(await state(wid, 1)).toEqual({ role, status: 'ACTIVE' });
      expect((await sql()`SELECT status,accepted_by,accepted_at IS NOT NULL AS stamped FROM workspace_invitations WHERE id=${inv.id}`)[0]).toEqual({ status: 'ACCEPTED', accepted_by: people[1].id, stamped: true });
      await post('/workspace-invitations/accept', 1, { token: inv.token }).expect(400);
    }
  });

  it('serializes join versus accept without overwriting the winning role', async () => {
    const wid = await workspace(), inv = await invitation(wid, 1, 'MANAGER');
    const code = (await post(`/workspaces/${wid}/join-code`, 0, {}).expect(201)).body.data.join_code;
    const [join, accept] = await Promise.all([post('/workspace-joins', 1, { join_code: code }), post('/workspace-invitations/accept', 1, { token: inv.token })]);
    expect([join.status, accept.status].sort()).toEqual([201, 409]);
    expect(await state(wid, 1)).toEqual({ role: accept.status === 201 ? 'MANAGER' : 'MEMBER', status: 'ACTIVE' });
    expect((await sql()`SELECT status,accepted_by FROM workspace_invitations WHERE id=${inv.id}`)[0]).toEqual({ status: accept.status === 201 ? 'ACCEPTED' : 'PENDING', accepted_by: accept.status === 201 ? people[1].id : null });
    expect(await admins(wid)).toBe(1);
  });

  it('serializes membership administration versus stale acquisition without losing admins', async () => {
    const wid = await workspace();
    await member(wid, 1, 'ADMIN');
    const inv = await invitation(wid, 1);
    const [accept, demote] = await Promise.all([
      post('/workspace-invitations/accept', 1, { token: inv.token }),
      request(app.getHttpServer()).patch(`${api}/workspaces/${wid}/members/${people[0].id}`).set('Cookie', people[1].cookie).send({ role: 'MEMBER' })
    ]);
    expect([accept.status, demote.status]).toEqual([409, 200]);
    expect(await state(wid, 1)).toEqual({ role: 'ADMIN', status: 'ACTIVE' });
    expect(await admins(wid)).toBe(1);
    const last = await request(app.getHttpServer()).patch(`${api}/workspaces/${wid}/members/${people[1].id}`).set('Cookie', people[1].cookie).send({ status: 'REMOVED' }).expect(409);
    expect(last.body.error.code).toBe('LAST_ACTIVE_ADMIN');
    expect(await state(wid, 1)).toEqual({ role: 'ADMIN', status: 'ACTIVE' });
  });

  it('keeps invitation acceptance and admin add atomic when both acquire one user', async () => {
    const wid = await workspace(), inv = await invitation(wid, 1, 'MANAGER');
    const [accept, add] = await Promise.all([
      post('/workspace-invitations/accept', 1, { token: inv.token }),
      post(`/workspaces/${wid}/members`, 0, { user_id: people[1].id, role: 'MEMBER', status: 'ACTIVE' })
    ]);
    expect([accept.status, add.status].sort()).toEqual([201, 409]);
    expect(await state(wid, 1)).toEqual({ role: accept.status === 201 ? 'MANAGER' : 'MEMBER', status: 'ACTIVE' });
    expect((await sql()`SELECT status FROM workspace_invitations WHERE id=${inv.id}`)[0].status).toBe(accept.status === 201 ? 'ACCEPTED' : 'PENDING');
  });

  it('approves once and preserves request state for cross-workspace and unauthorized callers', async () => {
    const wid = await workspace(), other = await workspace();
    const pending = (await sql()`INSERT INTO workspace_join_requests(workspace_id,user_id,status,requested_via) VALUES(${wid},${people[1].id},'PENDING','WORKSPACE_ID') RETURNING id`)[0];
    await post(`/workspaces/${other}/join-requests/${pending.id}/approve`, 0, {}).expect(404);
    await post(`/workspaces/${wid}/join-requests/${pending.id}/approve`, 2, {}).expect(404);
    await member(wid, 2, 'MEMBER');
    await post(`/workspaces/${wid}/join-requests/${pending.id}/approve`, 2, {}).expect(403);
    expect(await state(wid, 1)).toBeUndefined();
    expect((await sql()`SELECT status,reviewed_by FROM workspace_join_requests WHERE id=${pending.id}`)[0]).toEqual({ status: 'PENDING', reviewed_by: null });
    const results = await Promise.all([0, 0].map((p) => post(`/workspaces/${wid}/join-requests/${pending.id}/approve`, p, {})));
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(await state(wid, 1)).toEqual({ role: 'MEMBER', status: 'ACTIVE' });
  });

  it('does not leak invitation data or mutate on invalid ownership, session or verification', async () => {
    const wid = await workspace(), inv = await invitation(wid, 1);
    await post('/workspace-invitations/accept', 2, { token: inv.token }).expect(403);
    const missing = await post('/workspace-invitations/decline', 2, { token: randomBytes(32).toString('hex') }).expect(404);
    const wrong = await post('/workspace-invitations/decline', 2, { token: inv.token }).expect(404);
    expect(wrong.body).toEqual(missing.body);
    for (const action of ['accept', 'decline']) await request(app.getHttpServer()).post(`${api}/workspace-invitations/${action}`).send({ token: inv.token }).expect(401);
    await sql()`UPDATE users SET email_verified=false WHERE id=${people[1].id}`;
    try { await post('/workspace-invitations/accept', 1, { token: inv.token }).expect(403); }
    finally { await sql()`UPDATE users SET email_verified=true WHERE id=${people[1].id}`; }
    expect(await state(wid, 1)).toBeUndefined();
    expect((await sql()`SELECT status,accepted_at,declined_at FROM workspace_invitations WHERE id=${inv.id}`)[0]).toEqual({ status: 'PENDING', accepted_at: null, declined_at: null });
  });

  it('serializes accept versus decline with exactly one terminal outcome', async () => {
    for (let i = 0; i < 4; i++) {
      const wid = await workspace(), inv = await invitation(wid, 1);
      const [accept, decline] = await Promise.all([post('/workspace-invitations/accept', 1, { token: inv.token }), post('/workspace-invitations/decline', 1, { token: inv.token })]);
      expect([accept.status, decline.status].filter((s) => s === 201)).toHaveLength(1);
      expect(accept.status).toBe(accept.status === 201 ? 201 : 400);
      expect(decline.status).toBe(accept.status === 201 ? 404 : 201);
      const persisted = (await sql()`SELECT status,accepted_at IS NOT NULL AS accepted,declined_at IS NOT NULL AS declined FROM workspace_invitations WHERE id=${inv.id}`)[0];
      expect(persisted).toEqual({ status: accept.status === 201 ? 'ACCEPTED' : 'DECLINED', accepted: accept.status === 201, declined: decline.status === 201 });
      expect(Boolean(await state(wid, 1))).toBe(accept.status === 201);
    }
  });

  it('declines only pending unexpired recipient invitations and rejects retries safely', async () => {
    const wid = await workspace(), inv = await invitation(wid, 1);
    await post('/workspace-invitations/decline', 1, { token: inv.token }).expect(201);
    const before = (await sql()`SELECT status,declined_at FROM workspace_invitations WHERE id=${inv.id}`)[0];
    await post('/workspace-invitations/decline', 1, { token: inv.token }).expect(404);
    expect((await sql()`SELECT status,declined_at FROM workspace_invitations WHERE id=${inv.id}`)[0]).toEqual(before);
    for (const status of ['PENDING', 'REVOKED', 'EXPIRED']) {
      const next = await invitation(wid, 2);
      await sql()`UPDATE workspace_invitations SET status=${status},expires_at=NOW()-INTERVAL '1 day' WHERE id=${next.id}`;
      await post('/workspace-invitations/decline', 2, { token: next.token }).expect(404);
      expect((await sql()`SELECT status,declined_at FROM workspace_invitations WHERE id=${next.id}`)[0]).toEqual({ status, declined_at: null });
      await sql()`UPDATE workspace_invitations SET status='EXPIRED' WHERE id=${next.id}`;
    }
  });

  it('stale PENDING HTTP: revoke/create recovers REMOVED; resend does not; ownership, isolation and replay stay safe', async () => {
    await app.listen(0, '127.0.0.1');
    console.log('Recovery HTTP listener', JSON.stringify(app.getHttpServer().address()));
    const mailbox = new emailAdapters.InMemoryEmailAdapter();
    const adapter = vi.spyOn(emailAdapters, 'createEmailAdapter').mockReturnValue(mailbox);
    try {
      const wid = await workspace(), other = await workspace();
      await member(wid, 2, 'MEMBER');
      const create = () => post(`/workspaces/${wid}/invitations`, 0, { email: people[1].email, role: 'MANAGER' });
      const stale = (await create().expect(201)).body.data;
      await post(`/workspaces/${wid}/members`, 0, { user_id: people[1].id, role: 'ADMIN', status: 'INVITED' }).expect(201);
      await request(app.getHttpServer()).patch(`${api}/workspaces/${wid}/members/${people[1].id}`).set('Cookie', people[0].cookie).send({ status: 'REMOVED' }).expect(200);
      const snapshot = async () => ({ member: await state(wid, 1), invitations: await sql()`SELECT id,status,token_hash,created_at,accepted_by,accepted_at,revoked_at FROM workspace_invitations WHERE workspace_id=${wid} ORDER BY id`, admins: await admins(wid) });
      const before = await snapshot();
      await post('/workspace-invitations/accept', 1, { token: stale.token }).expect(409);
      const duplicate = await create().expect(409);
      console.log('stale PENDING duplicate HTTP', JSON.stringify({ http: duplicate.status, code: duplicate.body.error.code }));
      await post(`/workspaces/${wid}/invitations`, 2, { email: people[1].email, role: 'ADMIN' }).expect(403);
      await post(`/workspaces/${wid}/invitations`, 3, { email: people[1].email, role: 'ADMIN' }).expect(404);
      for (const action of ['resend', 'revoke']) {
        await post(`/workspaces/${other}/invitations/${stale.invitation.id}/${action}`, 0, {}).expect(404);
        await post(`/workspaces/${wid}/invitations/${stale.invitation.id}/${action}`, 2, {}).expect(403);
        await post(`/workspaces/${wid}/invitations/${stale.invitation.id}/${action}`, 3, {}).expect(404);
      }
      expect(await snapshot()).toEqual(before);
      await post(`/workspaces/${wid}/invitations/${stale.invitation.id}/resend`, 0, {}).expect(201);
      const rotated = new URL(mailbox.sent.at(-1)!.text!.match(/https?:\/\/\S+/)![0]).searchParams.get('token');
      expect(rotated).toBeTruthy();
      expect(rotated).not.toBe(stale.token);
      expect((await sql()`SELECT created_at FROM workspace_invitations WHERE id=${stale.invitation.id}`)[0].created_at).toEqual(before.invitations[0].created_at);
      await post('/workspace-invitations/accept', 1, { token: stale.token }).expect(404);
      await post('/workspace-invitations/accept', 1, { token: rotated }).expect(409);
      expect(await state(wid, 1)).toEqual({ role: 'ADMIN', status: 'REMOVED' });
      await post(`/workspaces/${wid}/invitations/${stale.invitation.id}/revoke`, 0, {}).expect(201);
      await post('/workspace-invitations/accept', 1, { token: rotated }).expect(400);
      await post(`/workspaces/${wid}/invitations/${stale.invitation.id}/revoke`, 0, {}).expect(404);
      const fresh = (await create().expect(201)).body.data;
      expect(fresh.invitation.id).not.toBe(stale.invitation.id);
      expect((await sql()`SELECT i.created_at > m.updated_at AS fresh FROM workspace_invitations i JOIN workspace_memberships m ON m.workspace_id=i.workspace_id WHERE i.id=${fresh.invitation.id} AND m.user_id=${people[1].id}`)[0].fresh).toBe(true);
      const pending = await snapshot();
      await post('/workspace-invitations/accept', 2, { token: fresh.token }).expect(403);
      await post('/workspace-invitations/decline', 2, { token: fresh.token }).expect(404);
      expect(await snapshot()).toEqual(pending);
      await post('/workspace-invitations/accept', 1, { token: fresh.token }).expect(201);
      const accepted = await snapshot();
      expect(accepted.member).toEqual({ role: 'MANAGER', status: 'ACTIVE' });
      expect(accepted.admins).toBe(1);
      expect(accepted.invitations.find(i => i.id === stale.invitation.id)?.status).toBe('REVOKED');
      expect(accepted.invitations.find(i => i.id === fresh.invitation.id)).toMatchObject({ status: 'ACCEPTED', accepted_by: people[1].id });
      await post('/workspace-invitations/accept', 1, { token: fresh.token }).expect(400);
      expect(await snapshot()).toEqual(accepted);
      expect(await state(other, 1)).toBeUndefined();
      console.log('stale PENDING HTTP recovery', JSON.stringify({ recovered: true, resendRecovers: false, ownership: true, isolation: true, replay: true, role: accepted.member.role, activeAdmins: accepted.admins }));
    } finally { adapter.mockRestore(); }
  });

  it('stale PENDING HTTP: INVITED role preserved; ACTIVE last admin rejection rolls back', async () => {
    const adapter = vi.spyOn(emailAdapters, 'createEmailAdapter').mockReturnValue(new emailAdapters.InMemoryEmailAdapter());
    try {
      const wid = await workspace();
      const stale = (await post(`/workspaces/${wid}/invitations`, 0, { email: people[1].email, role: 'MEMBER' }).expect(201)).body.data;
      await post(`/workspaces/${wid}/members`, 0, { user_id: people[1].id, role: 'ADMIN', status: 'INVITED' }).expect(201);
      await post(`/workspaces/${wid}/invitations/${stale.invitation.id}/revoke`, 0, {}).expect(201);
      const fresh = (await post(`/workspaces/${wid}/invitations`, 0, { email: people[1].email, role: 'MEMBER' }).expect(201)).body.data;
      await post('/workspace-invitations/accept', 1, { token: fresh.token }).expect(201);
      expect(await state(wid, 1)).toEqual({ role: 'ADMIN', status: 'ACTIVE' });
      await request(app.getHttpServer()).patch(`${api}/workspaces/${wid}/members/${people[0].id}`).set('Cookie', people[1].cookie).send({ status: 'REMOVED' }).expect(200);
      const denied = await request(app.getHttpServer()).patch(`${api}/workspaces/${wid}/members/${people[1].id}`).set('Cookie', people[1].cookie).send({ role: 'MEMBER' }).expect(409);
      expect(denied.body.error.code).toBe('LAST_ACTIVE_ADMIN');
      expect(await state(wid, 1)).toEqual({ role: 'ADMIN', status: 'ACTIVE' });
      expect(await admins(wid)).toBe(1);
      console.log('stale PENDING HTTP role/admin read-back', JSON.stringify({ role: 'ADMIN', status: 'ACTIVE', activeAdmins: 1, lastAdminDenied: true }));
    } finally { adapter.mockRestore(); }
  });

  it('stale PENDING HTTP: failure after membership activation rolls back invitation and membership', async () => {
    const adapter = vi.spyOn(emailAdapters, 'createEmailAdapter').mockReturnValue(new emailAdapters.InMemoryEmailAdapter());
    const wid = await workspace();
    try {
      const stale = (await post(`/workspaces/${wid}/invitations`, 0, { email: people[1].email, role: 'MANAGER' }).expect(201)).body.data;
      await post(`/workspaces/${wid}/members`, 0, { user_id: people[1].id, role: 'MEMBER', status: 'INVITED' }).expect(201);
      await request(app.getHttpServer()).patch(`${api}/workspaces/${wid}/members/${people[1].id}`).set('Cookie', people[0].cookie).send({ status: 'REMOVED' }).expect(200);
      await post(`/workspaces/${wid}/invitations/${stale.invitation.id}/revoke`, 0, {}).expect(201);
      const fresh = (await post(`/workspaces/${wid}/invitations`, 0, { email: people[1].email, role: 'MANAGER' }).expect(201)).body.data;
      const before = (await sql()`SELECT status,accepted_by,accepted_at,updated_at FROM workspace_invitations WHERE id=${fresh.invitation.id}`)[0];
      await sql().unsafe(`CREATE FUNCTION qa_a1_reject_accept() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${fresh.invitation.id}'::uuid AND NEW.status = 'ACCEPTED' THEN RAISE EXCEPTION 'QA_FORCED_ACCEPT_ROLLBACK'; END IF; RETURN NEW; END $$`);
      await sql()`CREATE TRIGGER qa_a1_reject_accept BEFORE UPDATE ON workspace_invitations FOR EACH ROW EXECUTE FUNCTION qa_a1_reject_accept()`;
      try {
        await post('/workspace-invitations/accept', 1, { token: fresh.token }).expect(500);
        expect(await state(wid, 1)).toEqual({ role: 'MEMBER', status: 'REMOVED' });
        expect((await sql()`SELECT status,accepted_by,accepted_at,updated_at FROM workspace_invitations WHERE id=${fresh.invitation.id}`)[0]).toEqual(before);
        expect(await admins(wid)).toBe(1);
      } finally {
        await sql()`DROP TRIGGER qa_a1_reject_accept ON workspace_invitations`;
        await sql()`DROP FUNCTION qa_a1_reject_accept()`;
      }
      await post('/workspace-invitations/accept', 1, { token: fresh.token }).expect(201);
      expect(await state(wid, 1)).toEqual({ role: 'MANAGER', status: 'ACTIVE' });
      console.log('stale PENDING HTTP forced rollback', JSON.stringify({ http: 500, membershipRolledBack: true, invitationRolledBack: true, retryHttp: 201 }));
    } finally { adapter.mockRestore(); }
  });

});
