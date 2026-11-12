import type { PendingEffect, ProjectionEffectKind } from "./tasks-projection.js";

export interface ReconcileRow {
  taskId: string;
  seq: number;
  stage: string;
  effectMarks: Record<ProjectionEffectKind, number>;
  pendingEffects?: PendingEffect[];
  assignments?: Array<{ workerId: string; replyTo: string; state: string }>;
  createdAt: number;
  lastTurnAt?: number;
  /** v3 G3：澄清票超时自动派单的判定依据（§4.5/F4） */
  pendingQuestion?: { cause?: string; expiresAt?: number };
}

export interface ReconcileWorker {
  id: string;
  online: boolean;
  hasFreeSlot: boolean;
  hasInFlightRun: boolean;
  remote?: boolean;
}

export interface AttachedTrigger {
  triggerId: string;
  taskId: string;
  delivered: boolean;
  acknowledged: boolean;
}

export interface ReconcileContext {
  rows: ReconcileRow[];
  coreEvents: (taskId: string) => Array<{ kind: string }>;
  attachedTriggers: AttachedTrigger[];
  workers: ReconcileWorker[];
  now: number;
  staleAfterMs: number;
}

export type ReconcileAction =
  | { kind: "orphan"; taskId: string; triggerId: string }
  | { kind: "end_unknown"; taskId: string; workerId: string }
  | { kind: "deliver_queued"; taskId: string }
  | { kind: "release"; taskId: string; triggerId: string }
  | { kind: "drain_effect"; taskId: string; effectKind: ProjectionEffectKind; key: string }
  | { kind: "stall"; taskId: string }
  /** v3 G3：澄清票超时自动派单（§4.5/F4） */
  | { kind: "auto_dispatch"; taskId: string };

/** 启动对账四类（v3 §5.1a）：声明式动作，由 service 执行 */
export function startupReconcile(ctx: ReconcileContext): ReconcileAction[] {
  const actions: ReconcileAction[] = [];
  const byId = new Map(ctx.rows.map((row) => [row.taskId, row]));
  for (const trigger of ctx.attachedTriggers) {
    const row = byId.get(trigger.taskId);
    if (!row) {
      actions.push({ kind: "orphan", taskId: trigger.taskId, triggerId: trigger.triggerId });
      continue;
    }
    if (
      (row.stage === "idle" || row.stage === "closed") &&
      !trigger.delivered &&
      !trigger.acknowledged
    ) {
      actions.push({ kind: "release", taskId: row.taskId, triggerId: trigger.triggerId });
    }
  }
  for (const row of ctx.rows) {
    for (const assignment of row.assignments ?? []) {
      if (assignment.state !== "running") continue;
      const worker = ctx.workers.find((w) => w.id === assignment.workerId);
      // 远端 Worker 无本机 run 概念：以 turn 事件/peers 探测为准，不得误判
      if (worker?.remote) continue;
      if (!worker?.hasInFlightRun) {
        actions.push({ kind: "end_unknown", taskId: row.taskId, workerId: assignment.workerId });
      }
    }
    if (row.stage === "queued" && canDeliver(row, ctx.workers)) {
      actions.push({ kind: "deliver_queued", taskId: row.taskId });
    }
    for (const effect of row.pendingEffects ?? []) {
      if (effect.seq > row.effectMarks[effect.kind]) {
        actions.push({
          kind: "drain_effect",
          taskId: row.taskId,
          effectKind: effect.kind,
          key: effect.key,
        });
      }
    }
  }
  return actions;
}

/** 周期对账：queued×槽位推进 + 停滞检测（零通知≠零监控） */
export function periodicReconcile(ctx: ReconcileContext): ReconcileAction[] {
  const actions: ReconcileAction[] = [];
  for (const row of ctx.rows) {
    if (row.stage === "queued" && canDeliver(row, ctx.workers)) {
      actions.push({ kind: "deliver_queued", taskId: row.taskId });
    }
    if (row.stage === "working") {
      const last = row.lastTurnAt ?? row.createdAt;
      if (ctx.now - last >= ctx.staleAfterMs) {
        actions.push({ kind: "stall", taskId: row.taskId });
      }
    }
    // v3 G3（§4.5/F4）：澄清票超时「自动派单并通知」（此刻 Fast-Path 可命中）
    if (
      row.stage === "person/answer" &&
      row.pendingQuestion?.cause === "router-clarify" &&
      row.pendingQuestion.expiresAt !== undefined &&
      row.pendingQuestion.expiresAt <= ctx.now
    ) {
      actions.push({ kind: "auto_dispatch", taskId: row.taskId });
    }
  }
  return actions;
}

function canDeliver(row: ReconcileRow, workers: ReconcileWorker[]): boolean {
  const pending = (row.assignments ?? []).find((a) => a.state === "pending");
  if (!pending) return false;
  const worker = workers.find((w) => w.id === pending.workerId);
  return Boolean(worker?.online && worker.hasFreeSlot);
}
