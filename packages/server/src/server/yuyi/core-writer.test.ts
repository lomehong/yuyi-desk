import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { StageFacts } from "./task-stage.js";

const baseDir = mkdtempSync(join(tmpdir(), "yuyi-writer-"));
process.env.YUYI_STATE_DIR = join(baseDir, "core");

const { TicketWriter } = await import("./core-writer.js");
const { TasksProjectionStore } = await import("./tasks-projection.js");
const records = await import("@qianji/core/task-record");

let projDir: string;
let store: InstanceType<typeof TasksProjectionStore>;
let writer: InstanceType<typeof TicketWriter>;
let seq = 0;

beforeEach(async () => {
  projDir = join(baseDir, `proj-${seq++}`);
  store = new TasksProjectionStore({ dir: projDir, snapshotDebounceMs: 0 });
  await store.load();
  writer = new TicketWriter(store);
});

afterEach(() => {
  const coreState = dirname(dirname(records.taskFilePath("probe")));
  if (existsSync(coreState)) rmSync(coreState, { recursive: true, force: true });
  if (existsSync(projDir)) rmSync(projDir, { recursive: true, force: true });
});

function facts(over: Partial<StageFacts> = {}): StageFacts {
  return {
    closed: false,
    approvalPending: false,
    approvalExpired: false,
    deliveryRetriesExhausted: false,
    ownerMessageSinceReport: false,
    allWorkersOffline: false,
    dispatched: true,
    hasFreeSlot: true,
    assignmentEnded: false,
    ...over,
  };
}

