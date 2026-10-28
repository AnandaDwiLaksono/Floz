import type { Sql, TransactionSql } from 'postgres';
import { validateTaskTemplateReferences, type TaskCreationInput, type TaskAssigneeInput } from './task-core.js';

export type TaskRole = 'ADMIN' | 'MANAGER' | 'MEMBER' | 'FIELD_WORKER';
export type TaskAction = 'view' | 'edit' | 'assign' | 'status' | 'delete';
type TaskFact = { id: string; team_id: string | null; creator_id: string; version: number; workflow_id: string; status_id: string; team_active: boolean | null; manager_user_id: string | null; joined: boolean; assigned: boolean };

// Alias t is intentionally fixed: callers embed this predicate in their task list SQL.
export function taskVisibilitySql(sql: Sql | TransactionSql, workspaceId: string, actorId: string) {
  return sql`(
    t.workspace_id=${workspaceId} AND t.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM workspaces w JOIN workspace_memberships wm ON wm.workspace_id=w.id AND wm.user_id=${actorId} AND wm.status='ACTIVE' JOIN users u ON u.id=wm.user_id AND u.is_active JOIN roles r ON r.id=wm.role_id WHERE w.id=${workspaceId} AND w.is_active AND (
      r.code='ADMIN' OR
      (r.code='FIELD_WORKER' AND EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id=t.id AND ta.user_id=${actorId})) OR
      (r.code IN ('MANAGER','MEMBER') AND (
        t.creator_id=${actorId} OR EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id=t.id AND ta.user_id=${actorId}) OR
        EXISTS (SELECT 1 FROM teams team WHERE team.id=t.team_id AND team.workspace_id=w.id AND (
          (r.code='MANAGER' AND team.manager_user_id=${actorId}) OR
          EXISTS (SELECT 1 FROM team_memberships tm WHERE tm.team_id=team.id AND tm.user_id=${actorId} AND tm.left_at IS NULL)
        ))
      ))
    ))
  )`;
}

async function actorTx(sql: TransactionSql, workspaceId: string, actorId: string): Promise<TaskRole | null> {
  const workspace = (await sql<{ id: string }[]>`SELECT id FROM workspaces WHERE id=${workspaceId} AND is_active FOR SHARE`)[0];
  if (!workspace) return null;
  const user = (await sql<{ id: string }[]>`SELECT id FROM users WHERE id=${actorId} AND is_active FOR SHARE`)[0];
  if (!user) return null;
  const membership = (await sql<{ code: string }[]>`SELECT r.code FROM workspace_memberships wm JOIN roles r ON r.id=wm.role_id WHERE wm.workspace_id=${workspaceId} AND wm.user_id=${actorId} AND wm.status='ACTIVE' FOR SHARE OF wm,r`)[0];
  return ['ADMIN','MANAGER','MEMBER','FIELD_WORKER'].includes(membership?.code ?? '') ? membership.code as TaskRole : null;
}

export async function authorizeTaskTx(sql: TransactionSql, workspaceId: string, actorId: string, taskId: string, action: TaskAction) {
  const role = await actorTx(sql, workspaceId, actorId);
  if (!role) throw new Error('NOT_FOUND');
  const task = (await sql<TaskFact[]>`
    SELECT t.id,t.team_id,t.creator_id,t.version,t.workflow_id,t.status_id,team.is_active AS team_active,team.manager_user_id,
      EXISTS(SELECT 1 FROM team_memberships tm WHERE tm.team_id=t.team_id AND tm.user_id=${actorId} AND tm.left_at IS NULL) AS joined,
      EXISTS(SELECT 1 FROM task_assignees ta WHERE ta.task_id=t.id AND ta.user_id=${actorId}) AS assigned
    FROM tasks t LEFT JOIN teams team ON team.id=t.team_id AND team.workspace_id=${workspaceId}
    WHERE t.id=${taskId} AND t.workspace_id=${workspaceId} AND t.deleted_at IS NULL
    FOR UPDATE OF t`)[0];
  if (!task) throw new Error('NOT_FOUND');
  if (task.team_id) {
    await sql`SELECT id FROM teams WHERE id=${task.team_id} AND workspace_id=${workspaceId} FOR SHARE`;
    await sql`SELECT id FROM team_memberships WHERE team_id=${task.team_id} AND user_id=${actorId} FOR SHARE`;
    // Re-read computed relations after locks; the first snapshot may predate a revocation.
    const current = (await sql<TaskFact[]>`
      SELECT t.id,t.team_id,t.creator_id,t.version,t.workflow_id,t.status_id,team.is_active AS team_active,team.manager_user_id,
        EXISTS(SELECT 1 FROM team_memberships tm WHERE tm.team_id=t.team_id AND tm.user_id=${actorId} AND tm.left_at IS NULL) AS joined,
        EXISTS(SELECT 1 FROM task_assignees ta WHERE ta.task_id=t.id AND ta.user_id=${actorId}) AS assigned
      FROM tasks t LEFT JOIN teams team ON team.id=t.team_id AND team.workspace_id=${workspaceId} WHERE t.id=${taskId}`)[0];
    if (current) Object.assign(task, current);
  }
  const manager = role === 'MANAGER' && task.team_id !== null && task.manager_user_id === actorId;
  const member = task.team_id !== null && task.joined;
  const visible = role === 'ADMIN' || role === 'FIELD_WORKER' && task.assigned || (role === 'MANAGER' || role === 'MEMBER') && (task.creator_id === actorId || task.assigned || manager || member);
  if (!visible) throw new Error('NOT_FOUND');
  const active = !task.team_id || task.team_active;
  const permitted = action === 'view' || role === 'ADMIN' || Boolean(active && (
    role === 'MANAGER' && (action === 'delete' ? manager : action === 'status' ? manager || task.creator_id === actorId || task.assigned : manager || task.creator_id === actorId) ||
    role === 'MEMBER' && (action === 'edit' || action === 'assign' ? task.creator_id === actorId : action === 'status' && (task.creator_id === actorId || task.assigned)) ||
    role === 'FIELD_WORKER' && action === 'status' && task.assigned
  ));
  if (!permitted) throw new Error('FORBIDDEN');
  return { ...task, role };
}

