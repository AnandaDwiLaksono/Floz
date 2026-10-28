import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth';
import { ErrorFilter } from '../src/error.filter';
import request from './test-request.js';

describe('Phase 13.2 API contract remediation', () => {
  let app: INestApplication;
  let auth: AuthService;
  let cookie: string;
  let workspaceId: string;
  const base = () => `/api/v1/workspaces/${workspaceId}`;
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new ErrorFilter());
    await app.init();
    auth = app.get(AuthService);
    const email = `contract-${randomUUID()}@example.com`;
    const password = randomUUID();
    const admin = await auth.auth.api.signUpEmail({ body: { email, password, name: 'Contract Admin' } });
    const login = await request(app.getHttpServer()).post('/api/v1/auth/login').send({ email, password }).expect(200);
    cookie = login.headers['set-cookie'][0].split(';')[0];
    const sql = auth.database.sql;
    const role = (await sql`INSERT INTO roles(code,name) VALUES('ADMIN','Admin') ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name RETURNING id`)[0];
    workspaceId = (await sql`INSERT INTO workspaces(name,slug,created_by) VALUES('Contract QA',${randomUUID()},${admin.user.id}) RETURNING id`)[0].id;
    await sql`INSERT INTO workspace_memberships(workspace_id,user_id,role_id,status) VALUES(${workspaceId},${admin.user.id},${role.id},'ACTIVE')`;
  });

  afterAll(async () => { await app?.close(); });

  it('rejects malformed task IDs across reads and mutations before querying tasks', async () => {
    const expected = { error: { code: 'VALIDATION_ERROR', message: 'One or more fields are invalid.', details: [] } };
    for (const id of ['undefined', 'not-a-uuid', '00000000-0000-4000-8000-00000000000g']) {
      const url = `${base()}/tasks/${id}`;
      const requests = [
        () => request(app.getHttpServer()).get(url),
        () => request(app.getHttpServer()).patch(url).send({ version: 1, title: 'Invalid' }),
        () => request(app.getHttpServer()).post(`${url}/assignments`).send({ version: 1, assignees: [] }),
        () => request(app.getHttpServer()).post(`${url}/transitions`).send({ version: 1, to_status_id: randomUUID() }),
        () => request(app.getHttpServer()).delete(`${url}?version=1`),
        () => request(app.getHttpServer()).get(`${url}/available-transitions`),
        () => request(app.getHttpServer()).get(`${url}/history`)
      ];
      for (const req of requests) expect((await req().set('Cookie', cookie).expect(400)).body).toEqual(expected);
    }
    const created = await request(app.getHttpServer()).post(`${base()}/tasks`).set('Cookie', cookie).send({ title: 'Valid ID control' }).expect(201);
    const url = `${base()}/tasks/${created.body.data.id}`;
    const valid = await request(app.getHttpServer()).get(url).set('Cookie', cookie).expect(200);
    expect(valid.body.data.id).toBe(created.body.data.id);
    const missing = await request(app.getHttpServer()).get(`${base()}/tasks/${randomUUID()}`).set('Cookie', cookie).expect(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
    await request(app.getHttpServer()).get(url).expect(401);
    const sql = auth.database.sql;
    const userId = (await sql`SELECT creator_id FROM tasks WHERE id=${created.body.data.id}`)[0].creator_id;
    const other = (await sql`INSERT INTO workspaces(name,slug,created_by) VALUES('Other QA',${randomUUID()},${userId}) RETURNING id`)[0].id;
    const roleId = (await sql`SELECT id FROM roles WHERE code='ADMIN'`)[0].id;
    await sql`INSERT INTO workspace_memberships(workspace_id,user_id,role_id,status) VALUES(${other},${userId},${roleId},'ACTIVE')`;
    const cross = await request(app.getHttpServer()).get(`/api/v1/workspaces/${other}/tasks/${created.body.data.id}`).set('Cookie', cookie).expect(404);
    expect(cross.body.error.code).toBe('NOT_FOUND');
    const fieldRole = (await sql`INSERT INTO roles(code,name) VALUES('FIELD_WORKER','Field Worker') ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name RETURNING id`)[0].id;
    await sql`UPDATE workspace_memberships SET role_id=${fieldRole} WHERE workspace_id=${workspaceId} AND user_id=${userId}`;
    try {
      await sql`INSERT INTO task_assignees(task_id,user_id,assigned_by) VALUES(${created.body.data.id},${userId},${userId})`;
      const denied = await request(app.getHttpServer()).post(`${url}/assignments`).set('Cookie', cookie).send({ version: 1, assignees: [] }).expect(403);
      expect(denied.body.error.code).toBe('FORBIDDEN');
    } finally { await sql`UPDATE workspace_memberships SET role_id=${roleId} WHERE workspace_id=${workspaceId} AND user_id=${userId}`; }
    expect((await sql`SELECT title,version FROM tasks WHERE id=${created.body.data.id}`)[0]).toEqual({ title: 'Valid ID control', version: 1 });
  });

  it('maps sequential and racing duplicate teams to a safe canonical conflict without extra rows', async () => {
    const create = (name: string) => request(app.getHttpServer()).post(`${base()}/teams`).set('Cookie', cookie).send({ name });
    const name = `Duplicate ${randomUUID()}`;
    const first = await create(name).expect(201);
    const conflict = await create(name).expect(409);
    const expected = { error: { code: 'DUPLICATE_RESOURCE', message: 'Resource already exists.', details: [] } };
    expect(conflict.body).toEqual(expected);
    const raceName = `Race ${randomUUID()}`;
    const race = await Promise.all([create(raceName), create(raceName)]);
    expect(race.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(race.find((res) => res.status === 409)!.body).toEqual(expected);
    const sql = auth.database.sql;
    const rows = await sql`SELECT id,name FROM teams WHERE workspace_id=${workspaceId} AND name IN (${name},${raceName}) ORDER BY name`;
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.name === name)!.id).toBe(first.body.data.id);
    const renamed = await request(app.getHttpServer()).patch(`${base()}/teams/${race.find((res) => res.status === 201)!.body.data.id}`)
      .set('Cookie', cookie).send({ name }).expect(409);
    expect(renamed.body).toEqual(expected);
    expect((await sql`SELECT name FROM teams WHERE workspace_id=${workspaceId} AND name=${raceName}`)).toHaveLength(1);
    const readback = await request(app.getHttpServer()).get(`${base()}/teams`).set('Cookie', cookie).expect(200);
    expect(readback.body.data.filter((team: { name: string }) => team.name === name)).toHaveLength(1);
  });

  it('serializes task HTTP timestamps as ISO without shifting instants or losing database precision', async () => {
    const start = '2030-01-02T09:00:00.123+07:00';
    const due = '2030-01-02T10:00:00.987+07:00';
    const created = await request(app.getHttpServer()).post(`${base()}/tasks`).set('Cookie', cookie)
      .send({ title: 'Timestamp contract', start_at: start, due_at: due }).expect(201);
    const id = created.body.data.id;
    const assertTask = (task: Record<string, string | null>) => {
      for (const key of ['start_at', 'due_at', 'created_at', 'updated_at']) expect(task[key], key).toMatch(iso);
      expect(Date.parse(task.start_at!)).toBe(Date.parse(start));
      expect(Date.parse(task.due_at!)).toBe(Date.parse(due));
      expect(task.completed_at).toBeNull();
      expect(task.deleted_at).toBeNull();
    };
    assertTask(created.body.data);
    const sql = auth.database.sql;
    await sql`UPDATE tasks SET created_at='2030-01-01T00:00:00.123456Z',updated_at='2030-01-01T00:00:00.654321Z' WHERE id=${id}`;
    const detail = await request(app.getHttpServer()).get(`${base()}/tasks/${id}`).set('Cookie', cookie).expect(200);
    assertTask(detail.body.data);
    expect(detail.body.data.created_at).toContain('.123456');
    expect(detail.body.data.updated_at).toContain('.654321');
    const persisted = (await sql`SELECT start_at=${start}::timestamptz AS start_ok,due_at=${due}::timestamptz AS due_ok FROM tasks WHERE id=${id}`)[0];
    expect(persisted).toEqual({ start_ok: true, due_ok: true });
    const list = await request(app.getHttpServer()).get(`${base()}/tasks`).set('Cookie', cookie).expect(200);
    assertTask(list.body.data.find((task: { id: string }) => task.id === id));
    const kanban = await request(app.getHttpServer()).get(`${base()}/kanban`).set('Cookie', cookie).expect(200);
    assertTask(kanban.body.data.columns.flatMap((column: { cards: unknown[] }) => column.cards).find((task: { id: string }) => task.id === id));
    const calendar = await request(app.getHttpServer()).get(`${base()}/calendar/tasks?from=2030-01-01T00:00:00Z&to=2030-01-03T00:00:00Z`).set('Cookie', cookie).expect(200);
    const event = calendar.body.data.find((task: { id: string }) => task.id === id);
    expect(event.start_at).toMatch(iso);
    expect(event.due_at).toMatch(iso);
    expect(Date.parse(event.start_at)).toBe(Date.parse(start));
    const updated = await request(app.getHttpServer()).patch(`${base()}/tasks/${id}`).set('Cookie', cookie)
      .send({ version: detail.body.data.version, title: 'Timestamp updated' }).expect(200);
    assertTask(updated.body.data);
    const transitions = await request(app.getHttpServer()).get(`${base()}/tasks/${id}/available-transitions`).set('Cookie', cookie).expect(200);
    expect(transitions.body.data.length).toBeGreaterThan(0);
    const changed = await request(app.getHttpServer()).post(`${base()}/tasks/${id}/transitions`).set('Cookie', cookie)
      .send({ version: updated.body.data.version, to_status_id: transitions.body.data[0].to_status_id }).expect(201);
    assertTask(changed.body.task);
    const history = await request(app.getHttpServer()).get(`${base()}/tasks/${id}/history`).set('Cookie', cookie).expect(200);
    expect(history.body.data.length).toBeGreaterThan(0);
    for (const item of history.body.data) expect(item.created_at).toMatch(iso);
    const unscheduled = await request(app.getHttpServer()).post(`${base()}/tasks`).set('Cookie', cookie).send({ title: 'No dates' }).expect(201);
    expect(unscheduled.body.data.start_at).toBeNull();
    expect(unscheduled.body.data.due_at).toBeNull();
  });
});
