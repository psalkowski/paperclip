import { and, eq, or, sql } from "drizzle-orm";
import { agentWakeupRequests, issueRecoveryActions, issues, type Db } from "@paperclipai/db";

/** A changes-requested decision wakes the executor named by `returnAssignee`,
 * while the stage stays on the reviewer who requested the changes. */
export const STAGE_RETURN_WAKE_ROLE = "executor";

export function blockedStageHandoffPredicate() {
  return and(
    eq(agentWakeupRequests.status, "skipped"),
    eq(agentWakeupRequests.reason, "execution_reconciliation_required"),
    sql`${agentWakeupRequests.payload}->'executionWait' is not null`,
    or(
      sql`${agentWakeupRequests.payload}->'executionWait'->>'recoveryActionId' is null`,
      sql`exists (select 1 from ${issueRecoveryActions}
        where ${issueRecoveryActions.companyId} = ${agentWakeupRequests.companyId}
          and ${issueRecoveryActions.id}::text = ${agentWakeupRequests.payload}->'executionWait'->>'recoveryActionId'
          and ${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'never_started')`,
    ),
    sql`${agentWakeupRequests.payload}->'executionWait'->>'readmittedAt' is null`,
    // The task must still wait on the same stage and participant.
    sql`${issues.executionState}->>'currentStageId' = ${agentWakeupRequests.payload}->'executionStage'->>'stageId'`,
    or(
      and(
        sql`${issues.executionState}->>'status' = 'pending'`,
        sql`${issues.executionState}->'currentParticipant'->>'agentId' = ${agentWakeupRequests.agentId}::text`,
        sql`${agentWakeupRequests.payload}->'executionStage'->>'wakeRole' is distinct from ${STAGE_RETURN_WAKE_ROLE}`,
      ),
      // A return wake stays valid only while the stage's own changes-requested
      // decision still waits on this executor; resubmitting moves the state on.
      and(
        sql`${issues.executionState}->>'status' = 'changes_requested'`,
        sql`${issues.executionState}->'returnAssignee'->>'agentId' = ${agentWakeupRequests.agentId}::text`,
        sql`${agentWakeupRequests.payload}->'executionStage'->>'wakeRole' = ${STAGE_RETURN_WAKE_ROLE}`,
      ),
    ),
  );
}

export async function hasBlockedStageHandoff(db: Db, companyId: string, issueId: string, agentId: string) {
  const [handoff] = await db
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .innerJoin(
      issues,
      and(
        eq(issues.companyId, agentWakeupRequests.companyId),
        sql`${issues.id}::text = ${agentWakeupRequests.payload}->>'issueId'`,
        eq(issues.assigneeAgentId, agentWakeupRequests.agentId),
      ),
    )
    .where(
      and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.agentId, agentId),
        eq(issues.id, issueId),
        blockedStageHandoffPredicate(),
      ),
    )
    .limit(1);
  return Boolean(handoff);
}
