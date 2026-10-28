import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth';
import { configureApp } from '../src/configure-app';
import request from './test-request.js';
import type { Response } from 'supertest';

// The shared Vitest guard proves disposable PostgreSQL ownership before collection.
describe('R03 authenticated task authorization', () => {
  let app: INestApplication;
  let auth: AuthService;
  const people: { id: string; cookie: string }[] = [];
  const roles: Record<string, string> = {};
  const api = '/api/v1';
  const sql = () => auth.database.sql;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();
    auth = app.get(AuthService);
    for (const code of ['ADMIN', 'MANAGER', 'MEMBER', 'FIELD_WORKER']) {
      roles[code] = (await sql()`INSERT INTO roles(code,name) VALUES(${code},${code}) ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name RETURNING id`)[0].id;
    }
    for (let i = 0; i < 8; i++) {
      const email = `r03-${randomUUID()}@example.com`, password = randomUUID();
      const person = await auth.auth.api.signUpEmail({ body: { email, password, name: `R03 ${i}` } });
      await sql()`UPDATE users SET email_verified=true WHERE id=${person.user.id}`;
      const login = await request(app.getHttpServer()).post(`${api}/auth/login`).send({ email, password }).expect(200);
      people.push({ id: person.user.id, cookie: login.headers['set-cookie'][0].split(';')[0] });
    }
  });
  afterAll(async () => { await app?.close(); });

  async function fixture() {
    const wid = (await sql()`INSERT INTO workspaces(name,slug,created_by) VALUES('R03',${randomUUID()},${people[0].id}) RETURNING id`)[0].id as string;
    for (const [p, role] of ['ADMIN', 'MANAGER', 'MEMBER', 'FIELD_WORKER', 'MEMBER', 'MANAGER', 'MEMBER'].entries()) {
      await sql()`INSERT INTO workspace_memberships(workspace_id,user_id,role_id,status) VALUES(${wid},${people[p].id},${roles[role]},'ACTIVE')`;
    }
    const teams: string[] = [];
    for (const manager of [1, 5]) teams.push((await sql()`INSERT INTO teams(workspace_id,name,manager_user_id) VALUES(${wid},${randomUUID()},${people[manager].id}) RETURNING id`)[0].id);
    for (const [team, members] of [[teams[0], [2, 3]], [teams[1], [4, 5, 6]]] as const) {
      for (const p of members) await sql()`INSERT INTO team_memberships(team_id,user_id) VALUES(${team},${people[p].id})`;
    }
    const statuses = await sql()`SELECT s.id,s.code FROM task_statuses s JOIN workflows w ON w.id=s.workflow_id WHERE w.workspace_id=${wid} AND w.is_default=true AND w.team_id IS NULL`;
    const status = (code: string) => statuses.find(s => s.code === code)!.id as string;
    return { wid, teams, status };
  }
  function get(wid: string, path: string, p: number) { return request(app.getHttpServer()).get(`${api}/workspaces/${wid}${path}`).set('Cookie', people[p].cookie); }
  function post(wid: string, path: string, p: number, body: object) { return request(app.getHttpServer()).post(`${api}/workspaces/${wid}${path}`).set('Cookie', people[p].cookie).send(body); }
  function patch(wid: string, path: string, p: number, body: object) { return request(app.getHttpServer()).patch(`${api}/workspaces/${wid}${path}`).set('Cookie', people[p].cookie).send(body); }
  async function create(wid: string, p: number, body: object = {}) { return (await post(wid, '/tasks', p, { title: 'R03 task', ...body }).expect(201)).body.data; }
  async function snapshot(id: string) {
    return {
      task: (await sql()`SELECT * FROM tasks WHERE id=${id}`)[0],
      assignees: await sql()`SELECT * FROM task_assignees WHERE task_id=${id} ORDER BY user_id`,
      history: await sql()`SELECT * FROM task_history WHERE task_id=${id} ORDER BY id`,
      outbox: await sql()`SELECT * FROM outbox_events WHERE payload->>'task_id'=${id} ORDER BY id`
    };
  }

  it('assignee status rights never grant detail editing; denied edits leave task/history/outbox unchanged', async () => {
    const { wid, teams, status } = await fixture();
    const task = await create(wid, 0, { team_id: teams[0], assignees: [{ user_id: people[2].id, is_primary: true }, { user_id: people[3].id }] });
    for (const p of [2, 3]) {
      const before = await snapshot(task.id);
      await patch(wid, `/tasks/${task.id}`, p, { version: before.task.version, title: 'Escalated' }).expect(403);
      expect(await snapshot(task.id)).toEqual(before);
    }
    let version = task.version;
    for (const [p, code] of [[2, 'IN_PROGRESS'], [3, 'DONE']] as const) {
      await post(wid, `/tasks/${task.id}/transitions`, p, { version, to_status_id: status(code) }).expect(201);
      version++;
    }
    expect((await snapshot(task.id)).task.completed_at).not.toBeNull();
  });

  it('filters all read projections before pagination; secondary assignment grants no team-wide access', async () => {
    const { wid, teams } = await fixture();
    const dates = { start_at: '2026-10-01T08:00:00Z', due_at: '2026-10-02T08:00:00Z' };
    const joined = await create(wid, 0, { team_id: teams[0], ...dates });
    const hidden = await create(wid, 0, { team_id: teams[1], ...dates });
    const assigned = await create(wid, 0, { team_id: teams[1], ...dates, assignees: [{ user_id: people[4].id, is_primary: true }, { user_id: people[2].id }, { user_id: people[3].id }] });
    for (const [p, visible] of [[0, [joined.id, hidden.id, assigned.id]], [1, [joined.id]], [2, [joined.id, assigned.id]], [3, [assigned.id]]] as const) {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const response: Response = await get(wid, `/tasks?limit=1${cursor ? `&cursor=${cursor}` : ''}`, p).expect(200);
        ids.push(...response.body.data.map((t: { id: string }) => t.id));
        cursor = response.body.meta.pagination.next_cursor;
      } while (cursor);
      expect(ids.sort()).toEqual([...visible].sort());
      const calendar = await get(wid, '/calendar/tasks?from=2026-10-01T00:00:00Z&to=2026-10-03T00:00:00Z', p).expect(200);
      expect(calendar.body.data.map((t: { id: string }) => t.id).sort()).toEqual([...visible].sort());
      const kanban = await get(wid, '/kanban', p).expect(200);
      expect(kanban.body.data.columns.flatMap((c: { cards: { id: string }[] }) => c.cards.map(t => t.id)).sort()).toEqual([...visible].sort());
    }
    for (const suffix of ['', '/history', '/available-transitions']) {
      await get(wid, `/tasks/${hidden.id}${suffix}`, 2).expect(404);
      await get(wid, `/tasks/${joined.id}${suffix}`, 3).expect(404);
    }
    await patch(wid, `/tasks/${assigned.id}`, 2, { version: 1, title: 'No detail grant' }).expect(403);
  });

  it('enforces creator, managed/joined team, personal and Field Worker mutation rights', async () => {
    const { wid, teams, status } = await fixture();
    const own = await create(wid, 2, { team_id: teams[0] });
    await patch(wid, `/tasks/${own.id}`, 2, { version: 1, title: 'Creator edit' }).expect(200);
    await patch(wid, `/tasks/${own.id}`, 1, { version: 2, title: 'Managed edit' }).expect(200);
    await post(wid, `/tasks/${own.id}/assignments`, 2, { version: 3, assignees: [{ user_id: people[3].id }] }).expect(201);
    const personal = await create(wid, 2);
    await get(wid, `/tasks/${personal.id}`, 1).expect(404);
    await post(wid, `/tasks/${personal.id}/assignments`, 2, { version: 1, assignees: [{ user_id: people[3].id }] }).expect(403);
    await post(wid, '/tasks', 2, { title: 'Cross-team', team_id: teams[1] }).expect(403);
    await post(wid, '/tasks', 3, { title: 'Forbidden' }).expect(403);
    await post(wid, '/tasks', 2, { title: 'Bypass workflow', status_id: status('DONE') }).expect(422);
    const joined = await create(wid, 0, { team_id: teams[0] });
    await post(wid, `/tasks/${joined.id}/transitions`, 2, { version: 1, to_status_id: status('IN_PROGRESS') }).expect(403);
    await sql()`INSERT INTO team_memberships(team_id,user_id) VALUES(${teams[0]},${people[5].id})`;
    await get(wid, `/tasks/${joined.id}`, 5).expect(200);
    await patch(wid, `/tasks/${joined.id}`, 5, { version: 1, title: 'Joined is not managed' }).expect(403);
    const managerOwn = await create(wid, 5, { team_id: teams[0] });
    await post(wid, `/tasks/${managerOwn.id}/assignments`, 5, { version: 1, assignees: [{ user_id: people[2].id }] }).expect(201);
    for (const p of [2, 3, 5]) await request(app.getHttpServer()).delete(`${api}/workspaces/${wid}/tasks/${own.id}?version=4`).set('Cookie', people[p].cookie).expect(403);
    await request(app.getHttpServer()).delete(`${api}/workspaces/${wid}/tasks/${own.id}?version=4`).set('Cookie', people[1].cookie).expect(204);
    await get(wid, `/tasks/${own.id}`, 0).expect(404);
    await patch(wid, `/tasks/${own.id}`, 0, { version: 4, title: 'Deleted' }).expect(404);
  });

  it('rejects combined payload escalation, invalid targets and stale versions without partial writes', async () => {
    const { wid, teams, status } = await fixture();
    const task = await create(wid, 2, { team_id: teams[0], assignees: [{ user_id: people[3].id }] });
    const before = await snapshot(task.id);
    await post(wid, `/tasks/${task.id}/transitions`, 3, { version: 1, to_status_id: status('IN_PROGRESS'), title: 'Escalated', assignees: [] }).expect(400);
    await patch(wid, `/tasks/${task.id}`, 2, { version: 1, title: 'Escalated', team_id: teams[1] }).expect(400);
    await post(wid, `/tasks/${task.id}/assignments`, 2, { version: 1, assignees: [{ user_id: people[7].id }] }).expect(422);
    await post(wid, `/tasks/${task.id}/assignments`, 2, { version: 1, assignees: [{ user_id: people[3].id }, { user_id: people[4].id }] }).expect(403);
    await post(wid, `/tasks/${task.id}/transitions`, 3, { version: 1, to_status_id: randomUUID() }).expect(422);
    expect(await snapshot(task.id)).toEqual(before);
    const results = await Promise.all(['First', 'Second'].map(title => patch(wid, `/tasks/${task.id}`, 2, { version: 1, title })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const after = await snapshot(task.id);
    expect(after.task.version).toBe(2);
    expect(after.history.length).toBe(before.history.length + 1);
    expect(after.assignees).toEqual(before.assignees);
    await patch(wid, `/tasks/${task.id}`, 3, { version: 1, title: 'Stale unauthorized' }).expect(403);
    expect(await snapshot(task.id)).toEqual(after);
  });

  it('archived teams are read-only for non-admin; revocation and workspace boundaries fail closed', async () => {
    const { wid, teams, status } = await fixture();
    const task = await create(wid, 2, { team_id: teams[0], assignees: [{ user_id: people[3].id }] });
    await sql()`UPDATE teams SET is_active=false WHERE id=${teams[0]}`;
    for (const p of [1, 2, 3]) {
      await get(wid, `/tasks/${task.id}`, p).expect(200);
      await post(wid, `/tasks/${task.id}/transitions`, p, { version: 1, to_status_id: status('IN_PROGRESS') }).expect(403);
      await patch(wid, `/tasks/${task.id}`, p, { version: 1, title: 'Archived' }).expect(403);
    }
    await patch(wid, `/tasks/${task.id}`, 0, { version: 1, title: 'Admin archived edit' }).expect(200);
    await post(wid, `/tasks/${task.id}/assignments`, 0, { version: 2, assignees: [{ user_id: people[4].id }] }).expect(201);
    await sql()`UPDATE workspace_memberships SET status='SUSPENDED' WHERE workspace_id=${wid} AND user_id=${people[2].id}`;
    await get(wid, `/tasks/${task.id}`, 2).expect(404);
    await patch(wid, `/tasks/${task.id}`, 2, { version: 3, title: 'Revoked creator' }).expect(404);
    await get(wid, `/tasks/${task.id}`, 7).expect(404);
    const other = await fixture();
    await get(other.wid, `/tasks/${task.id}`, 0).expect(404);
    await patch(other.wid, `/tasks/${task.id}`, 0, { version: 3, title: 'Cross workspace' }).expect(404);
    await request(app.getHttpServer()).get(`${api}/workspaces/${wid}/tasks/${task.id}`).expect(401);
  });
});
