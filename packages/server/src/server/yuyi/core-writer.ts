import { appendTaskRecord, appendTaskStatus, closeTask, readTask } from "@qianji/core/task-record";
import type { A2ATaskState, TurnOutcome } from "@qianji/protocol";
import { truncateWords } from "./report-normalize.js";
import { canTransition, deriveStage, stageToCoreWrite } from "./task-stage.js";
import type { StageFacts, TicketStage } from "./task-stage.js";
import type { ProjectionRow, TasksProjectionStore } from "./tasks-projection.js";

export interface DispatchInput {
  taskId: string;
  workerId: string;
  title: string;
  scope: string;
  threadKey: string;
  basis?: string;
  routerReason?: string;
  originTriggerId?: string;
  parentTaskId?: string;
  groupKey?: string;
  queued?: boolean;
  clarifyQuestion?: string;
  clarifyOptions?: Array<{ label: string; action: string }>;
}

export interface ReportInput {
  workerId: string;
  kind: "ready" | "waiting" | "failed";
  text: string;
  cause?: string;
  question?: string;
  options?: Array<{ label: string; action: string }>;
  expiresAt?: number;
  /** v3 G6（§3.2c CAS）：调用方声明期望的当前阶段，不匹配即拒并返回当前态 */
  expectedStage?: TicketStage;
}

export interface TurnInput {
  workerId: string;
  replyTo: string;
  state: "running" | "ended";
  // G25：与 core turn 事件取值域同源（protocol.ts:676 TURN_OUTCOMES），不再 as never 逃逸
  outcome?: TurnOutcome | "unknown" | "cancelled";
}

export interface AnswerInput {
  answer: string;
  action?: string;
}

export type WriteResult = { ok: true; row: ProjectionRow } | { ok: false; reason: string };

/**
 * 工单生命周期写入门面（v3 §5.1）：core 所有者写入先、投影后、副作用意图随行（Outbox）。
 * 阶段由 deriveStage 导出，core status/phase 按映射写入且同态跳过（core 状态机无自转移）。
 */
export class TicketWriter {
  private effectCounter = 0;

  constructor(
    private readonly store: TasksProjectionStore,
    private readonly now: () => number = Date.now,
  ) {}

  async dispatch(input: DispatchInput): Promise<ProjectionRow> {
    const at = this.now();
    appendTaskRecord(input.taskId, {
      kind: "created",
      taskId: input.taskId,
      owner: { name: "owner" },
      ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      at,
    });
    appendTaskRecord(input.taskId, {
      kind: "mandate",
      title: input.title,
      scope: input.scope,
      basis: input.basis ?? "explicit",
      // v3 G5（§2 原则 1）：派单理由 ≤30 词硬限
      routerReason: input.routerReason ? truncateWords(input.routerReason, 30) : undefined,
      originTriggerId: input.originTriggerId,
      threadKey: input.threadKey,
    });
    appendTaskRecord(input.taskId, { kind: "assign", assignee: input.workerId, phase: "pending" });
    appendTaskStatus(input.taskId, { state: "working", by: "desk" });
    if (input.queued) appendTaskRecord(input.taskId, { kind: "phase", name: "queued" });
    if (input.clarifyQuestion) {
      // §4.5/F4：澄清票 10min 超时自动派单（对账扫描依据）
      const clarifyExpiresAt = at + 10 * 60_000;
      appendTaskRecord(input.taskId, {
        kind: "question",
        cause: "router-clarify",
        question: input.clarifyQuestion,
        expiresAt: clarifyExpiresAt,
      });
      appendTaskStatus(input.taskId, { state: "input-required", by: "desk" });
      appendTaskRecord(input.taskId, { kind: "phase", name: "answer", note: "router-clarify" });
    }
    return this.store.update(
      input.taskId,
      {
        title: input.title,
        threadKey: input.threadKey,
        groupKey: input.groupKey,
        parentTaskId: input.parentTaskId,
        mandate: {
          strength: "explicit",
          scope: input.scope,
          basis: input.basis ?? "explicit",
          routerReason: input.routerReason,
          originTriggerId: input.originTriggerId,
        },
        stage: input.queued ? "queued" : input.clarifyQuestion ? "person/answer" : "working",
        assignments: [
          { workerId: input.workerId, replyTo: input.originTriggerId ?? "", state: "pending" },
        ],
        pendingQuestion: input.clarifyQuestion
          ? {
              cause: "router-clarify",
              question: input.clarifyQuestion,
              options: input.clarifyOptions,
              askedAt: at,
              // §4.5/F4：澄清票 10min 超时自动派单
              expiresAt: at + 10 * 60_000,
            }
          : undefined,
        createdAt: at,
      },
      {
        // clarify 票无 workerId，不挂 deliver（等 answer 派单时再挂）；仅 SSE 通知出卡
        effects: [
          ...(input.clarifyQuestion
            ? []
            : [{ kind: "deliver" as const, key: `${input.taskId}:dispatch` }]),
          { kind: "sse" as const, key: `${input.taskId}:create` },
        ],
      },
    );
  }

