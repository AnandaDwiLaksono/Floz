import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth';
import { configureApp } from '../src/configure-app';
import request from './test-request.js';

// Database vitest.config.mts rejects any unowned, non-disposable database before collection.
describe('R03 recurrence and linked collaboration', () => {
  let app: INestApplication;
  let auth: AuthService;
  const people: { id: string; cookie: string }[] = [];
  const roles: Record<string, string> = {};
  const sql = () => auth.database.sql;
  const api = '/api/v1';
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init(); auth = app.get(AuthService);
    for (const code of ['ADMIN', 'MANAGER', 'MEMBER', 'FIELD_WORKER']) roles[code] = (await sql()`INSERT INTO roles(code,name) VALUES(${code},${code}) ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name RETURNING id`)[0].id;
    for (let i = 0; i < 5; i++) {
      const email = `r03-linked-${randomUUID()}@example.com`, password = randomUUID();
      const user = await auth.auth.api.signUpEmail({ body: { email, password, name: `Linked ${i}` } });
      await sql()`UPDATE users SET email_verified=true WHERE id=${user.user.id}`;
      const login = await request(app.getHttpServer()).post(`${api}/auth/login`).send({ email, password }).expect(200);
      people.push({ id: user.user.id, cookie: login.headers['set-cookie'][0].split(';')[0] });
    }
  });
  afterAll(async () => { await app?.close(); });
  function req(wid: string) { return `${api}/workspaces/${wid}`; }
  function get(wid: string, p: number, path: string) { return request(app.getHttpServer()).get(req(wid) + path).set('Cookie', people[p].cookie); }
  function post(wid: string, p: number, path: string, body: object) { return request(app.getHttpServer()).post(req(wid) + path).set('Cookie', people[p].cookie).send(body); }
  function patch(wid: string, p: number, path: string, body: object) { return request(app.getHttpServer()).patch(req(wid) + path).set('Cookie', people[p].cookie).send(body); }
  async function fixture() {
    const wid = (await sql()`INSERT INTO workspaces(name,slug,created_by) VALUES('Linked',${randomUUID()},${people[0].id}) RETURNING id`)[0].id as string;
    for (const [p, role] of ['ADMIN', 'MEMBER', 'FIELD_WORKER', 'MEMBER', 'MEMBER'].entries()) await sql()`INSERT INTO workspace_memberships(workspace_id,user_id,role_id,status) VALUES(${wid},${people[p].id},${roles[role]},'ACTIVE')`;
    const team = (await sql()`INSERT INTO teams(workspace_id,name) VALUES(${wid},'Linked') RETURNING id`)[0].id as string;
    for (const p of [1, 3]) await sql()`INSERT INTO team_memberships(team_id,user_id) VALUES(${team},${people[p].id})`;
    return { wid, team };
  }
  it('rejects recurrence creation by worker and scoped member, including replay after role revocation', async () => {
    const { wid, team } = await fixture();
    const input = { name: 'Recurring', frequency: 'DAILY', interval_value: 1, timezone: 'UTC', start_at: '2027-01-01T09:00:00.000Z', title: 'Recurring task', team_id: team, assignee_ids: [people[1].id] };
    const create = (p: number, key: string, body: object = input) => post(wid, p, '/recurring-tasks', body).set('Idempotency-Key', key);
    await create(2, randomUUID()).expect(403);
    await create(4, randomUUID()).expect(403);
    const key = randomUUID();
    const created = await create(1, key).expect(201);
    await sql()`UPDATE workspace_memberships SET role_id=${roles.FIELD_WORKER} WHERE workspace_id=${wid} AND user_id=${people[1].id}`;
    await create(1, key).expect(403);
    expect((await sql()`SELECT COUNT(*)::int AS n FROM recurrence_rules WHERE workspace_id=${wid}`)[0].n).toBe(1);
    expect(created.body.data.first_occurrence.id).toBeTruthy();
  });
  it('filters rule visibility; only creator with assign grant or admin may update/stop; archived team is read-only', async () => {
    const { wid, team } = await fixture();
    const input = { name: 'Recurring', frequency: 'DAILY', interval_value: 1, timezone: 'UTC', start_at: '2027-01-01T09:00:00.000Z', title: 'Recurring task', team_id: team, assignee_ids: [people[1].id] };
    const row = (await post(wid, 0, '/recurring-tasks', input).set('Idempotency-Key', randomUUID()).expect(201)).body.data;
    await get(wid, 4, `/recurrence-rules/${row.id}`).expect(404);
    expect((await get(wid, 4, '/recurrence-rules').expect(200)).body.data).toHaveLength(0);
    await get(wid, 1, `/recurrence-rules/${row.id}`).expect(200);
    await patch(wid, 1, `/recurrence-rules/${row.id}`, { name: 'Hijack' }).expect(403);
    await post(wid, 1, `/recurrence-rules/${row.id}/stop`, {}).expect(403);
    await sql()`UPDATE teams SET is_active=false WHERE id=${team}`;
    await patch(wid, 1, `/recurrence-rules/${row.id}`, { name: 'Archived' }).expect(403);
    await patch(wid, 0, `/recurrence-rules/${row.id}`, { name: 'Admin update' }).expect(200);
  });
  it('linked comments and approvals follow task visibility, including personal tasks and archived write denial', async () => {
    const { wid, team } = await fixture();
    const task = (await post(wid, 0, '/tasks', { title: 'Linked task', team_id: team }).expect(201)).body.data;
    await sql()`INSERT INTO task_assignees(task_id,user_id,is_primary,assigned_by) VALUES(${task.id},${people[2].id},true,${people[0].id})`;
    await get(wid, 4, `/tasks/${task.id}/comments`).expect(404);
    await get(wid, 2, `/tasks/${task.id}/comments`).expect(200);
    await post(wid, 4, `/tasks/${task.id}/comments`, { content: 'Hidden' }).expect(404);
    const approval = (await post(wid, 0, '/approval-requests', { title: 'Review', task_id: task.id, approver_user_id: people[1].id }).expect(201)).body.data;
    expect((await get(wid, 4, `/approval-requests/${approval.id}`).expect(403)).body).toBeTruthy();
    await sql()`UPDATE teams SET is_active=false WHERE id=${team}`;
    await post(wid, 2, `/tasks/${task.id}/comments`, { content: 'Archived' }).expect(403);
    await get(wid, 2, `/tasks/${task.id}/comments`).expect(200);
    await post(wid, 1, '/approval-requests', { title: 'Archived review', task_id: task.id, approver_user_id: people[0].id }).expect(403);
  });
  it('authorizes the template after the first occurrence is deleted or moved outside template scope', async () => {
    const { wid, team } = await fixture();
    const input = { name: 'Template scope', frequency: 'DAILY', interval_value: 1, timezone: 'UTC', start_at: '2027-01-01T09:00:00.000Z', title: 'Template task', team_id: team };
    const row = (await post(wid, 1, '/recurring-tasks', input).set('Idempotency-Key', randomUUID()).expect(201)).body.data;
    await sql()`UPDATE tasks SET deleted_at=NOW() WHERE id=${row.first_occurrence.id}`;
    await patch(wid, 1, `/recurrence-rules/${row.id}`, { name: 'Still authorized' }).expect(200);
    await post(wid, 1, `/recurrence-rules/${row.id}/stop`, {}).expect(200);
    expect((await sql()`SELECT deleted_at FROM tasks WHERE id=${row.first_occurrence.id}`)[0].deleted_at).not.toBeNull();
  });
  it('rejects template mutation after creator loses team authorization despite historical ownership', async () => {
    const { wid, team } = await fixture();
    const input = { name: 'Revoked template', frequency: 'DAILY', interval_value: 1, timezone: 'UTC', start_at: '2027-01-01T09:00:00.000Z', title: 'Revoked task', team_id: team };
    const row = (await post(wid, 1, '/recurring-tasks', input).set('Idempotency-Key', randomUUID()).expect(201)).body.data;
    await sql()`UPDATE team_memberships SET left_at=NOW() WHERE team_id=${team} AND user_id=${people[1].id}`;
    const before = await sql()`SELECT * FROM recurrence_rules WHERE id=${row.id}`;
    await patch(wid, 1, `/recurrence-rules/${row.id}`, { name: 'Forbidden' }).expect(403);
    expect(await sql()`SELECT * FROM recurrence_rules WHERE id=${row.id}`).toEqual(before);
  });
  it('serializes concurrent idempotent creates and rejects schedule-only updates of invalid templates', async () => {
    const { wid, team } = await fixture();
    const workflow = (await sql()`SELECT id FROM workflows WHERE workspace_id=${wid} AND is_default`)[0].id;
    const input = { name: 'Concurrent', frequency: 'DAILY', interval_value: 1, timezone: 'UTC', start_at: '2027-01-01T09:00:00.000Z', title: 'One occurrence', team_id: team, workflow_id: workflow };
    const key = randomUUID();
    const results = await Promise.all([0, 1].map(() => post(wid, 0, '/recurring-tasks', input).set('Idempotency-Key', key)));
    expect(results.map(r => r.status)).toEqual([201, 201]);
    expect(results[0].body.data.id).toBe(results[1].body.data.id);
    expect((await sql()`SELECT COUNT(*)::int AS n FROM recurrence_rules WHERE workspace_id=${wid}`)[0].n).toBe(1);
    expect((await sql()`SELECT COUNT(*)::int AS n FROM tasks WHERE workspace_id=${wid}`)[0].n).toBe(1);
    const id = results[0].body.data.id;
    await sql()`UPDATE workflows SET is_active=false WHERE id=${workflow}`;
    const before = await sql()`SELECT * FROM recurrence_rules WHERE id=${id}`;
    await patch(wid, 0, `/recurrence-rules/${id}`, { name: 'Invalid template' }).expect(422);
    expect(await sql()`SELECT * FROM recurrence_rules WHERE id=${id}`).toEqual(before);
  });
  async function recurrenceSnapshot(wid: string, id: string) {
    return {
      rule: await sql()`SELECT * FROM recurrence_rules WHERE id=${id}`,
      tasks: await sql()`SELECT * FROM tasks WHERE workspace_id=${wid} ORDER BY id`,
      assignees: await sql()`SELECT a.* FROM task_assignees a JOIN tasks t ON t.id=a.task_id WHERE t.workspace_id=${wid} ORDER BY a.task_id,a.user_id`,
      history: await sql()`SELECT h.* FROM task_history h JOIN tasks t ON t.id=h.task_id WHERE t.workspace_id=${wid} ORDER BY h.id`,
      occurrences: await sql()`SELECT * FROM recurrence_occurrences WHERE recurrence_rule_id=${id} ORDER BY id`,
      outbox: await sql()`SELECT * FROM outbox_events WHERE workspace_id=${wid} ORDER BY id`
    };
  }
  async function templateFixture() {
    const { wid, team } = await fixture();
    await sql()`UPDATE workspace_memberships SET role_id=${roles.MANAGER} WHERE workspace_id=${wid} AND user_id=${people[3].id}`;
    await sql()`UPDATE teams SET manager_user_id=${people[3].id} WHERE id=${team}`;
    const statuses = await sql()`SELECT s.id,s.code,s.is_initial,w.id AS workflow_id FROM task_statuses s JOIN workflows w ON w.id=s.workflow_id WHERE w.workspace_id=${wid} AND w.is_default AND w.team_id IS NULL`;
    const initial = statuses.find(s => s.is_initial)!;
    const progress = statuses.find(s => s.code === 'IN_PROGRESS')!;
    const input = { name: 'Merged template', frequency: 'DAILY', interval_value: 1, timezone: 'UTC', start_at: '2027-01-01T09:00:00.000Z', title: 'Future occurrence', team_id: team, workflow_id: initial.workflow_id, status_id: initial.id, assignee_ids: [people[1].id], primary_assignee_id: people[1].id };
    const row = (await post(wid, 1, '/recurring-tasks', input).set('Idempotency-Key', randomUUID()).expect(201)).body.data;
    return { wid, team, initial, progress, row, input };
  }
  it('rejects noninitial merged template PATCH with unchanged or changed team atomically for member, manager and admin', async () => {
    const { wid, team, progress, row } = await templateFixture();
    const otherTeam = (await sql()`INSERT INTO teams(workspace_id,name,manager_user_id) VALUES(${wid},'Other authorized',${people[3].id}) RETURNING id`)[0].id;
    await sql()`INSERT INTO team_memberships(team_id,user_id) VALUES(${otherTeam},${people[1].id})`;
    const before = await recurrenceSnapshot(wid, row.id);
    for (const p of [1, 3, 0]) {
      for (const change of [{}, { team_id: team }, { team_id: otherTeam }]) {
        const denied = await patch(wid, p, `/recurrence-rules/${row.id}`, { name: 'Must not persist', status_id: progress.id, ...change }).expect(422);
        expect(denied.body.error.code).toBe('INVALID_TRANSITION');
        expect(await recurrenceSnapshot(wid, row.id)).toEqual(before);
      }
    }
  });
  it('validates stored noninitial status on schedule-only PATCH; valid initial PATCH and occurrence transitions stay separate', async () => {
    const { wid, team, initial, progress, row } = await templateFixture();
    await post(wid, 1, `/tasks/${row.first_occurrence.id}/transitions`, { version: 1, to_status_id: progress.id }).expect(201);
    const history = (await recurrenceSnapshot(wid, row.id)).history;
    await patch(wid, 3, `/recurrence-rules/${row.id}`, { name: 'Valid manager edit', status_id: initial.id, team_id: team }).expect(200);
    await patch(wid, 1, `/recurrence-rules/${row.id}`, { title: 'Valid creator edit' }).expect(200);
    expect((await recurrenceSnapshot(wid, row.id)).history).toEqual(history);
    expect((await get(wid, 1, `/tasks/${row.first_occurrence.id}`).expect(200)).body.data.status_id).toBe(progress.id);
    await sql()`UPDATE recurrence_rules SET template_snapshot=jsonb_set(template_snapshot,'{status_id}',${JSON.stringify(progress.id)}::jsonb) WHERE id=${row.id}`;
    const before = await recurrenceSnapshot(wid, row.id);
    await patch(wid, 1, `/recurrence-rules/${row.id}`, { interval_value: 2 }).expect(422);
    expect(await recurrenceSnapshot(wid, row.id)).toEqual(before);
    await post(wid, 1, `/recurrence-rules/${row.id}/stop`, {}).expect(200);
  });
  it('accepts authorized initial team changes and preserves the admin-created noninitial exception', async () => {
    const { wid, initial, progress, row, input } = await templateFixture();
    const team = (await sql()`INSERT INTO teams(workspace_id,name,manager_user_id) VALUES(${wid},'New managed',${people[3].id}) RETURNING id`)[0].id;
    await sql()`INSERT INTO team_memberships(team_id,user_id) VALUES(${team},${people[1].id})`;
    const before = await recurrenceSnapshot(wid, row.id);
    await patch(wid, 3, `/recurrence-rules/${row.id}`, { team_id: team, status_id: initial.id }).expect(200);
    const after = await recurrenceSnapshot(wid, row.id);
    expect(after.rule[0].template_snapshot.team_id).toBe(team);
    expect(after.tasks).toEqual(before.tasks);
    expect(after.history).toEqual(before.history);
    const admin = (await post(wid, 0, '/recurring-tasks', input).set('Idempotency-Key', randomUUID()).expect(201)).body.data;
    await patch(wid, 0, `/recurrence-rules/${admin.id}`, { status_id: progress.id }).expect(200);
    expect((await get(wid, 0, `/recurrence-rules/${admin.id}`).expect(200)).body.data.template_snapshot.status_id).toBe(progress.id);
    const snapshot = await recurrenceSnapshot(wid, admin.id);
    await patch(wid, 3, `/recurrence-rules/${admin.id}`, { name: 'Nonadmin actor still constrained' }).expect(422);
    expect(await recurrenceSnapshot(wid, admin.id)).toEqual(snapshot);
  });
  it('rejects merged template PATCH for revoked creator, unauthorized actor, archived team and foreign references without deactivation', async () => {
    const { wid, team, row } = await templateFixture();
    const denied = async (p: number, body: object, status: number) => {
      const before = await recurrenceSnapshot(wid, row.id);
      await patch(wid, p, `/recurrence-rules/${row.id}`, body).expect(status);
      expect(await recurrenceSnapshot(wid, row.id)).toEqual(before);
      expect(before.rule[0].is_active).toBe(true);
    };
    await denied(4, { name: 'Hidden actor' }, 404);
    await denied(2, { name: 'Worker actor' }, 404);
    const foreign = await fixture();
    await denied(0, { team_id: foreign.team }, 403);
    await denied(0, { assignee_ids: [randomUUID()], primary_assignee_id: null }, 422);
    await denied(0, { assignee_ids: [people[4].id], primary_assignee_id: null }, 403);
    const before = await recurrenceSnapshot(wid, row.id);
    await patch(foreign.wid, 0, `/recurrence-rules/${row.id}`, { name: 'Wrong workspace' }).expect(404);
    expect(await recurrenceSnapshot(wid, row.id)).toEqual(before);
    await sql()`UPDATE team_memberships SET left_at=NOW() WHERE team_id=${team} AND user_id=${people[1].id}`;
    await denied(3, { name: 'Revoked creator' }, 403);
    await denied(0, { name: 'Admin cannot repair by bypass' }, 403);
    await sql()`UPDATE team_memberships SET left_at=NULL WHERE team_id=${team} AND user_id=${people[1].id}`;
    await sql()`UPDATE workspace_memberships SET role_id=${roles.FIELD_WORKER} WHERE workspace_id=${wid} AND user_id=${people[1].id}`;
    await denied(3, { name: 'Creator cannot create' }, 403);
    await sql()`UPDATE workspace_memberships SET role_id=${roles.MEMBER} WHERE workspace_id=${wid} AND user_id=${people[1].id}`;
    await sql()`UPDATE workspace_memberships SET status='SUSPENDED' WHERE workspace_id=${wid} AND user_id=${people[1].id}`;
    await denied(3, { name: 'Suspended creator' }, 404);
    await sql()`UPDATE workspace_memberships SET status='ACTIVE' WHERE workspace_id=${wid} AND user_id=${people[1].id}`;
    await sql()`UPDATE users SET is_active=false WHERE id=${people[1].id}`;
    await denied(3, { name: 'Inactive creator' }, 404);
    await sql()`UPDATE users SET is_active=true WHERE id=${people[1].id}`;
    await sql()`UPDATE workspaces SET is_active=false WHERE id=${wid}`;
    await denied(0, { name: 'Inactive workspace' }, 404);
    await sql()`UPDATE workspaces SET is_active=true WHERE id=${wid}`;
    await sql()`UPDATE teams SET is_active=false WHERE id=${team}`;
    await denied(1, { name: 'Archived' }, 403);
    await denied(3, { name: 'Archived manager' }, 403);
  });
});
