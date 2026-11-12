import { readTask } from "@qianji/core/task-record";
import { deriveStage } from "./task-stage.js";
import type { StageFacts } from "./task-stage.js";
import type { ProjectionRow, TasksProjectionStore } from "./tasks-projection.js";

type Assignments = NonNullable<ProjectionRow["assignments"]>;
type Reports = NonNullable<ProjectionRow["reports"]>;
type History = NonNullable<ProjectionRow["stageHistory"]>;

/**
 * 清空投影后从 core 任务记录重建（v3 原则 8 / §5.1 映射契约）。
 * 派生字段按规则重算；effectMarks 归零（重建后重新 drain，幂等键防重复副作用）。
 */
export async function rebuildProjectionFromCore(
  store: TasksProjectionStore,
  taskIds: string[],
  now: () => number = Date.now,
): Promise<void> {
  for (const taskId of taskIds) {
    const { events } = readTask(taskId);
    if (events.length === 0) continue;
    const assignments: Assignments = [];
    const reports: Reports = [];
    const stageHistory: History = [];
    let title: string | undefined;
    let threadKey: string | undefined;
    let mandate: ProjectionRow["mandate"];
    let createdAt = 0;
    let endedAt: number | undefined;
    let closedAt: number | undefined;
    let closedReason: string | undefined;
    let lastTurnAt: number | undefined;
    let closed = false;
    let latestReport: StageFacts["latestReport"];
    let question: ProjectionRow["pendingQuestion"];
    let assignmentEnded = false;
    let approvalPending = false;
    let approvalExpired = false;
    let approvalRef: ProjectionRow["approvalRef"];

    const facts = (): StageFacts => ({
      closed,
      approvalPending,
      approvalExpired,
      latestReport,
      deliveryRetriesExhausted: false,
      ownerMessageSinceReport: false,
      allWorkersOffline: false,
      dispatched: true,
      hasFreeSlot: true,
      assignmentEnded,
      pendingQuestion:
        question && !question.answeredAt ? { expiresAt: question.expiresAt } : undefined,
    });

    for (const event of events) {
      switch (event.kind) {
        case "created":
          createdAt = event.at;
          break;
        case "mandate":
          title = event.title;
          threadKey = event.threadKey;
          mandate = {
            strength: "explicit",
            scope: event.scope,
            basis: event.basis,
            routerReason: event.routerReason,
            originTriggerId: event.originTriggerId,
          };
          break;
        case "assign":
          assignments.push({
            workerId: event.assignee,
            replyTo: mandate?.originTriggerId ?? "",
            state: event.phase ?? "pending",
          });
          break;
        case "turn": {
          const index = assignments.findIndex(
            (a) => a.workerId === event.workerId && a.replyTo === event.replyTo,
          );
          const entry = {
            workerId: event.workerId,
            replyTo: event.replyTo,
            state: event.state,
            startedAt:
              event.state === "running" ? event.at : (assignments[index]?.startedAt ?? event.at),
            endedAt: event.state === "ended" ? event.at : undefined,
            outcome: event.outcome,
          };
          if (index >= 0) assignments[index] = entry;
          else assignments.push(entry);
          lastTurnAt = event.at;
          assignmentEnded = event.state === "ended";
          break;
        }
        case "report": {
          const before = deriveStage(facts(), now());
          reports.push({
            workerId: event.workerId,
            kind: event.state,
            text: event.text,
            at: event.at,
          });
          latestReport = event.state;
          if (event.state === "ready") endedAt = event.at;
          if (event.state !== "waiting") assignmentEnded = true;
          const after = deriveStage(facts(), now());
          if (after !== before)
            stageHistory.push({ from: before, to: after, cause: event.cause, at: event.at });
          break;
        }
        case "question":
          question = {
            cause: event.cause,
            question: event.question,
            options: event.options,
            askedAt: event.at,
            expiresAt: event.expiresAt,
            answeredAt: event.answeredAt,
          };
          break;
        case "close":
          closed = true;
          closedAt = event.at;
          closedReason = event.note;
          break;
        case "phase":
          if (event.name === "review") {
            approvalPending = true;
            approvalRef = { approvalId: event.note ?? "", state: "pending" };
          } else if (event.name === "review-resolved") {
            approvalPending = false;
            approvalRef = { approvalId: event.note ?? "", state: "approved" };
          } else if (event.name === "approval-expired") {
            approvalPending = false;
            approvalExpired = true;
            approvalRef = { approvalId: event.note ?? "", state: "expired" };
          }
          break;
        default:
          break;
      }
    }

    const row = await store.update(taskId, {
      title,
      threadKey,
      mandate,
      assignments,
      reports,
      stageHistory,
      pendingQuestion: question,
      stage: deriveStage(facts(), now()),
      createdAt,
      endedAt,
      closedAt,
      closedReason,
      lastTurnAt,
      approvalRef,
    });
    void row;
  }
}