  async applyReport(taskId: string, report: ReportInput, facts: StageFacts): Promise<WriteResult> {
    const current = this.store.get(taskId);
    if (!current) return { ok: false, reason: "unknown_ticket" };
    const target = deriveStage(facts, this.now());
    if (!canTransition(current.stage as TicketStage, target, report.expectedStage))
      return { ok: false, reason: "cas_rejected" };
    const at = this.now();
    const coreWrite = appendTaskRecord(taskId, {
      kind: "report",
      workerId: report.workerId,
      state: report.kind,
      text: report.text,
      cause: report.cause,
      at,
    });
    if (!coreWrite.ok) return { ok: false, reason: coreWrite.reason ?? "core_rejected" };
    if (report.kind === "waiting" && report.question) {
      appendTaskRecord(taskId, {
        kind: "question",
        cause: "worker-question",
        question: report.question,
        options: report.options,
        expiresAt: report.expiresAt,
        at,
      });
    }
    this.writeStage(taskId, target, report.cause);
    const ends = target === "idle" || target === "closed";
    const row = await this.store.update(
      taskId,
      (prev) => ({
        ...prev,
        stage: target,
        stageHistory: [
          ...(prev.stageHistory ?? []),
          { from: prev.stage, to: target, cause: report.cause, at },
        ],
        reports: [
          ...(prev.reports ?? []),
          { workerId: report.workerId, kind: report.kind, text: report.text, at },
        ],
        pendingQuestion:
          report.kind === "waiting" && report.question
            ? {
                cause: "worker-question",
                question: report.question,
                options: report.options,
                askedAt: at,
                expiresAt: report.expiresAt,
              }
            : prev.pendingQuestion,
        endedAt: target === "idle" ? at : prev.endedAt,
      }),
      {
        effects: [
          { kind: "sse", key: `${taskId}:report:${++this.effectCounter}` },
          // F21：票结束释放未 ack/未投递的 attached Trigger（service drain 时重路由/唤醒）
          ...(ends ? [{ kind: "release" as const, key: `${taskId}:release` }] : []),
        ],
      },
    );
    return { ok: true, row };
  }

  async applyTurn(taskId: string, turn: TurnInput, facts: StageFacts): Promise<WriteResult> {
    const current = this.store.get(taskId);
    if (!current) return { ok: false, reason: "unknown_ticket" };
    const at = this.now();
    const coreWrite = appendTaskRecord(taskId, {
      kind: "turn",
      workerId: turn.workerId,
      replyTo: turn.replyTo,
      state: turn.state,
      outcome: turn.outcome,
      at,
    });
    if (!coreWrite.ok) return { ok: false, reason: coreWrite.reason ?? "core_rejected" };
    const target = deriveStage(facts, this.now());
    this.writeStage(taskId, target);
    const row = await this.store.update(taskId, (prev) => {
      const assignments = [...(prev.assignments ?? [])];
      const index = assignments.findIndex(
        (a) => a.workerId === turn.workerId && a.replyTo === turn.replyTo,
      );
      const entry = {
        workerId: turn.workerId,
        replyTo: turn.replyTo,
        state: turn.state,
        startedAt: turn.state === "running" ? at : (assignments[index]?.startedAt ?? at),
        endedAt: turn.state === "ended" ? at : undefined,
        outcome: turn.outcome,
      };
      if (index >= 0) assignments[index] = entry;
      else assignments.push(entry);
      return { ...prev, assignments, stage: target };
    });
    return { ok: true, row };
  }

