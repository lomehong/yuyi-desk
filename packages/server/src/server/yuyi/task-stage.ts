import type { A2ATaskState } from "@qianji/protocol";

export type TicketStage =
  | "person/answer"
  | "person/review"
  | "failed"
  | "person/blocked"
  | "queued"
  | "idle"
  | "working"
  | "closed";

export interface StageFacts {
  closed: boolean;
  pendingQuestion?: { answeredAt?: number; expiresAt?: number };
  approvalPending: boolean;
  approvalExpired: boolean;
  latestReport?: "ready" | "waiting" | "failed";
  deliveryRetriesExhausted: boolean;
  ownerMessageSinceReport: boolean;
  allWorkersOffline: boolean;
  dispatched: boolean;
  hasFreeSlot: boolean;
  assignmentEnded: boolean;
}

export interface StageWrite {
  status: A2ATaskState;
  phase?: string;
}

export interface StageWriteOptions {
  cause?: string;
  fromStage?: TicketStage;
  delivering?: boolean;
  stalled?: boolean;
}

// 导出表 first-match-wins：条件只读存量事实，closed 置顶，working 兜底。
export function deriveStage(facts: StageFacts, now: number = Date.now()): TicketStage {
  if (facts.closed) {
    return "closed";
  }
  const question = facts.pendingQuestion;
  if (
    question &&
    question.answeredAt === undefined &&
    (question.expiresAt === undefined || question.expiresAt > now)
  ) {
    return "person/answer";
  }
  if (facts.approvalPending) {
    return "person/review";
  }
  const failedHold =
    facts.latestReport === "failed" || facts.deliveryRetriesExhausted || facts.approvalExpired;
  // Owner 追问消息解除 failed hold（与重试按钮等效）。
  if (failedHold && !facts.ownerMessageSinceReport) {
    return "failed";
  }
  if (facts.allWorkersOffline) {
    return "person/blocked";
  }
  if (facts.dispatched && !facts.hasFreeSlot) {
    return "queued";
  }
  if (facts.assignmentEnded) {
    return "idle";
  }
  return "working";
}

// core 写入映射：每个值 ∈ A2A 枚举；终态仅 closed 写入，活阶段经 phase 承载。
export function stageToCoreWrite(stage: TicketStage, opts: StageWriteOptions = {}): StageWrite {
  switch (stage) {
    case "working": {
      if (opts.delivering) {
        return { status: "working", phase: "delivering" };
      }
      if (opts.stalled) {
        return { status: "working", phase: "stalled" };
      }
      return { status: "working" };
    }
    case "queued":
      return { status: "working", phase: "queued" };
    case "person/answer":
      return { status: "input-required", phase: "answer" };
    case "person/review":
      return { status: "auth-required" };
    case "failed":
      return { status: "input-required", phase: opts.cause ? `failed:${opts.cause}` : "failed" };
    case "person/blocked":
      return { status: "input-required", phase: "blocked" };
    case "idle":
      return { status: "input-required", phase: "idle" };
    case "closed":
      return { status: opts.fromStage === "idle" ? "completed" : "canceled" };
  }
}

// CAS 守卫：closed 是终态拒收一切；活阶段互通（重试/唤醒/解除阻塞）且均可关闭。
// G6：expectedFrom 提供时做显式 fromStage 校验（乐观锁，§3.2c）；
// 未提供时退化为「closed 终态拒收」，乐观并发主要由投影单写者串行队列承担。
export function canTransition(
  from: TicketStage,
  to: TicketStage,
  expectedFrom?: TicketStage,
): boolean {
  if (expectedFrom !== undefined && from !== expectedFrom) {
    return false;
  }
  if (from === "closed") {
    return false;
  }
  if (to === "closed") {
    return true;
  }
  return true;
}