export async function validateTaskAssignmentTx(sql: TransactionSql, workspaceId: string, actorId: string, role: TaskRole, teamId: string | null, assignees: TaskAssigneeInput[]) {
  // The role parameter is only a claimed role: always resolve and lock the actual membership.
  const actual = await actorTx(sql, workspaceId, actorId);
  if (!actual) throw new Error('NOT_FOUND');
  if (actual !== role || actual === 'FIELD_WORKER') throw new Error('FORBIDDEN');
  if (teamId) {
    if (!(await sql`SELECT id FROM teams WHERE id=${teamId} AND workspace_id=${workspaceId} AND (is_active OR ${actual === 'ADMIN'}) FOR SHARE`)[0]) throw new Error('FORBIDDEN');
    // Reassignment callers authorize the task first; creators may be outside its team.
  }
  if (assignees.filter(a => a.is_primary).length > 1 || new Set(assignees.map(a => a.user_id)).size !== assignees.length) throw new Error('VALIDATION_ERROR');
  for (const assignee of assignees) {
    if (!teamId && actual !== 'ADMIN' && assignee.user_id !== actorId) throw new Error('FORBIDDEN');
    const user = (await sql`SELECT id FROM users WHERE id=${assignee.user_id} AND is_active FOR SHARE`)[0];
    const member = (await sql`SELECT id FROM workspace_memberships WHERE workspace_id=${workspaceId} AND user_id=${assignee.user_id} AND status='ACTIVE' FOR SHARE`)[0];
    if (!user || !member) throw new Error('CROSS_WORKSPACE_REFERENCE');
    if (teamId && actual !== 'ADMIN' && !(await sql`SELECT id FROM team_memberships WHERE team_id=${teamId} AND user_id=${assignee.user_id} AND left_at IS NULL FOR SHARE`)[0]) throw new Error('FORBIDDEN');
  }
  return { role: actual };
}

export async function authorizeTaskCreateTx(sql: TransactionSql, workspaceId: string, actorId: string, input: TaskCreationInput, assignees: TaskAssigneeInput[]) {
  const role = await actorTx(sql, workspaceId, actorId);
  if (!role) throw new Error('NOT_FOUND');
  if (role === 'FIELD_WORKER') throw new Error('FORBIDDEN');
  if (input.team_id) {
    const team = (await sql<{ manager_user_id: string | null }[]>`SELECT manager_user_id FROM teams WHERE id=${input.team_id} AND workspace_id=${workspaceId} AND is_active FOR SHARE`)[0];
    if (!team) throw new Error('FORBIDDEN');
    if (role !== 'ADMIN' && !(role === 'MANAGER' && team.manager_user_id === actorId) && !(await sql`SELECT id FROM team_memberships WHERE team_id=${input.team_id} AND user_id=${actorId} AND left_at IS NULL FOR SHARE`)[0]) throw new Error('FORBIDDEN');
  }
  await validateTaskAssignmentTx(sql, workspaceId, actorId, role, input.team_id ?? null, assignees);
  const workflow = await validateTaskTemplateReferences(sql, workspaceId, input);
  if (role !== 'ADMIN' && input.status_id && input.status_id !== (await sql<{ id: string }[]>`SELECT id FROM task_statuses WHERE workflow_id=${workflow.workflow_id} AND is_initial AND is_active`)[0]?.id) throw new Error('INVALID_TRANSITION');
  return { role, ...workflow };
}