  async answer(taskId: string, input: AnswerInput): Promise<WriteResult> {
    const current = this.store.get(taskId);
    if (!current) return { ok: false, reason: "unknown_ticket" };
    const question = current.pendingQuestion;
    if (!question || question.answeredAt) return { ok: false, reason: "no_pending_question" };
    const at = this.now();
    if (question.cause === "router-clarify") {
      if (input.action === "cancel") return this.close(taskId, "clarify-cancelled");
      const workerId = input.action?.startsWith("dispatch:")
        ? input.action.slice("dispatch:".length)
        : undefined;
      if (!workerId) return { ok: false, reason: "invalid_clarify_action" };
      appendTaskRecord(taskId, {
        kind: "mandate",
        title: current.title ?? "澄清后派单",
        scope: current.mandate?.scope ?? "",
        basis: "explicit",
        routerReason: "clarify-answer",
        originTriggerId: current.mandate?.originTriggerId,
        threadKey: current.threadKey,
      });
      appendTaskRecord(taskId, { kind: "assign", assignee: workerId, phase: "pending" });
      this.writeStage(taskId, "working");
      const row = await this.store.update(
        taskId,
        (prev) => ({
          ...prev,
          stage: "working",
          mandate: prev.mandate
            ? { ...prev.mandate, basis: "explicit", routerReason: "clarify-answer" }
            : prev.mandate,
          assignments: [
            ...(prev.assignments ?? []),
            { workerId, replyTo: prev.mandate?.originTriggerId ?? "", state: "pending" },
          ],
          pendingQuestion: { ...question, answeredAt: at },
        }),
        {
          effects: [
            {
              // 澄清后派单必须携带 payload（message+workerId）——deliverTicket 无 payload 直接跳过
              kind: "deliver",
              key: `${taskId}:dispatch`,
              payload: {
                workerId,
                message: {
                  id: current.mandate?.originTriggerId ?? `${taskId}-clarify`,
                  mode: "notify",
                  text: current.mandate?.scope ?? current.title ?? "",
                  from: {
                    name: "owner",
                    device: "yuyi-desk",
                    sessionID: "owner:router",
                  },
                  to: { target: workerId },
                  time: at,
                  taskId,
                  expectReply: true,
                },
              },
            },
            { kind: "sse", key: `${taskId}:clarify-dispatch` },
          ],
        },
      );
      return { ok: true, row };
    }
    appendTaskRecord(taskId, {
      kind: "question",
      cause: "worker-question",
      question: question.question,
      answeredAt: at,
      answer: input.answer,
    });
    this.writeStage(taskId, "working");
    const row = await this.store.update(
      taskId,
      (prev) => ({
        ...prev,
        stage: "working",
        pendingQuestion: { ...question, answeredAt: at },
      }),
      {
        effects: [
          { kind: "deliver", key: `${taskId}:answer:${++this.effectCounter}` },
          { kind: "sse", key: `${taskId}:answer` },
        ],
      },
    );
    return { ok: true, row };
  }

