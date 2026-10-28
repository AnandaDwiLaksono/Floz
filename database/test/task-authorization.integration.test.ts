import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, taskVisibilitySql, authorizeTaskTx, authorizeTaskCreateTx, validateTaskAssignmentTx } from '../src/index.js';

const url = process.env.DATABASE_URL;
describe.skipIf(!url)('R03 task authorization database policy', () => {
  const { sql } = url ? createDatabase(url) : ({} as ReturnType<typeof createDatabase>);
  const ids = Object.fromEntries(['admin', 'manager', 'member', 'worker', 'other', 'outside', 'ws', 'team', 'otherTeam', 'archived', 'task', 'personal', 'workerTask'].map(k => [k, randomUUID()])) as Record<string, string>;
  const roles: Record<string, string> = {};
  let workflow: string, initial: string, noninitial: string;
  const auth = (actor: string, task: string, action: 'view' | 'edit' | 'assign' | 'status' | 'delete') => sql.begin(tx => authorizeTaskTx(tx, ids.ws, ids[actor], ids[task], action));
  const create = (actor: string, team_id: string | null, assignees: string[] = [], status_id?: string) => sql.begin(tx => authorizeTaskCreateTx(tx, ids.ws, ids[actor], { title: 'Test', team_id, workflow_id: workflow, status_id }, assignees.map(person => ({ user_id: ids[person] }))));
  const assign = (actor: string, team: string | null, target: string) => sql.begin(tx => validateTaskAssignmentTx(tx, ids.ws, ids[actor], actor === 'admin' ? 'ADMIN' : actor === 'manager' ? 'MANAGER' : 'MEMBER', team ? ids[team] : null, [{ user_id: ids[target] }]));
  beforeAll(async () => {
    for (const code of ['ADMIN', 'MANAGER', 'MEMBER', 'FIELD_WORKER']) roles[code] = (await sql<{ id: string }[]>`INSERT INTO roles(code,name) VALUES(${code},${code}) ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name RETURNING id`)[0].id;
    for (const person of ['admin', 'manager', 'member', 'worker', 'other', 'outside']) await sql`INSERT INTO users(id,email,name) VALUES(${ids[person]},${`r03-${ids[person]}@example.test`},${person})`;
    await sql`INSERT INTO workspaces(id,name,slug,created_by) VALUES(${ids.ws},'R03',${ids.ws},${ids.admin})`;
    for (const [person, role] of [['admin','ADMIN'],['manager','MANAGER'],['member','MEMBER'],['worker','FIELD_WORKER'],['other','MEMBER']] as const) await sql`INSERT INTO workspace_memberships(workspace_id,user_id,role_id) VALUES(${ids.ws},${ids[person]},${roles[role]})`;
    await sql`INSERT INTO teams(id,workspace_id,name,manager_user_id) VALUES(${ids.team},${ids.ws},'Team',${ids.manager}),(${ids.otherTeam},${ids.ws},'Other',NULL),(${ids.archived},${ids.ws},'Archived',${ids.manager})`;
    for (const person of ['member','worker']) await sql`INSERT INTO team_memberships(team_id,user_id) VALUES(${ids.team},${ids[person]})`;
    await sql`INSERT INTO team_memberships(team_id,user_id,left_at) VALUES(${ids.archived},${ids.member},NOW())`;
    workflow = (await sql<{ id: string }[]>`SELECT id FROM workflows WHERE workspace_id=${ids.ws} AND team_id IS NULL AND is_default LIMIT 1`)[0].id;
    initial = (await sql<{ id: string }[]>`SELECT id FROM task_statuses WHERE workflow_id=${workflow} AND is_initial AND is_active LIMIT 1`)[0].id;
    noninitial = (await sql<{ id: string }[]>`INSERT INTO task_statuses(workflow_id,code,name,category,position) VALUES(${workflow},${`R03_${ids.ws.slice(0,8)}`},${ids.ws},'IN_PROGRESS',100) RETURNING id`)[0].id;
    for (const [key, team, creator] of [['task',ids.team,ids.admin],['personal',null,ids.member],['workerTask',ids.team,ids.admin]] as const) await sql`INSERT INTO tasks(id,workspace_id,task_key,title,workflow_id,status_id,team_id,creator_id) VALUES(${ids[key]},${ids.ws},${key},${key},${workflow},${initial},${team},${creator})`;
    await sql`INSERT INTO task_assignees(task_id,user_id,assigned_by) VALUES(${ids.task},${ids.member},${ids.admin}),(${ids.workerTask},${ids.worker},${ids.admin})`;
  });
  afterAll(async () => { await sql.end(); });
  it('filters active role-scoped rows; hidden task returns NOT_FOUND', async () => {
    const visible = async (actor: string) => (await sql<{ id: string }[]>`SELECT t.id FROM tasks t WHERE ${taskVisibilitySql(sql, ids.ws, ids[actor])} ORDER BY t.id`).map(t => t.id);
    expect(await visible('admin')).toContain(ids.personal);
    expect(await visible('worker')).toEqual([ids.workerTask]);
    expect(await visible('other')).toEqual([]);
    await expect(auth('outside','task','view')).rejects.toThrow('NOT_FOUND');
    await expect(auth('other','task','view')).rejects.toThrow('NOT_FOUND');
  });
  it('keeps detail edits separate from assignee status; preserves creator grant', async () => {
    await expect(auth('member','task','edit')).rejects.toThrow('FORBIDDEN');
    await expect(auth('worker','workerTask','status')).resolves.toMatchObject({ id: ids.workerTask, role: 'FIELD_WORKER' });
    await expect(auth('worker','workerTask','edit')).rejects.toThrow('FORBIDDEN');
    await expect(auth('member','personal','edit')).resolves.toMatchObject({ id: ids.personal, role: 'MEMBER' });
    await expect(auth('manager','task','delete')).resolves.toMatchObject({ id: ids.task });
    await expect(auth('member','personal','delete')).rejects.toThrow('FORBIDDEN');
  });
  it('create and assignment revalidate team and active target facts', async () => {
    await expect(create('worker', ids.team)).rejects.toThrow('FORBIDDEN');
    await expect(create('member', ids.otherTeam)).rejects.toThrow('FORBIDDEN');
    await expect(create('member', ids.team, [], noninitial)).rejects.toThrow('INVALID_TRANSITION');
    await expect(create('member', ids.team, ['worker'])).resolves.toMatchObject({ role: 'MEMBER' });
    await expect(assign('member',null,'worker')).rejects.toThrow('FORBIDDEN');
    await expect(assign('member','team','outside')).rejects.toThrow('CROSS_WORKSPACE_REFERENCE');
    await expect(assign('admin','team','other')).resolves.toMatchObject({ role: 'ADMIN' });
    await sql`UPDATE teams SET is_active=false WHERE id=${ids.archived}`;
    await expect(assign('admin','archived','other')).resolves.toMatchObject({ role: 'ADMIN' });
    await sql`INSERT INTO team_memberships(team_id,user_id) VALUES(${ids.otherTeam},${ids.manager})`;
    await expect(create('manager', ids.otherTeam)).resolves.toMatchObject({ role: 'MANAGER' });
    await expect(assign('manager','otherTeam','manager')).resolves.toMatchObject({ role: 'MANAGER' });
    await sql`UPDATE users SET is_active=false WHERE id=${ids.worker}`;
    await expect(create('member', ids.team, ['worker'])).rejects.toThrow('CROSS_WORKSPACE_REFERENCE');
    await expect(auth('worker','workerTask','view')).rejects.toThrow('NOT_FOUND');
  });
  it('archived team remains historical read only for prior member and retained manager', async () => {
    await sql`UPDATE teams SET is_active=false WHERE id=${ids.archived}`;
    await sql`UPDATE tasks SET team_id=${ids.archived} WHERE id=${ids.task}`;
    await expect(auth('member','task','view')).resolves.toMatchObject({ id: ids.task });
    await expect(auth('manager','task','view')).resolves.toMatchObject({ id: ids.task });
    await expect(auth('manager','task','status')).rejects.toThrow('FORBIDDEN');
    await expect(auth('admin','task','assign')).resolves.toMatchObject({ id: ids.task });
    await expect(auth('other','task','view')).rejects.toThrow('NOT_FOUND');
    const former = (await sql<{ id: string }[]>`INSERT INTO users(email,name) VALUES(${`r03-former-${randomUUID()}@example.test`},'Former') RETURNING id`)[0].id;
    await sql`INSERT INTO workspace_memberships(workspace_id,user_id,role_id) VALUES(${ids.ws},${former},${roles.MEMBER})`;
    await sql`INSERT INTO team_memberships(team_id,user_id,left_at) VALUES(${ids.archived},${former},NOW())`;
    await expect(sql.begin(tx => authorizeTaskTx(tx, ids.ws, former, ids.task, 'view'))).rejects.toThrow('NOT_FOUND');
    expect((await sql<{ id: string }[]>`SELECT t.id FROM tasks t WHERE t.id=${ids.task} AND ${taskVisibilitySql(sql, ids.ws, former)}`)).toHaveLength(0);
    await expect(create('member', ids.archived)).rejects.toThrow('FORBIDDEN');
  });
});
