import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { heartbeatService } from "../services/heartbeat.js";
import { terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const afterHandoffRead = vi.hoisted(() => ({ hook: null as null | (() => Promise<void>) }));
vi.mock("../services/blocked-stage-handoff.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/blocked-stage-handoff.js")>();
  return {
    ...actual,
    hasBlockedStageHandoff: async (...args: Parameters<typeof actual.hasBlockedStageHandoff>) => {
      const saved = await actual.hasBlockedStageHandoff(...args);
      const hook = afterHandoffRead.hook;
      afterHandoffRead.hook = null;
      await hook?.();
      return saved;
    },
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("an approver's run cancelled before it started because the executor's lease was still held", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-never-started-stage-run-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.update(companies).set({ status: "paused" });
    await vi.waitFor(() => db.execute(sql`TRUNCATE TABLE companies CASCADE`), { timeout: 20_000, interval: 500 });
    await db.delete(authUsers);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function boardApp(companyId: string) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId: "board-user",
        source: "session",
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "operator" }],
        isInstanceAdmin: false,
      };
      next();
    });
    testApp.use("/api", issueRoutes(db, {} as any, {}));
    testApp.use(errorHandler);
    return testApp;
  }

  async function seedPendingApproval() {
    const companyId = randomUUID();
    const approverId = randomUUID();
    const executorId = randomUUID();
    const issueId = randomUUID();
    const stageId = randomUUID();
    const executorRunId = randomUUID();
    const earlierApproverRunId = randomUUID();
    const approver = { type: "agent" as const, agentId: approverId, userId: null };
    const executor = { type: "agent" as const, agentId: executorId, userId: null };
    await db.insert(companies).values({
      id: companyId,
      name: "Approval Test Company",
      issuePrefix: "NST",
      defaultResponsibleUserId: "board-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: "board-user",
      name: "Board",
      email: "board@fixture.invalid",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "board-user",
      status: "active",
      membershipRole: "operator",
    });
    await db.insert(agents).values([
      {
        id: approverId,
        companyId,
        name: "Approver",
        role: "devops",
        status: "idle",
        adapterType: "process",
        adapterConfig: { command: process.execPath, args: ["-e", "setTimeout(() => {}, 1000)"] },
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
        permissions: {},
      },
      {
        id: executorId,
        companyId,
        name: "Executor",
        role: "engineer",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
        permissions: {},
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: "NST-1",
      issueNumber: 1,
      title: "Approval flow",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: approverId,
      executionPolicy: {
        mode: "normal",
        commentRequired: false,
        stages: [
          {
            id: stageId,
            type: "approval",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: approverId }],
          },
        ],
      } as any,
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "approval",
        currentParticipant: approver,
        returnAssignee: executor,
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    const acknowledgedHandoff = {
      reassignmentStopConfirmed: true,
      reassignmentRequestedByRun: true,
      executionCancellation: { state: "acknowledged" },
    };
    await db.insert(heartbeatRuns).values([
      {
        id: earlierApproverRunId,
        companyId,
        agentId: approverId,
        runtimeMode: "legacy",
        status: "cancelled",
        errorCode: "issue_reassigned",
        runnerProfileJson: { adapterDispatch: { adapterType: "process" } },
        contextSnapshot: { issueId, taskId: issueId },
        resultJson: acknowledgedHandoff,
        createdAt: new Date(Date.now() - 120_000),
        startedAt: new Date(Date.now() - 120_000),
        finishedAt: new Date(Date.now() - 110_000),
      },
      {
        id: executorRunId,
        companyId,
        agentId: executorId,
        runtimeMode: "legacy",
        status: "cancelled",
        errorCode: "issue_reassigned",
        runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
        contextSnapshot: { issueId, taskId: issueId },
        resultJson: acknowledgedHandoff,
        createdAt: new Date(Date.now() - 100_000),
        startedAt: new Date(Date.now() - 100_000),
        finishedAt: new Date(),
      },
    ]);
    const [lease] = await db
      .insert(environmentLeases)
      .values({ companyId, issueId, heartbeatRunId: executorRunId, status: "active", provider: "ssh" })
      .returning();
    return { companyId, approverId, executorRunId, issueId, stageId, earlierApproverRunId, leaseId: lease.id };
  }

  type Seeded = Awaited<ReturnType<typeof seedPendingApproval>>;

  async function queueApproverRun(seeded: Seeded, retryAttempt: number) {
    const retry =
      retryAttempt > 0
        ? {
            retryOfRunId: seeded.earlierApproverRunId,
            scheduledRetryAttempt: retryAttempt,
            scheduledRetryReason: "transient_failure",
          }
        : {};
    const [queued] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: seeded.companyId,
        agentId: seeded.approverId,
        runtimeMode: "legacy",
        status: "queued",
        invocationSource: "automation",
        triggerDetail: "system",
        scopeKind: "issue",
        issueId: seeded.issueId,
        ...retry,
        contextSnapshot: { issueId: seeded.issueId, taskId: seeded.issueId, wakeReason: "execution_approval_requested" },
      })
      .returning();
    return queued.id;
  }

  async function handStageToApprover(seeded: Seeded) {
    const executionStage = {
      stageId: seeded.stageId,
      stageType: "approval",
      wakeRole: "approver",
      reviewRequest: null,
      allowedActions: ["approve", "request_changes"],
      currentParticipant: { type: "agent", agentId: seeded.approverId, userId: null },
    };
    const reason = "execution_approval_requested";
    await heartbeatService(db).wakeup(seeded.approverId, {
      source: "assignment",
      triggerDetail: "system",
      reason,
      payload: { issueId: seeded.issueId, mutation: "update", executionStage, interruptedRunId: seeded.executorRunId },
      contextSnapshot: {
        issueId: seeded.issueId,
        taskId: seeded.issueId,
        wakeReason: reason,
        source: "issue.execution_stage",
        executionStage,
      },
    });
    const [skipped] = await db
      .select()
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.agentId, seeded.approverId), eq(agentWakeupRequests.status, "skipped")));
    expect(skipped).toMatchObject({ reason: "execution_reconciliation_required" });
  }

  async function passCleanupDelay(seeded: Seeded) {
    await db
      .update(agentWakeupRequests)
      .set({ updatedAt: new Date(0) })
      .where(eq(agentWakeupRequests.agentId, seeded.approverId));
  }

  async function approverStartsOnce(seeded: Seeded, since: Date) {
    const heartbeat = heartbeatService(db);
    await passCleanupDelay(seeded);
    await heartbeat.resumeQueuedRuns();
    await sweep();
    const started = await vi.waitFor(async () => {
      const runs = await approverRunsStartedSince(seeded, since);
      expect(runs).toHaveLength(1);
      return runs[0];
    }, 20_000);
    expect(started.contextSnapshot).toMatchObject({
      wakeReason: "execution_approval_requested",
      executionStage: { stageId: seeded.stageId, stageType: "approval", wakeRole: "approver" },
    });
    await heartbeat.waitForRunExecutionDrain(started.id);
  }

  async function releaseLease(seeded: Seeded) {
    await db
      .update(environmentLeases)
      .set({ status: "released", releasedAt: new Date(), cleanupStatus: "succeeded" })
      .where(eq(environmentLeases.id, seeded.leaseId));
  }

  const approverRunsWaiting = (seeded: Seeded) =>
    db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.agentId, seeded.approverId),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${seeded.issueId}`,
          inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]),
        ),
      );

  const approverRunsStartedSince = (seeded: Seeded, since: Date) =>
    db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.agentId, seeded.approverId),
          gt(heartbeatRuns.createdAt, since),
          isNotNull(heartbeatRuns.startedAt),
        ),
      );

  async function sweep() {
    await heartbeatService(db).reconcileStrandedAssignedIssues();
    await settleUnrecoverableExecutions(db);
  }

  it("lets only the skipped hand-off wake the approver, once the lease is released", async () => {
    const seeded = await seedPendingApproval();
    const before = new Date();
    await handStageToApprover(seeded);

    await sweep();
    await sweep();
    expect(await approverRunsWaiting(seeded)).toEqual([]);

    await releaseLease(seeded);
    await approverStartsOnce(seeded, before);
  }, 60_000);

  it.each([{ retryAttempt: 0 }, { retryAttempt: 2 }])(
    "opens no hold for a run refused before it started (retry attempt $retryAttempt)",
    async ({ retryAttempt }) => {
      const seeded = await seedPendingApproval();
      const heartbeat = heartbeatService(db);
      await handStageToApprover(seeded);
      const runId = await queueApproverRun(seeded, retryAttempt);
      await heartbeat.resumeQueuedRuns();
      const [refused] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(refused).toMatchObject({
        status: "cancelled",
        errorCode: "execution_reconciliation_required",
        startedAt: null,
      });

      await sweep();
      await sweep();
      const holds = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, seeded.issueId));
      expect(holds).toEqual([]);
      const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
      expect(issue.status).toBe("in_review");

      await releaseLease(seeded);
      await approverStartsOnce(seeded, refused.createdAt);
    },
    60_000,
  );

  async function refuseApproverRun(seeded: Seeded) {
    const runId = await queueApproverRun(seeded, 0);
    await heartbeatService(db).resumeQueuedRuns();
    const [refused] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(refused).toMatchObject({ status: "cancelled", errorCode: "execution_reconciliation_required" });
    return refused;
  }

  it("never retries a refused run whose stage the board withdrew", async () => {
    const seeded = await seedPendingApproval();
    await handStageToApprover(seeded);
    await refuseApproverRun(seeded);
    await request(boardApp(seeded.companyId))
      .patch(`/api/issues/${seeded.issueId}`)
      .send({ status: "in_progress" })
      .expect(200);

    await releaseLease(seeded);
    await sweep();
    expect(await approverRunsWaiting(seeded)).toEqual([]);
  }, 60_000);

  it("never retries a refused run whose hand-off another pass already admitted", async () => {
    const seeded = await seedPendingApproval();
    await handStageToApprover(seeded);
    await refuseApproverRun(seeded);
    await db
      .update(agentWakeupRequests)
      .set({ payload: sql`jsonb_set(${agentWakeupRequests.payload}, '{executionWait,readmittedAt}', '"admitted"')` })
      .where(
        and(
          eq(agentWakeupRequests.agentId, seeded.approverId),
          eq(agentWakeupRequests.reason, "execution_reconciliation_required"),
        ),
      );

    await releaseLease(seeded);
    await sweep();
    expect(await approverRunsWaiting(seeded)).toEqual([]);
  }, 60_000);

  it("opens no hold on a refused run once its hand-off is queued behind other work", async () => {
    const seeded = await seedPendingApproval();
    const before = new Date();
    await handStageToApprover(seeded);
    const refused = await refuseApproverRun(seeded);
    const [otherWork] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: seeded.companyId,
        agentId: seeded.approverId,
        status: "running",
        contextSnapshot: { issueId: randomUUID() },
      })
      .returning();
    await releaseLease(seeded);
    await passCleanupDelay(seeded);
    await heartbeatService(db).resumeQueuedRuns();
    expect(await approverRunsWaiting(seeded)).toHaveLength(1);

    await terminalizeLegacyExecution({ db, run: refused, status: refused.status });
    expect(await getExecutionBlocker(db, seeded.companyId, seeded.issueId)).toBeNull();

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, otherWork.id));
    await approverStartsOnce(seeded, before);
  }, 60_000);

  it("refuses to schedule a retry of a refused run even while its hand-off is saved", async () => {
    const seeded = await seedPendingApproval();
    await handStageToApprover(seeded);
    const refused = await refuseApproverRun(seeded);

    await heartbeatService(db).scheduleBoundedRetry(refused.id);
    expect(await approverRunsWaiting(seeded)).toEqual([]);
  }, 60_000);

  it("keeps the hold on a refused run that nothing replaced", async () => {
    const seeded = await seedPendingApproval();
    const refused = await refuseApproverRun(seeded);
    await releaseLease(seeded);

    await terminalizeLegacyExecution({ db, run: refused, status: refused.status });
    expect(await getExecutionBlocker(db, seeded.companyId, seeded.issueId)).not.toBeNull();
  }, 60_000);

  it("schedules no retry when its hold is settled in the middle of a sweep", async () => {
    const seeded = await seedPendingApproval();
    const refused = await refuseApproverRun(seeded);
    await releaseLease(seeded);
    await db.insert(issueRecoveryActions).values({
      companyId: seeded.companyId,
      sourceIssueId: seeded.issueId,
      kind: "active_run_watchdog",
      status: "resolved",
      outcome: "blocked",
      ownerType: "board",
      returnOwnerAgentId: seeded.approverId,
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${refused.id}`,
      nextAction: "Automatic recovery stopped.",
      resolvedAt: new Date(),
      evidence: { runId: refused.id, automaticRecovery: { runId: refused.id, replay: "blocked" } },
    });
    await handStageToApprover(seeded);

    afterHandoffRead.hook = () => settleUnrecoverableExecutions(db);
    await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect(await approverRunsWaiting(seeded)).toEqual([]);
  }, 60_000);

  it("delivers a hand-off saved against a hold that no sweep had settled yet", async () => {
    const seeded = await seedPendingApproval();
    const before = new Date();
    const refused = await refuseApproverRun(seeded);
    await releaseLease(seeded);
    await db.insert(issueRecoveryActions).values({
      companyId: seeded.companyId,
      sourceIssueId: seeded.issueId,
      kind: "active_run_watchdog",
      status: "active",
      ownerType: "board",
      returnOwnerAgentId: seeded.approverId,
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${refused.id}`,
      nextAction: "Inspect the stopped provider.",
      evidence: { runId: refused.id, originalFailureCode: "execution_reconciliation_required" },
    });
    await handStageToApprover(seeded);

    await settleUnrecoverableExecutions(db);
    await approverStartsOnce(seeded, before);
  }, 60_000);

  it.each([
    { refusedRun: "never started", cleared: true },
    { refusedRun: "blocked a later hand-off", cleared: true },
    { refusedRun: "started", cleared: false },
    { refusedRun: "held its own lease", cleared: false },
    { refusedRun: "recorded a tool call", cleared: false },
  ])(
    "a settled hold left by a refused run that $refusedRun: cleared = $cleared",
    async ({ refusedRun, cleared }) => {
      const seeded = await seedPendingApproval();
      const handedOffAfterHold = refusedRun === "blocked a later hand-off";
      if (!handedOffAfterHold) await handStageToApprover(seeded);
      await releaseLease(seeded);
      const runId = await queueApproverRun(seeded, 2);
      await db
        .update(heartbeatRuns)
        .set({
          status: "cancelled",
          startedAt: refusedRun === "started" ? new Date() : null,
          finishedAt: new Date(),
          errorCode: "execution_reconciliation_required",
          resultJson: {
            stopReason: "execution_reconciliation_required",
            timeoutSource: "stale_queued_run_gate",
            executionWait: { issueId: seeded.issueId, recoveryActionId: null },
          },
        })
        .where(eq(heartbeatRuns.id, runId));
      if (refusedRun === "held its own lease") {
        await db.insert(environmentLeases).values({
          companyId: seeded.companyId,
          issueId: seeded.issueId,
          heartbeatRunId: runId,
          status: "released",
          provider: "local",
          releasedAt: new Date(),
          cleanupStatus: "succeeded",
        });
      }
      const eventType = refusedRun === "recorded a tool call" ? "tool_call" : "lifecycle";
      await db.insert(heartbeatRunEvents).values({
        companyId: seeded.companyId,
        runId,
        agentId: seeded.approverId,
        seq: 1000,
        eventType,
        stream: "system",
        level: "info",
        message: "event",
      });
      await db.insert(issueRecoveryActions).values({
        companyId: seeded.companyId,
        sourceIssueId: seeded.issueId,
        kind: "active_run_watchdog",
        status: "resolved",
        outcome: "blocked",
        ownerType: "board",
        returnOwnerAgentId: seeded.approverId,
        cause: "legacy_execution_requires_reconciliation",
        fingerprint: `legacy-execution:${runId}`,
        nextAction: "Automatic recovery stopped.",
        resolvedAt: new Date(),
        evidence: {
          runId,
          originalFailureCode: "execution_reconciliation_required",
          automaticRecovery: { policy: "preserve_without_replay_v1", runId, replay: "blocked" },
        },
      });
      if (handedOffAfterHold) await handStageToApprover(seeded);
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, seeded.issueId));

      await settleUnrecoverableExecutions(db);
      expect(await getExecutionBlocker(db, seeded.companyId, seeded.issueId)).not.toBeNull();

      await request(boardApp(seeded.companyId))
        .patch(`/api/issues/${seeded.issueId}`)
        .send({ status: "in_review" })
        .expect(200);
      await settleUnrecoverableExecutions(db);
      expect((await getExecutionBlocker(db, seeded.companyId, seeded.issueId)) === null).toBe(cleared);

      const handedBackAt = new Date();
      if (cleared) {
        await approverStartsOnce(seeded, handedBackAt);
        return;
      }
      await passCleanupDelay(seeded);
      await heartbeatService(db).resumeQueuedRuns();
      await sweep();
      expect(await approverRunsWaiting(seeded)).toEqual([]);
      expect(await approverRunsStartedSince(seeded, handedBackAt)).toEqual([]);
    },
    60_000,
  );
});