  /** 审批三层联动（v3 §5.0）：person/review = approvalId 投影引用；过期落可重试 failed hold */
  async applyApproval(
    taskId: string,
    approval: { approvalId: string; state: "pending" | "approved" | "denied" | "expired" },
  ): Promise<WriteResult> {
    const current = this.store.get(taskId);
    if (!current) return { ok: false, reason: "unknown_ticket" };
    if (current.stage === "closed") return { ok: false, reason: "cas_rejected" };
    const at = this.now();
    const phase =
      approval.state === "pending"
        ? "review"
        : approval.state === "expired"
          ? "approval-expired"
          : "review-resolved";
    const coreWrite = appendTaskRecord(taskId, {
      kind: "phase",
      name: phase,
      note: approval.approvalId,
      at,
    });
    if (!coreWrite.ok) return { ok: false, reason: coreWrite.reason ?? "core_rejected" };
    const status: A2ATaskState =
      approval.state === "pending"
        ? "auth-required"
        : approval.state === "expired"
          ? "input-required"
          : "working";
    const { events } = readTask(taskId);
    const latest = events.filter((e) => e.kind === "status").at(-1) as
      | { state: string }
      | undefined;
    if (latest?.state !== status) {
      appendTaskStatus(taskId, { state: status, by: "desk", reason: approval.state });
    }
    const stage =
      approval.state === "pending"
        ? "person/review"
        : approval.state === "expired"
          ? "failed"
          : "working";
    const row = await this.store.update(
      taskId,
      { stage, approvalRef: { approvalId: approval.approvalId, state: approval.state } },
      { effects: [{ kind: "sse", key: `${taskId}:approval:${approval.state}` }] },
    );
    return { ok: true, row };
  }

  async reassign(taskId: string, workerId: string, reason?: string): Promise<ProjectionRow> {
    const current = this.store.get(taskId);
    const at = this.now();
    // G24（§5.1:251 重建逐字段一致）：先为每个未 ended 的旧 assignment 写 turn-ended 事件，
    // 否则重建时 assign 回放只会追加 pending、不会把旧段标 ended/outcome:"reassigned"。
    for (const assignment of current?.assignments ?? []) {
      if (assignment.state !== "ended") {
        appendTaskRecord(taskId, {
          kind: "turn",
          workerId: assignment.workerId,
          replyTo: assignment.replyTo,
          state: "ended",
          outcome: "cancelled",
          at,
        });
      }
    }
    appendTaskRecord(taskId, {
      kind: "assign",
      assignee: workerId,
      phase: "pending",
      note: reason,
    });
    const target: TicketStage =
      current?.stage === "failed" ? "working" : ((current?.stage as TicketStage) ?? "working");
    this.writeStage(taskId, target, reason);
    return this.store.update(
      taskId,
      (prev) => ({
        ...prev,
        stage: target,
        assignments: [
          ...(prev.assignments ?? []).map((a) =>
            a.state === "ended" ? a : { ...a, state: "ended", endedAt: at, outcome: "cancelled" },
          ),
          { workerId, replyTo: prev.mandate?.originTriggerId ?? "", state: "pending" },
        ],
      }),
      {
        effects: [
          { kind: "deliver", key: `${taskId}:reassign:${++this.effectCounter}` },
          { kind: "sse", key: `${taskId}:reassign` },
        ],
      },
    );
  }

  async close(taskId: string, reason?: string): Promise<WriteResult> {
    const current = this.store.get(taskId);
    if (!current) return { ok: false, reason: "unknown_ticket" };
    if (current.stage === "closed") return { ok: false, reason: "already_closed" };
    this.writeStage(taskId, "closed", reason, current.stage as TicketStage);
    closeTask(taskId, "owner", reason);
    const row = await this.store.update(
      taskId,
      { stage: "closed", closedAt: this.now(), closedReason: reason },
      {
        effects: [
          { kind: "sse", key: `${taskId}:close` },
          { kind: "notify", key: `${taskId}:close` },
        ],
      },
    );
    return { ok: true, row };
  }

  private writeStage(
    taskId: string,
    target: TicketStage,
    cause?: string,
    fromStage?: TicketStage,
  ): void {
    const { events } = readTask(taskId);
    const latestStatus = events.filter((e) => e.kind === "status").at(-1) as
      | { state: string }
      | undefined;
    const latestPhase = events.filter((e) => e.kind === "phase").at(-1) as
      | { name: string }
      | undefined;
    const write = stageToCoreWrite(target, { cause, fromStage });
    if (latestStatus?.state !== write.status) {
      appendTaskStatus(taskId, { state: write.status, by: "desk", reason: cause });
    }
    if (write.phase && latestPhase?.name !== write.phase) {
      appendTaskRecord(taskId, { kind: "phase", name: write.phase, note: cause });
    }
  }
}
