import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@floz/database';
import { generateDueOccurrence } from '../src/generate-due-occurrence.js';
import { runReconciliationIteration } from '../src/reconciliation.js';
import { createRecurrenceWorker } from '../src/recurrence-worker.js';

describe('recurrence generation integration', () => {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const { sql } = createDatabase(databaseUrl);
  const { sql: claimSql } = createDatabase(databaseUrl);
  const { sql: competingClaimSql } = createDatabase(databaseUrl);
  const ids = {
    user: randomUUID(),
    assignee: randomUUID(),
    outsider: randomUUID(),
    workspace: randomUUID(),
    otherWorkspace: randomUUID(),
    role: randomUUID(),
    workflow: randomUUID(),
    status: randomUUID(),
    nonInitialStatus: randomUUID(),
    team: randomUUID(),
    badTeam: randomUUID(),
    rule: randomUUID(),
    duplicateRule: randomUUID(),
    raceRuleA: randomUUID(),
    raceRuleB: randomUUID(),
    staleStopRule: randomUUID(),
    staleFutureRule: randomUUID(),
    catchupRule: randomUUID()
  };

  beforeAll(async () => {
    const roleCode = 'ADMIN';
    await sql`INSERT INTO roles(id,code,name) VALUES(${ids.role},${roleCode},'Recurrence') ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name RETURNING id`;
    ids.role = (await sql<{ id: string }[]>`SELECT id FROM roles WHERE code='ADMIN'`)[0].id;
    await sql`INSERT INTO users(id,email,name) VALUES(${ids.user},${`${ids.user}@example.test`},'Recurrence User'),(${ids.assignee},${`${ids.assignee}@example.test`},'Recurrence Assignee'),(${ids.outsider},${`${ids.outsider}@example.test`},'Outsider')`;
    await sql`INSERT INTO workspaces(id,name,slug,created_by) VALUES(${ids.workspace},'Recurrence',${`recurrence-${ids.workspace}`},${ids.user}),(${ids.otherWorkspace},'Other',${`other-${ids.otherWorkspace}`},${ids.user})`;
    await sql`INSERT INTO workspace_memberships(workspace_id,user_id,role_id) VALUES(${ids.workspace},${ids.user},${ids.role}),(${ids.workspace},${ids.assignee},${ids.role}),(${ids.otherWorkspace},${ids.outsider},${ids.role})`;
    await sql`INSERT INTO teams(id,workspace_id,name) VALUES(${ids.team},${ids.workspace},'Ops'),(${ids.badTeam},${ids.otherWorkspace},'Bad Ops')`;
    await sql`INSERT INTO team_memberships(team_id,user_id) VALUES(${ids.team},${ids.user}),(${ids.team},${ids.assignee})`;
    await sql`INSERT INTO workflows(id,workspace_id,code,name,is_default,created_by) VALUES(${ids.workflow},${ids.workspace},'REC','Recurrence',false,${ids.user})`;
    await sql`INSERT INTO task_statuses(id,workflow_id,code,name,category,position,is_initial) VALUES(${ids.status},${ids.workflow},'TODO','To do','OPEN',1,true),(${ids.nonInitialStatus},${ids.workflow},'READY','Ready','OPEN',2,false)`;
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES
      (${ids.rule},${ids.workspace},'Daily','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T09:00:00.000Z',true,1,${JSON.stringify({ title: 'Generated', description: 'Canonical', workflow_id: ids.workflow, priority: 'HIGH', team_id: ids.team, assignee_ids: [ids.assignee], primary_assignee_id: ids.assignee, due_time: '17:30:00' })}::jsonb,${ids.user}),
      (${ids.duplicateRule},${ids.workspace},'Duplicate','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T10:00:00.000Z',true,1,${JSON.stringify({ title: 'Duplicate guarded', workflow_id: ids.workflow, assignee_ids: [ids.assignee], primary_assignee_id: ids.assignee })}::jsonb,${ids.user}),
      (${ids.raceRuleA},${ids.workspace},'Race A','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T11:00:00.000Z',true,1,${JSON.stringify({ title: 'Race A', workflow_id: ids.workflow, assignee_ids: [ids.assignee], primary_assignee_id: ids.assignee })}::jsonb,${ids.user}),
      (${ids.raceRuleB},${ids.workspace},'Race B','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T11:00:00.000Z',true,1,${JSON.stringify({ title: 'Race B', workflow_id: ids.workflow, assignee_ids: [ids.assignee], primary_assignee_id: ids.assignee })}::jsonb,${ids.user}),
      (${ids.staleStopRule},${ids.workspace},'Stopped','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T12:00:00.000Z',false,1,${JSON.stringify({ title: 'Stopped', workflow_id: ids.workflow })}::jsonb,${ids.user}),
      (${ids.staleFutureRule},${ids.workspace},'Future','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-09-10T12:00:00.000Z',true,1,${JSON.stringify({ title: 'Future', workflow_id: ids.workflow })}::jsonb,${ids.user}),
      (${ids.catchupRule},${ids.workspace},'Catchup','DAILY',1,'2026-08-27T09:00:00.000Z','UTC','2026-08-28T09:00:00.000Z',true,1,${JSON.stringify({ title: 'Catchup', workflow_id: ids.workflow })}::jsonb,${ids.user})`;
    const historicalTask = (await sql<{ id: string }[]>`INSERT INTO tasks(workspace_id,task_key,title,workflow_id,status_id,creator_id,recurrence_rule_id,start_at) VALUES(${ids.workspace},'TASK-1','Historical',${ids.workflow},${ids.status},${ids.user},${ids.duplicateRule},'2026-08-30T10:00:00.000Z') RETURNING id`)[0];
    await sql`INSERT INTO recurrence_occurrences(workspace_id,recurrence_rule_id,scheduled_for,task_id) VALUES(${ids.workspace},${ids.duplicateRule},'2026-08-30T10:00:00.000Z',${historicalTask.id})`;
  });

  afterAll(async () => { await competingClaimSql.end(); await claimSql.end(); await sql.end(); });

  it('generates canonical occurrence with team and due_time semantics', async () => {
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ids.rule, now: new Date('2026-08-30T09:00:00.000Z') })).resolves.toBe('generated');
    const task = (await sql<{ recurrence_rule_id: string; title: string; priority: string; team_id: string; start_at: string; due_at: string }[]>`SELECT recurrence_rule_id,title,priority,team_id,start_at,due_at FROM tasks WHERE recurrence_rule_id=${ids.rule}`)[0];
    expect(task).toMatchObject({ recurrence_rule_id: ids.rule, title: 'Generated', priority: 'HIGH', team_id: ids.team, start_at: '2026-08-30 09:00:00+00', due_at: '2026-08-30 17:30:00+00' });
  });

  it.each([
    ['UTC', '2026-10-18T01:00:00.000Z', '2026-10-20T01:00:00.000Z', '17:30', undefined, '2026-10-18T17:30:00.000Z', '2026-10-20T17:30:00.000Z'],
    ['Asia/Jakarta', '2026-10-17T18:00:00.000Z', '2026-10-19T18:00:00.000Z', '17:30:45', 1, '2026-10-19T10:30:45.000Z', '2026-10-21T10:30:45.000Z'],
    ['UTC', '2026-12-31T01:00:00.000Z', '2027-01-02T01:00:00.000Z', '17:30', 3, '2027-01-03T17:30:00.000Z', '2027-01-05T17:30:00.000Z'],
    ['America/New_York', '2027-03-13T14:00:00.000Z', '2027-03-15T13:00:00.000Z', '03:30', 1, '2027-03-14T07:30:00.000Z', '2027-03-16T07:30:00.000Z'],
    ['America/New_York', '2027-11-06T13:00:00.000Z', '2027-11-08T14:00:00.000Z', '02:30', 1, '2027-11-07T07:30:00.000Z', '2027-11-09T07:30:00.000Z'],
    ['UTC', '2026-10-18T01:00:00.000Z', '2026-10-20T01:00:00.000Z', null, undefined, null, null],
    ['Asia/Jakarta', '2026-10-17T18:00:00.000Z', '2026-10-19T18:00:00.000Z', null, 0, null, null],
  ])('preserves recurring deadline on successive local dates in %s (%s, %s, %s)', async (timezone, start, next, due_time, due_day_offset, firstDue, due) => {
    const ruleId = randomUUID();
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${ruleId},${ids.workspace},'Deadline regression','DAILY',2,${start},${timezone},${start},true,0,${JSON.stringify({ title: 'Deadline regression', workflow_id: ids.workflow, due_time, due_day_offset })}::jsonb,${ids.user})`;
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now: new Date(start) })).resolves.toBe('generated');
    const [rule] = await sql`SELECT next_run_at FROM recurrence_rules WHERE id=${ruleId}`;
    expect(new Date(rule.next_run_at).toISOString()).toBe(next);
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now: new Date(next) })).resolves.toBe('generated');
    const tasks = await sql`SELECT start_at,due_at FROM tasks WHERE recurrence_rule_id=${ruleId} ORDER BY start_at`;
    expect(tasks).toHaveLength(2);
    expect(new Date(tasks[1].start_at).toISOString()).toBe(next);
    expect(tasks[1].due_at ? new Date(tasks[1].due_at).toISOString() : null).toBe(due);
    expect(tasks[0].due_at ? new Date(tasks[0].due_at).toISOString() : null).toBe(firstDue);
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now: new Date(next) })).resolves.toBe('noop');
    expect((await sql`SELECT id FROM tasks WHERE recurrence_rule_id=${ruleId}`).length).toBe(2);
  });

  it.each(['24:00', '17:60', '', 17, null])('generates legacy malformed due_time %s without a deadline, preserving history and idempotency', async (due_time) => {
    const ruleId = randomUUID();
    const start = '2026-10-18T09:00:00.000Z';
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${ruleId},${ids.workspace},'Legacy deadline','DAILY',1,${start},'UTC',${start},true,0,${JSON.stringify({ title: 'Legacy deadline', workflow_id: ids.workflow, due_time })}::jsonb,${ids.user})`;
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now: new Date(start) })).resolves.toBe('generated');
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now: new Date(start) })).resolves.toBe('noop');
    const rows = await sql`SELECT t.due_at,h.event_type,h.metadata->>'scheduled_for' AS scheduled_for FROM tasks t JOIN task_history h ON h.task_id=t.id WHERE t.recurrence_rule_id=${ruleId}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ due_at: null, event_type: 'RECURRING_GENERATED', scheduled_for: start });
    expect((await sql`SELECT COUNT(*)::int AS count FROM recurrence_occurrences WHERE recurrence_rule_id=${ruleId}`)[0].count).toBe(1);
  });

  it.each([
    [{ due_time: '24:00', due_day_offset: 0 }],
    [{ due_time: '17:30', due_day_offset: null }],
    [{ due_time: '17:30', due_day_offset: -1 }],
    [{ due_time: '17:30', due_day_offset: '1' }],
  ])('rejects strict snapshot deadline %j and rolls back task, history, ledger, and progress', async (deadline) => {
    const ruleId = randomUUID();
    const start = '2026-10-18T09:00:00.000Z';
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${ruleId},${ids.workspace},'Strict deadline','DAILY',1,${start},'UTC',${start},true,0,${JSON.stringify({ title: 'Strict deadline', workflow_id: ids.workflow, ...deadline })}::jsonb,${ids.user})`;
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now: new Date(start) })).resolves.toBe('noop');
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now: new Date(start) })).resolves.toBe('noop');
    const [rule] = await sql`SELECT generated_count,next_run_at,is_active,rule_config FROM recurrence_rules WHERE id=${ruleId}`;
    expect(rule.is_active).toBe(false);
    expect(rule.rule_config.failure.code).toBe('VALIDATION_ERROR');
    expect(rule.generated_count).toBe(0);
    expect(new Date(rule.next_run_at).toISOString()).toBe(start);
    expect((await sql`SELECT COUNT(*)::int AS count FROM tasks WHERE recurrence_rule_id=${ruleId}`)[0].count).toBe(0);
    expect((await sql`SELECT COUNT(*)::int AS count FROM recurrence_occurrences WHERE recurrence_rule_id=${ruleId}`)[0].count).toBe(0);
    expect((await sql`SELECT COUNT(*)::int AS count FROM task_history h JOIN tasks t ON t.id=h.task_id WHERE t.recurrence_rule_id=${ruleId}`)[0].count).toBe(0);
    expect((await sql`SELECT COUNT(*)::int AS count FROM outbox_events WHERE aggregate_id=${ruleId}`)[0].count).toBe(0);
  });

  it('uses the template status after canonical workflow validation', async () => {
    const statusRule = randomUUID();
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${statusRule},${ids.workspace},'Status','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T09:30:00.000Z',true,1,${JSON.stringify({ title: 'Status task', workflow_id: ids.workflow, status_id: ids.nonInitialStatus, assignee_ids: [ids.assignee], primary_assignee_id: ids.assignee })}::jsonb,${ids.user})`;
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: statusRule, now: new Date('2026-08-30T09:30:00.000Z') })).resolves.toBe('generated');
    expect((await sql<{ status_id: string }[]>`SELECT status_id FROM tasks WHERE recurrence_rule_id=${statusRule}`)[0].status_id).toBe(ids.nonInitialStatus);
  });

  it('rethrows unrelated unique violations', async () => {
    const duplicateKeyRule = randomUUID();
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${duplicateKeyRule},${ids.workspace},'Duplicate key','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T09:45:00.000Z',true,1,${JSON.stringify({ title: 'Duplicate key', workflow_id: ids.workflow, assignee_ids: [ids.assignee], primary_assignee_id: ids.assignee })}::jsonb,${ids.user})`;
    const [{ key }] = await sql<{ key: string }[]>`SELECT 'TASK-' || (COUNT(*) + 2)::text AS key FROM tasks WHERE workspace_id=${ids.workspace}`;
    await sql`INSERT INTO tasks(workspace_id,task_key,title,workflow_id,status_id,creator_id) VALUES(${ids.workspace},${key},'Reserved key',${ids.workflow},${ids.status},${ids.user})`;
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: duplicateKeyRule, now: new Date('2026-08-30T09:45:00.000Z') })).rejects.toMatchObject({ code: '23505' });
    await sql`DELETE FROM tasks WHERE title='Reserved key'`;
  });

  it('returns noop on existing occurrence ledger without duplicate task', async () => {
    const before = (await sql<{ count: string }[]>`SELECT COUNT(*)::text AS count FROM tasks WHERE recurrence_rule_id=${ids.duplicateRule}`)[0].count;
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ids.duplicateRule, now: new Date('2026-08-30T10:00:00.000Z') })).resolves.toBe('noop');
    const after = (await sql<{ count: string }[]>`SELECT COUNT(*)::text AS count FROM tasks WHERE recurrence_rule_id=${ids.duplicateRule}`)[0].count;
    expect(after).toBe(before);
  });

  it('serializes task-key allocation across due rules', async () => {
    await expect(Promise.all([
      generateDueOccurrence({ sql, recurrenceRuleId: ids.raceRuleA, now: new Date('2026-08-30T11:00:00.000Z') }),
      generateDueOccurrence({ sql, recurrenceRuleId: ids.raceRuleB, now: new Date('2026-08-30T11:00:00.000Z') })
    ])).resolves.toEqual(['generated', 'generated']);
    const keys = await sql<{ task_key: string }[]>`SELECT task_key FROM tasks WHERE recurrence_rule_id IN (${ids.raceRuleA},${ids.raceRuleB}) ORDER BY task_key`;
    expect(new Set(keys.map((row) => row.task_key)).size).toBe(2);
  });

  it('concurrent worker attempts create one occurrence', async () => {
    const ruleId = randomUUID();
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${ruleId},${ids.workspace},'Same rule race','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T11:30:00.000Z',true,1,${JSON.stringify({ title: 'Same rule race', workflow_id: ids.workflow })}::jsonb,${ids.user})`;
    await Promise.all([generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now: new Date('2026-08-30T11:30:00.000Z') }), generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now: new Date('2026-08-30T11:30:00.000Z') })]);
    expect((await sql<{ count: number }[]>`SELECT COUNT(*)::int AS count FROM recurrence_occurrences WHERE recurrence_rule_id=${ruleId}`)[0].count).toBe(1);
  });

  it('two wake-up processors across restart semantics still create one occurrence', async () => {
    const ruleId = randomUUID();
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${ruleId},${ids.workspace},'Restart wake-up','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T11:45:00.000Z',true,1,${JSON.stringify({ title: 'Restart wake-up', workflow_id: ids.workflow })}::jsonb,${ids.user})`;
    const workerA = createRecurrenceWorker({ sql, now: () => new Date('2026-08-30T11:45:00.000Z') });
    const workerB = createRecurrenceWorker({ sql, now: () => new Date('2026-08-30T11:45:00.000Z') });
    await Promise.all([workerA({ data: { recurrence_rule_id: ruleId } } as never), workerB({ data: { recurrence_rule_id: ruleId } } as never)]);
    expect((await sql<{ count: number }[]>`SELECT COUNT(*)::int AS count FROM recurrence_occurrences WHERE recurrence_rule_id=${ruleId}`)[0].count).toBe(1);
  });

  it('concurrent reconciliation callers share one bounded batch', async () => {
    await sql`UPDATE recurrence_rules SET is_active=false`;
    const ruleId = randomUUID();
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${ruleId},${ids.workspace},'Concurrent reconciliation','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T12:00:00.000Z',true,1,${JSON.stringify({ title: 'Concurrent reconciliation', workflow_id: ids.workflow })}::jsonb,${ids.user})`;
    const held = await claimSql.reserve();
    await held`SELECT pg_advisory_lock(hashtextextended('floz:recurrence-reconciliation', 0))`;
    const competing = runReconciliationIteration({ databaseUrl, now: new Date('2026-08-30T12:00:00.000Z'), batchSize: 1 });
    await expect(competing).resolves.toBe(0);
    await held`SELECT pg_advisory_unlock(hashtextextended('floz:recurrence-reconciliation', 0))`;
    held.release();
    await expect(runReconciliationIteration({ databaseUrl, now: new Date('2026-08-30T12:00:00.000Z'), batchSize: 1 })).resolves.toBe(1);
    expect((await sql<{ count: number }[]>`SELECT COUNT(*)::int AS count FROM recurrence_occurrences WHERE recurrence_rule_id=${ruleId}`)[0].count).toBe(1);
  });

  // Use a deferred gate on the real worker's COMMIT, adapting the cross-session RED probe.
  it.each([false, true])('reconciliation lock across generation transactions; terminate owner=%s', async (terminate) => {
    const blocker = createDatabase(databaseUrl).sql;
    const first = randomUUID();
    const second = randomUUID();
    const now = new Date('2026-08-27T09:00:00.000Z');
    const options = { now, batchSize: 2, databaseUrl };
    const ruleIds = sql([first, second]);
    const occurrences = async () => (await sql<{ recurrence_rule_id: string }[]>`SELECT recurrence_rule_id FROM recurrence_occurrences WHERE recurrence_rule_id IN ${ruleIds}`).map((row) => row.recurrence_rule_id).sort();
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,occurrence_limit,template_snapshot,created_by) VALUES
      (${first},${ids.workspace},'First session test','DAILY',1,'2026-08-26T09:00:00.000Z','UTC','2026-08-26T09:00:00.000Z',true,1,${JSON.stringify({ title: 'First session test', workflow_id: ids.workflow })}::jsonb,${ids.user}),
      (${second},${ids.workspace},'Second session test','DAILY',1,'2026-08-27T09:00:00.000Z','UTC','2026-08-27T09:00:00.000Z',true,1,${JSON.stringify({ title: 'Second session test', workflow_id: ids.workflow })}::jsonb,${ids.user})`;
    await sql`CREATE FUNCTION qa_recurrence_commit_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(719001::bigint); RETURN NEW; END; $$`;
    await sql.unsafe(`CREATE CONSTRAINT TRIGGER qa_recurrence_commit AFTER INSERT ON recurrence_occurrences DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.recurrence_rule_id = '${second}') EXECUTE FUNCTION qa_recurrence_commit_gate()`);
    const held = await blocker.reserve();
    const [{ pid: blockerPid }] = await held<{ pid: number }[]>`SELECT pg_backend_pid() AS pid, pg_advisory_lock(719001::bigint)`;
    const old = runReconciliationIteration(options).then((count) => ({ count }), (error: unknown) => ({ error }));
    let successor: Awaited<ReturnType<typeof competingClaimSql.reserve>> | undefined;
    try {
      const activity = async () => (await sql<{ pid: number; query: string }[]>`SELECT pid, query FROM pg_stat_activity WHERE ${blockerPid} = ANY(pg_blocking_pids(pid))`)[0];
      await Promise.race([
        expect.poll(async () => (await activity())?.query ?? '', { timeout: 2000 }).toMatch(/^commit/i),
        old.then((outcome) => { throw 'error' in outcome ? outcome.error : new Error(`Reconciliation finished early: ${outcome.count}`); })
      ]);
      expect(await occurrences()).toEqual([first]);
      const [lock] = await sql<{ pid: number }[]>`
        SELECT pid FROM pg_locks WHERE locktype='advisory' AND objsubid=1 AND granted
          AND classid::bigint=(hashtextextended('floz:recurrence-reconciliation', 0) >> 32 & 4294967295)
          AND objid::bigint=(hashtextextended('floz:recurrence-reconciliation', 0) & 4294967295)`;
      await expect(runReconciliationIteration(options)).resolves.toBe(0);
      if (terminate) {
        expect((await sql`SELECT pg_terminate_backend(${lock.pid}, 1000) AS terminated`)[0].terminated).toBe(true);
        expect(await sql`SELECT pid FROM pg_stat_activity WHERE pid=${lock.pid}`).toHaveLength(0);
        successor = await competingClaimSql.reserve();
        expect((await successor`SELECT pg_try_advisory_lock(hashtextextended('floz:recurrence-reconciliation', 0)) AS claimed`)[0].claimed).toBe(true);
      } else {
        expect(lock.pid).toBe((await activity()).pid);
      }
    } finally {
      await held`SELECT pg_advisory_unlock(719001::bigint)`;
      held.release();
      await old;
      if (successor) {
        try { await successor`SELECT pg_advisory_unlock(hashtextextended('floz:recurrence-reconciliation', 0))`; }
        finally { successor.release(); }
      }
      await blocker.end();
      await sql`DROP TRIGGER qa_recurrence_commit ON recurrence_occurrences`;
      await sql`DROP FUNCTION qa_recurrence_commit_gate()`;
    }
    if (terminate) {
      expect(await occurrences()).toEqual([first]);
      expect(await old).toHaveProperty('error');
      expect(await sql`SELECT id FROM tasks WHERE recurrence_rule_id=${second}`).toHaveLength(0);
      expect(await sql`SELECT generated_count FROM recurrence_rules WHERE id=${second}`).toEqual([{ generated_count: 0 }]);
      await expect(runReconciliationIteration(options)).resolves.toBe(1);
    } else {
      expect(await old).toEqual({ count: 2 });
    }
    expect(await occurrences()).toEqual([first, second].sort());
    expect(await sql`SELECT id FROM tasks WHERE recurrence_rule_id IN ${ruleIds}`).toHaveLength(2);
    await expect(runReconciliationIteration(options)).resolves.toBe(0);
  }, 15000);

  it('recovers an ambiguous COMMIT whose PostgreSQL acknowledgement was lost', async () => {
    const ruleId = randomUUID();
    const now = new Date('2026-08-27T09:00:00.000Z');
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,template_snapshot,created_by) VALUES
      (${ruleId},${ids.workspace},'Lost COMMIT response','DAILY',1,${now.toISOString()},'UTC',${now.toISOString()},true,${JSON.stringify({ title: 'Lost COMMIT response', workflow_id: ids.workflow })}::jsonb,${ids.user})`;
    const endpoint = new URL(databaseUrl);
    let dropped = false;
    // PostgreSQL's CommandComplete ('C') with COMMIT proves execution before the client loses its response.
    const server = createServer((client) => {
      const upstream = connect(Number(endpoint.port), '127.0.0.1');
      const close = () => { client.destroy(); upstream.destroy(); };
      client.on('error', close).on('close', close).pipe(upstream);
      let buffer = Buffer.alloc(0);
      upstream.on('error', close).on('close', close).on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 5) {
          const size = 1 + buffer.readUInt32BE(1);
          if (buffer.length < size) break;
          const message = buffer.subarray(0, size);
          buffer = buffer.subarray(size);
          if (message[0] === 67 && message.subarray(5).toString() === 'COMMIT\0') {
            dropped = true;
            close();
            return;
          }
          client.write(message);
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing disposable COMMIT proxy address');
      const proxyUrl = new URL(endpoint);
      proxyUrl.port = String(address.port);
      await expect(runReconciliationIteration({ databaseUrl: proxyUrl.href, now, batchSize: 1 })).rejects.toThrow('Reconciliation COMMIT outcome unknown');
      expect(dropped).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    expect(await sql`SELECT generated_count FROM recurrence_rules WHERE id=${ruleId}`).toEqual([{ generated_count: 1 }]);
    const key = 'floz:recurrence-reconciliation';
    // Do not mistake a lock miss for a successful retry of the durable scan.
    await expect.poll(async () => (await sql`SELECT EXISTS (
      SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objsubid=1 AND granted
        AND classid::bigint=(hashtextextended(${key},0) >> 32 & 4294967295)
        AND objid::bigint=(hashtextextended(${key},0) & 4294967295)
      ) AS held`)[0].held).toBe(false);
    await expect(runReconciliationIteration({ databaseUrl, now, batchSize: 1 })).resolves.toBe(0);
    expect(await sql`SELECT task_id FROM recurrence_occurrences WHERE recurrence_rule_id=${ruleId}`).toHaveLength(1);
    expect(await sql`SELECT id FROM tasks WHERE recurrence_rule_id=${ruleId}`).toHaveLength(1);
    expect(await sql`SELECT id FROM outbox_events WHERE aggregate_id=${ruleId} AND event_type='RECURRENCE_WAKEUP'`).toHaveLength(1);
  }, 15000);

  it('worker ignores stopped and future-rescheduled stale wake-ups', async () => {
    const process = createRecurrenceWorker({ sql, now: () => new Date('2026-08-30T12:00:00.000Z') });
    await expect(process({ data: { recurrence_rule_id: ids.staleStopRule } } as never)).resolves.toBe('noop');
    await expect(process({ data: { recurrence_rule_id: ids.staleFutureRule }, name: 'wake', id: 'stale' } as never)).resolves.toBe('noop');
    expect((await sql<{ count: number }[]>`SELECT COUNT(*)::int AS count FROM tasks WHERE recurrence_rule_id IN (${ids.staleStopRule},${ids.staleFutureRule})`)[0].count).toBe(0);
  });

  it('reconciliation catches up chronologically in bounded passes without duplicates', async () => {
    await sql`UPDATE recurrence_rules SET is_active=false WHERE id<>${ids.catchupRule}`;
    await sql`UPDATE recurrence_rules SET is_active=true,next_run_at='2026-08-28T09:00:00.000Z',generated_count=1 WHERE id=${ids.catchupRule}`;
    const now = new Date('2026-08-31T09:00:00.000Z');
    const reconcile = () => runReconciliationIteration({ databaseUrl, now, batchSize: 2 });
    await expect(reconcile()).resolves.toBe(2);
    expect((await sql<{ scheduled_for: string }[]>`SELECT scheduled_for FROM recurrence_occurrences WHERE recurrence_rule_id=${ids.catchupRule} ORDER BY scheduled_for`).map((row) => row.scheduled_for)).toEqual(['2026-08-28 09:00:00+00', '2026-08-29 09:00:00+00']);
    await expect(reconcile()).resolves.toBe(2);
    expect((await sql<{ scheduled_for: string }[]>`SELECT scheduled_for FROM recurrence_occurrences WHERE recurrence_rule_id=${ids.catchupRule} ORDER BY scheduled_for`).map((row) => row.scheduled_for)).toEqual(['2026-08-28 09:00:00+00', '2026-08-29 09:00:00+00', '2026-08-30 09:00:00+00', '2026-08-31 09:00:00+00']);
    await expect(reconcile()).resolves.toBe(0);
  });

  it('suspends permanently invalid creator/target/template without advancing occurrence or progress', async () => {
    const now = new Date('2026-08-30T12:00:00.000Z');
    for (const [label, snapshot, actor] of [
      ['creator revoked', { title: 'Revoked creator', workflow_id: ids.workflow }, ids.outsider],
      ['target revoked', { title: 'Revoked target', workflow_id: ids.workflow, assignee_ids: [ids.outsider] }, ids.user],
      ['template invalid', { title: 'Invalid template', workflow_id: ids.workflow, team_id: ids.badTeam }, ids.user]
    ] as const) {
      const ruleId = randomUUID();
      await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${ruleId},${ids.workspace},${label},'DAILY',1,${now.toISOString()},'UTC',${now.toISOString()},true,0,${JSON.stringify(snapshot)}::jsonb,${actor})`;
      await expect(generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now })).resolves.toBe('noop');
      await expect(generateDueOccurrence({ sql, recurrenceRuleId: ruleId, now })).resolves.toBe('noop');
      const [rule] = await sql<{ is_active: boolean; generated_count: number; next_run_at: Date; rule_config: Record<string, unknown> }[]>`SELECT is_active,generated_count,next_run_at,rule_config FROM recurrence_rules WHERE id=${ruleId}`;
      expect(rule.is_active).toBe(false);
      expect(rule.generated_count).toBe(0);
      expect(new Date(rule.next_run_at).toISOString()).toBe(now.toISOString());
      expect(rule.rule_config).toHaveProperty('failure');
      expect((await sql`SELECT id FROM tasks WHERE recurrence_rule_id=${ruleId}`)).toHaveLength(0);
      expect((await sql`SELECT id FROM recurrence_occurrences WHERE recurrence_rule_id=${ruleId}`)).toHaveLength(0);
    }
  });

  it('enforces merged-template initial status for nonadmin creators while preserving the admin exception', async () => {
    const memberRole = (await sql`INSERT INTO roles(code,name) VALUES('MEMBER','Member') ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name RETURNING id`)[0].id;
    await sql`UPDATE workspace_memberships SET role_id=${memberRole} WHERE workspace_id=${ids.workspace} AND user_id=${ids.assignee}`;
    const now = new Date('2027-01-02T09:00:00.000Z');
    for (const [creator, status, result] of [[ids.assignee, ids.nonInitialStatus, 'noop'], [ids.assignee, ids.status, 'generated'], [ids.user, ids.nonInitialStatus, 'generated']] as const) {
      const id = randomUUID();
      await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${id},${ids.workspace},'Initial status policy','DAILY',1,${now.toISOString()},'UTC',${now.toISOString()},true,0,${JSON.stringify({ title: 'Policy occurrence', workflow_id: ids.workflow, status_id: status, team_id: ids.team })}::jsonb,${creator})`;
      await expect(generateDueOccurrence({ sql, recurrenceRuleId: id, now })).resolves.toBe(result);
      const [rule] = await sql`SELECT * FROM recurrence_rules WHERE id=${id}`;
      const tasks = await sql`SELECT * FROM tasks WHERE recurrence_rule_id=${id}`;
      if (result === 'noop') {
        expect(rule.is_active).toBe(false);
        expect(rule.rule_config.failure.code).toBe('INVALID_TRANSITION');
        expect(rule.generated_count).toBe(0);
        expect(new Date(rule.next_run_at).toISOString()).toBe(now.toISOString());
        expect(tasks).toHaveLength(0);
        expect(await sql`SELECT * FROM recurrence_occurrences WHERE recurrence_rule_id=${id}`).toHaveLength(0);
      } else {
        expect(rule.is_active).toBe(true);
        expect(tasks).toHaveLength(1);
        expect(tasks[0].status_id).toBe(status);
      }
    }
  });
  it('rejects cross-workspace team references', async () => {
    const badRule = randomUUID();
    await sql`INSERT INTO recurrence_rules(id,workspace_id,name,frequency,interval_value,start_at,timezone,next_run_at,is_active,generated_count,template_snapshot,created_by) VALUES(${badRule},${ids.workspace},'Bad Team','DAILY',1,'2026-08-29T09:00:00.000Z','UTC','2026-08-30T12:00:00.000Z',true,1,${JSON.stringify({ title: 'Bad Team', workflow_id: ids.workflow, team_id: ids.badTeam, assignee_ids: [ids.assignee], primary_assignee_id: ids.assignee })}::jsonb,${ids.user})`;
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: badRule, now: new Date('2026-08-30T12:00:00.000Z') })).resolves.toBe('noop');
    const [failed] = await sql`SELECT is_active,rule_config FROM recurrence_rules WHERE id=${badRule}`;
    expect(failed.is_active).toBe(false);
    expect(failed.rule_config.failure.code).toBe('FORBIDDEN');
    expect(await sql`SELECT id FROM tasks WHERE recurrence_rule_id=${badRule}`).toHaveLength(0);
  });

  it('does not generate future or stopped rules', async () => {
    await sql`UPDATE recurrence_rules SET next_run_at='2026-08-31T09:00:00.000Z' WHERE id=${ids.rule}`;
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ids.rule, now: new Date('2026-08-30T09:00:00.000Z') })).resolves.toBe('noop');
    await sql`UPDATE recurrence_rules SET is_active=false,next_run_at='2026-08-30T09:00:00.000Z' WHERE id=${ids.rule}`;
    await expect(generateDueOccurrence({ sql, recurrenceRuleId: ids.rule, now: new Date('2026-08-30T09:00:00.000Z') })).resolves.toBe('noop');
  });
});
