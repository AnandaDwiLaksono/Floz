import type { ISql, Sql } from 'postgres';
import { resolveNextOccurrence, resolveSnapshotDueAt } from '@floz/domain';
import { authorizeTaskCreateTx, createTaskAssigneesTx, createTaskRecordTx, validateTaskTemplateReferences, writeTaskHistoryTx } from '@floz/database';

type Rule = { id: string; workspace_id: string; frequency: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'CUSTOM'; interval_value: number; start_at: Date | string; end_at: Date | string | null; occurrence_limit: number | null; timezone: string; next_run_at: Date | string | null; is_active: boolean; anchor_day: number | null; generated_count: number; template_snapshot: Record<string, unknown>; created_by: string };
export type GenerateDueOccurrenceInput = { sql: Sql; recurrenceRuleId: string; now: Date };

export async function generateDueOccurrence(input: GenerateDueOccurrenceInput): Promise<'generated' | 'noop'> {
  return input.sql.begin((sql) => generateDueOccurrenceTx({ ...input, sql, savepoint: (run) => sql.savepoint(run) }));
}

export async function generateDueOccurrenceTx(input: Omit<GenerateDueOccurrenceInput, 'sql'> & { sql: ISql; savepoint: (run: (sql: ISql) => Promise<void>) => Promise<void> }): Promise<'generated' | 'noop'> {
    const { sql } = input;
    const rule = (await sql<Rule[]>`SELECT * FROM recurrence_rules WHERE id=${input.recurrenceRuleId} FOR UPDATE`)[0];
    if (!rule?.is_active || !rule.next_run_at) return 'noop';
    const scheduledFor = new Date(rule.next_run_at);
    if (scheduledFor > input.now) return 'noop';
    const template = rule.template_snapshot;
    try {
      await input.savepoint(async (taskSql) => {
        const references = { workflow_id: typeof template.workflow_id === 'string' ? template.workflow_id : undefined, status_id: typeof template.status_id === 'string' ? template.status_id : undefined, team_id: typeof template.team_id === 'string' ? template.team_id : null };
        if (typeof template.title !== 'string' || !template.title.trim() || (template.assignee_ids !== undefined && (!Array.isArray(template.assignee_ids) || template.assignee_ids.some(value => typeof value !== 'string')))) throw new Error('VALIDATION_ERROR');
        const assignees = (template.assignee_ids ?? [] as string[]).map((user_id: string) => ({ user_id, is_primary: user_id === template.primary_assignee_id }));
        await authorizeTaskCreateTx(taskSql, rule.workspace_id, rule.created_by, references, assignees);
        const workflow = await validateTaskTemplateReferences(taskSql, rule.workspace_id, references);
        const task = await createTaskRecordTx(taskSql, rule.workspace_id, rule.created_by, { title: typeof template.title === 'string' ? template.title : '', description: typeof template.description === 'string' ? template.description : null, priority: typeof template.priority === 'string' ? template.priority : 'MEDIUM', workflow_id: workflow.workflow_id, status_id: typeof template.status_id === 'string' ? template.status_id : workflow.status_id, team_id: typeof template.team_id === 'string' ? template.team_id : null, recurrence_rule_id: rule.id, start_at: scheduledFor.toISOString(), due_at: resolveSnapshotDueAt(scheduledFor, template, rule.timezone) }, workflow);
        await createTaskAssigneesTx(taskSql, rule.workspace_id, task.id, rule.created_by, assignees);
        await writeTaskHistoryTx(taskSql, task.id, rule.created_by, { recurrence_rule_id: rule.id, scheduled_for: scheduledFor.toISOString() });
        await taskSql`UPDATE task_history SET event_type='RECURRING_GENERATED' WHERE task_id=${task.id} AND event_type='CREATED'`;
        await taskSql`INSERT INTO recurrence_occurrences(workspace_id,recurrence_rule_id,scheduled_for,task_id) VALUES(${rule.workspace_id},${rule.id},${scheduledFor.toISOString()},${task.id})`;
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && 'constraint_name' in error && error.code === '23505' && error.constraint_name === 'recurrence_occurrences_recurrence_rule_id_scheduled_for_unique') return 'noop';
      const code = error instanceof Error ? error.message : '';
      if (['NOT_FOUND','FORBIDDEN','INVALID_TRANSITION','WORKFLOW_SCOPE_MISMATCH','STATUS_SCOPE_MISMATCH','TEAM_SCOPE_MISMATCH','CROSS_WORKSPACE_REFERENCE','VALIDATION_ERROR'].includes(code)) {
        await sql`UPDATE recurrence_rules SET is_active=false,rule_config=jsonb_set(rule_config,'{failure}',${JSON.stringify({ code, at: input.now.toISOString() })}::jsonb),updated_at=NOW() WHERE id=${rule.id}`;
        return 'noop';
      }
      throw error;
    }
    const nextRunAt = resolveNextOccurrence({ frequency: rule.frequency, intervalValue: rule.interval_value, timezone: rule.timezone, startAt: new Date(rule.start_at), endAt: rule.end_at ? new Date(rule.end_at) : null, occurrenceLimit: rule.occurrence_limit, generatedCount: rule.generated_count + 1, anchorDay: rule.anchor_day, latestGeneratedScheduledFor: scheduledFor });
    await sql`UPDATE recurrence_rules SET generated_count=generated_count+1,next_run_at=${nextRunAt?.toISOString() ?? null},updated_at=NOW() WHERE id=${rule.id}`;
    if (nextRunAt) await sql`INSERT INTO outbox_events(workspace_id,aggregate_type,aggregate_id,event_type,payload,available_at) VALUES(${rule.workspace_id},'recurrence_rule',${rule.id},'RECURRENCE_WAKEUP',${JSON.stringify({ recurrence_rule_id: rule.id })}::jsonb,${nextRunAt.toISOString()})`;
    return 'generated';
}