describe("TicketWriter", () => {
  test("dispatch writes core events, projection row and outbox effects", async () => {
    const row = await writer.dispatch({
      taskId: "t1",
      workerId: "opencode:devbox",
      title: "修复登录",
      scope: "登录链路",
      threadKey: "router",
      originTriggerId: "m1",
      routerReason: "mention",
    });
    expect(row.stage).toBe("working");
    expect(row.seq).toBe(1);
    const { events } = records.readTask("t1");
    expect(events.map((e) => e.kind)).toEqual(["created", "mandate", "assign", "status"]);
    expect(
      store
        .pendingEffects()
        .map((e) => e.kind)
        .sort(),
    ).toEqual(["deliver", "sse"]);
  });

  test("waiting report derives person/answer and writes question event", async () => {
    await writer.dispatch({
      taskId: "t2",
      workerId: "w",
      title: "T",
      scope: "S",
      threadKey: "router",
    });
    const result = await writer.applyReport(
      "t2",
      {
        workerId: "w",
        kind: "waiting",
        text: "允许改 hub?",
        question: "允许改 hub?",
        expiresAt: Date.now() + 86_400_000,
      },
      facts({ latestReport: "waiting", pendingQuestion: { expiresAt: Date.now() + 86_400_000 } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.row.stage).toBe("person/answer");
    expect(result.row.pendingQuestion?.question).toBe("允许改 hub?");
    const { events } = records.readTask("t2");
    expect(events.map((e) => e.kind)).toContain("report");
    expect(events.map((e) => e.kind)).toContain("question");
    const status = events.filter((e) => e.kind === "status").at(-1) as { state: string };
    expect(status.state).toBe("input-required");
  });

  test("ready report derives idle without writing a terminal state", async () => {
    await writer.dispatch({
      taskId: "t3",
      workerId: "w",
      title: "T",
      scope: "S",
      threadKey: "router",
    });
    const result = await writer.applyReport(
      "t3",
      { workerId: "w", kind: "ready", text: "完成" },
      facts({ latestReport: "ready", assignmentEnded: true }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.row.stage).toBe("idle");
    const { events } = records.readTask("t3");
    const status = events.filter((e) => e.kind === "status").at(-1) as { state: string };
    expect(status.state).not.toBe("completed");
    expect(events.some((e) => e.kind === "phase" && e.name === "idle")).toBe(true);
  });

  test("close writes terminal state plus close event and rejects late reports", async () => {
    await writer.dispatch({
      taskId: "t4",
      workerId: "w",
      title: "T",
      scope: "S",
      threadKey: "router",
    });
    await writer.applyReport(
      "t4",
      { workerId: "w", kind: "ready", text: "ok" },
      facts({ latestReport: "ready", assignmentEnded: true }),
    );
    const closed = await writer.close("t4", "done");
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.row.stage).toBe("closed");
    const { events } = records.readTask("t4");
    expect(events.map((e) => e.kind)).toContain("close");
    const status = events.filter((e) => e.kind === "status").at(-1) as { state: string };
    expect(status.state).toBe("completed");

    const late = await writer.applyReport(
      "t4",
      { workerId: "w", kind: "ready", text: "late" },
      facts({ latestReport: "ready", assignmentEnded: true }),
    );
    expect(late.ok).toBe(false);
    expect(store.get("t4")?.stage).toBe("closed");
  });
});

describe("TicketWriter lifecycle extensions", () => {
  test("turn events drive assignment state and land core turn events", async () => {
    await writer.dispatch({
      taskId: "t5",
      workerId: "w",
      title: "T",
      scope: "S",
      threadKey: "router",
      originTriggerId: "m5",
    });
    await writer.applyTurn("t5", { workerId: "w", replyTo: "m5", state: "running" }, facts());
    expect(store.get("t5")?.assignments?.[0]?.state).toBe("running");
    const ended = await writer.applyTurn(
      "t5",
      { workerId: "w", replyTo: "m5", state: "ended", outcome: "replied" },
      facts({ assignmentEnded: true, latestReport: "ready" }),
    );
    expect(ended.ok).toBe(true);
    if (!ended.ok) return;
    expect(ended.row.assignments?.[0]?.state).toBe("ended");
    expect(ended.row.assignments?.[0]?.outcome).toBe("replied");
    const { events } = records.readTask("t5");
    expect(events.filter((e) => e.kind === "turn")).toHaveLength(2);
  });

  test("answering a worker question marks it answered and resumes working", async () => {
    await writer.dispatch({
      taskId: "t6",
      workerId: "w",
      title: "T",
      scope: "S",
      threadKey: "router",
    });
    await writer.applyReport(
      "t6",
      { workerId: "w", kind: "waiting", text: "允许?", question: "允许?" },
      facts({ latestReport: "waiting", pendingQuestion: {} }),
    );
    const answered = await writer.answer("t6", { answer: "允许" });
    expect(answered.ok).toBe(true);
    if (!answered.ok) return;
    expect(answered.row.pendingQuestion?.answeredAt).toBeTypeOf("number");
    expect(answered.row.stage).toBe("working");
    expect(
      store.pendingEffects().some((e) => e.kind === "deliver" && e.key.includes("answer")),
    ).toBe(true);
  });

  test("clarify answer dispatches on the same ticket with a formal mandate", async () => {
    await writer.dispatch({
      taskId: "t7",
      workerId: "",
      title: "澄清",
      scope: "原始消息摘要",
      threadKey: "router",
      basis: "router-clarify",
      clarifyQuestion: "找哪个 Worker?",
    });
    const answered = await writer.answer("t7", {
      answer: "选 opencode",
      action: "dispatch:opencode:devbox",
    });
    expect(answered.ok).toBe(true);
    if (!answered.ok) return;
    expect(answered.row.taskId).toBe("t7");
    expect(answered.row.stage).toBe("working");
    expect(answered.row.mandate?.basis).toBe("explicit");
    expect(
      answered.row.assignments?.some(
        (a) => a.workerId === "opencode:devbox" && a.state === "pending",
      ),
    ).toBe(true);
  });

  test("reassign ends the old assignment and delivers the new one", async () => {
    await writer.dispatch({
      taskId: "t8",
      workerId: "w1",
      title: "T",
      scope: "S",
      threadKey: "router",
    });
    const row = await writer.reassign("t8", "w2");
    expect(row.assignments?.find((a) => a.workerId === "w1")?.state).toBe("ended");
    expect(row.assignments?.find((a) => a.workerId === "w2")?.state).toBe("pending");
    expect(
      store.pendingEffects().some((e) => e.kind === "deliver" && e.key.includes("reassign")),
    ).toBe(true);
  });

  test("idle transition queues a release effect for unread follow-ups", async () => {
    await writer.dispatch({
      taskId: "t9",
      workerId: "w",
      title: "T",
      scope: "S",
      threadKey: "router",
    });
    await writer.applyReport(
      "t9",
      { workerId: "w", kind: "ready", text: "ok" },
      facts({ latestReport: "ready", assignmentEnded: true }),
    );
    expect(store.pendingEffects().some((e) => e.kind === "release" && e.taskId === "t9")).toBe(
      true,
    );
  });
});

describe("TicketWriter approval linkage", () => {
  test("pending approval derives person/review with auth-required status", async () => {
    await writer.dispatch({
      taskId: "a1",
      workerId: "w",
      title: "T",
      scope: "S",
      threadKey: "router",
    });
    const result = await writer.applyApproval("a1", { approvalId: "ap1", state: "pending" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.row.stage).toBe("person/review");
    expect(result.row.approvalRef).toEqual({ approvalId: "ap1", state: "pending" });
    const { events } = records.readTask("a1");
    const status = events.filter((e) => e.kind === "status").at(-1) as { state: string };
    expect(status.state).toBe("auth-required");
  });

  test("approved approval resumes working on the same ticket", async () => {
    await writer.dispatch({
      taskId: "a2",
      workerId: "w",
      title: "T",
      scope: "S",
      threadKey: "router",
    });
    await writer.applyApproval("a2", { approvalId: "ap2", state: "pending" });
    const result = await writer.applyApproval("a2", { approvalId: "ap2", state: "approved" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.row.stage).toBe("working");
    expect(result.row.approvalRef?.state).toBe("approved");
  });

  test("expired approval lands a retryable failed hold, not a terminal state", async () => {
    await writer.dispatch({
      taskId: "a3",
      workerId: "w",
      title: "T",
      scope: "S",
      threadKey: "router",
    });
    await writer.applyApproval("a3", { approvalId: "ap3", state: "pending" });
    const result = await writer.applyApproval("a3", { approvalId: "ap3", state: "expired" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.row.stage).toBe("failed");
    const { events } = records.readTask("a3");
    const status = events.filter((e) => e.kind === "status").at(-1) as { state: string };
    expect(status.state).not.toBe("failed");
    expect(events.some((e) => e.kind === "phase" && e.name === "approval-expired")).toBe(true);
  });
});
