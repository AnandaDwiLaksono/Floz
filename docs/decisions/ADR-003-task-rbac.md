# ADR-003 — Task RBAC R03

Status: approved product contract, Phase 13.4. Date: 2026-10-27.
Authority: user's approved D1–D7 implementation instruction; overrides proposal sections granting detail-edit rights to assignees/Field Workers.

## Permission contract

All grants require an active user, active workspace, ACTIVE workspace membership in that workspace. Roles are read server-side from workspace membership. Soft-deleted tasks are hidden.

| Action | ADMIN | MANAGER | MEMBER | FIELD_WORKER |
|---|---|---|---|---|
| Create | Workspace, valid team or personal | Managed/joined active team or personal | Joined active team or personal | Deny |
| Read | Workspace | Managed/joined team, creator or assignee | Joined team, creator or assignee | Assignee only |
| Edit details | Workspace | Managed team or creator | Creator only | Deny |
| Assign/reassign | Workspace, active workspace targets including cross-team | Managed team or creator; valid target scope | Creator; valid target scope | Deny |
| Status/complete/reopen | Valid workflow edge | Managed team, creator or assignee | Creator or assignee | Assignee only |
| Soft-delete | Workspace | Managed team only | Deny | Deny |

D1: managed teams use `teams.manager_user_id`; joining a team does not grant managerial mutations. Assignment grants no team-wide visibility.
D2: detail, list, pagination, Kanban, calendar, history, available transitions and linked collaboration enforce task visibility server-side.
D3: creator and every assignee are explicit relations; secondary assignees have the same status rights as primary. Status rights do not grant detail, deadline, team, workflow or assignment edits. Non-admin creation uses the initial active workflow status. No new task team/workflow-transfer API.
D4: non-admin team assignments target current team members with active workspace membership and active accounts; personal assignments target self or empty. Admin cross-team exceptions remain workspace-bound. Initial assignments use the same policy.
D5: archived teams retain historical read relations (current recorded manager/current membership, creator/assignee); non-admin mutations are denied. Former members with `left_at` set do not retain team-based reads. Admin mutations still obey existing reference/workflow validation; creating into an archived team remains rejected.
D6: Field Workers can view assigned tasks, execute valid status changes and existing explicitly permitted collaboration actions; cannot create, edit details, assign or delete.
D7: recurring creation uses creator create/assignment permissions. Generation revalidates creator, workspace, team, workflow and assignees transactionally. Permanent permission/reference failure rolls back the attempted occurrence, disables the rule and records `rule_config.failure` with code/time. It does not advance `generated_count`/`next_run_at`, rewrite historical tasks or retry indefinitely. Updating/stopping rules requires existing task assignment authority and template scope validation.

## API and consistency

Hidden, nonexistent, wrong-workspace and deleted resources: 404. Visible forbidden action: 403. Authorized stale version: 409. Invalid workflow edge: 422. Existing DTO malformed/unknown-field rejection remains 400. Invalid cross-workspace references remain semantic 422. Non-admin target outside the permitted team is forbidden (403).

Authorization and writes share a transaction; relevant workspace, user, membership, team and task relations are locked/revalidated. Denials/conflicts roll back task, assignments, history and outbox together. Existing workflow completion/archived-status escape semantics remain unchanged.

No schema, dependency, reporting, approval-decision, comment-ownership or mention-recipient policy change. Existing `POST .../assignments` remains; specification route-alignment alias is outside R03.

## Verification

Executable checks: `apps/api/test/task-rbac.integration.test.ts`, `apps/api/test/recurrence-collaboration-rbac.integration.test.ts`, `database/test/task-authorization.integration.test.ts`, `apps/worker/test/recurrence.integration.test.ts`, `apps/web/e2e/task-rbac.spec.ts`.
Runtime results and cleanup evidence are recorded separately in `D:/Portofolio/Floz/qa-134-r03-20261027`; test existence is not a PASS claim.
