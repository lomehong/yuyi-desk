import { describe, expect, it, vi } from "vitest";
import type { YuyiClient, YuyiProjectionRow, YuyiTaskStage, YuyiTaskWriteResult } from "@/yuyi/api";
import {
  answerTaskOptimistic,
  applyTaskEvent,
  closeTaskOptimistic,
  getTaskDetailSnapshot,
  getTaskListSnapshot,
  reassignTaskOptimistic,
  refreshTaskList,
} from "./wechat-task-store";

vi.mock("@/runtime/host-runtime", () => ({ useHosts: () => [] }));
vi.mock("@/navigation/host-route-context", () => ({ useHostRouteServerId: () => undefined }));

function row(taskId: string, seq: number, stage: YuyiTaskStage = "working"): YuyiProjectionRow {
  return { taskId, seq, stage, createdAt: 1, title: `title-${taskId}` };
}

function fakeClient() {
  return {
    tasks: {
      fetchTasks: vi.fn(async () => [row("t_1", 1)]),
      fetchBadges: vi.fn(async () => ({ unread: 2, personOrFail: 1, stalled: 0 })),
      fetchTaskDetail: vi.fn(async (taskId: string) => row(taskId, 1)),
      closeTask: vi.fn(
        async (): Promise<YuyiTaskWriteResult> => ({ ok: true, row: row("t_1", 2, "closed") }),
      ),
      answerTask: vi.fn(
        async (): Promise<YuyiTaskWriteResult> => ({ ok: true, row: row("t_1", 2) }),
      ),
      reassignTask: vi.fn(async () => row("t_1", 2)),
    },
    chats: {
      fetchChatHistory: vi.fn(async (peerKey: string) => ({ peerKey, messages: [] })),
    },
  } as unknown as YuyiClient;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("task list snapshot", () => {
  it("partitions snapshots by server and stores daemon badges without synthesizing counts", async () => {
    const clientA = fakeClient();
    const clientB = fakeClient();
    clientB.tasks.fetchTasks = vi.fn(async () => [row("t_b", 1, "idle")]);
    await refreshTaskList(clientA, "host-a");
    await refreshTaskList(clientB, "host-b");

    expect(getTaskListSnapshot("host-a").rows.map((item) => item.taskId)).toEqual(["t_1"]);
    expect(getTaskListSnapshot("host-b").rows.map((item) => item.taskId)).toEqual(["t_b"]);
    expect(getTaskListSnapshot("host-a").badges).toEqual({
      unread: 2,
      personOrFail: 1,
      stalled: 0,
    });
  });

  it("does not let a stale lower-seq response overwrite a newer projection row", async () => {
    const client = fakeClient();
    client.tasks.fetchTasks = vi.fn(async () => [row("t_1", 9, "idle")]);
    await refreshTaskList(client, "host-merge");
    client.tasks.fetchTasks = vi.fn(async () => [row("t_1", 3, "working")]);
    await refreshTaskList(client, "host-merge");

    expect(getTaskListSnapshot("host-merge").rows[0]?.seq).toBe(9);
    expect(getTaskListSnapshot("host-merge").rows[0]?.stage).toBe("idle");
  });

  it("applies SSE task events only when the event seq is newer", async () => {
    const client = fakeClient();
    await refreshTaskList(client, "host-sse");
    client.tasks.fetchTasks = vi.fn(async () => [row("t_1", 4, "person/answer")]);

    applyTaskEvent(client, "host-sse", {
      kind: "task",
      taskId: "t_1",
      stage: "person/answer",
      seq: 4,
    });
    expect(getTaskListSnapshot("host-sse").rows[0]?.stage).toBe("person/answer");
    expect(getTaskListSnapshot("host-sse").rows[0]?.seq).toBe(4);

    applyTaskEvent(client, "host-sse", { kind: "task", taskId: "t_1", stage: "idle", seq: 2 });
    await refreshTaskList(client, "host-sse");
    expect(getTaskListSnapshot("host-sse").rows[0]?.stage).toBe("person/answer");
    expect(getTaskListSnapshot("host-sse").rows[0]?.seq).toBe(4);
  });
});

describe("optimistic lifecycle patches", () => {
  it("sets the closed stage locally before the request settles and adopts the server row on success", async () => {
    const client = fakeClient();
    const gate = deferred<YuyiTaskWriteResult>();
    client.tasks.closeTask = vi.fn(() => gate.promise);
    await refreshTaskList(client, "host-close-ok");

    const action = closeTaskOptimistic(client, "host-close-ok", "t_1", "done");
    expect(getTaskListSnapshot("host-close-ok").rows[0]?.stage).toBe("closed");

    gate.resolve({ ok: true, row: row("t_1", 5, "closed") });
    const result = await action;
    expect(result.ok).toBe(true);
    expect(getTaskListSnapshot("host-close-ok").rows[0]?.seq).toBe(5);
  });

  it("rolls back the local terminal stage and surfaces the error when close fails", async () => {
    const client = fakeClient();
    const gate = deferred<YuyiTaskWriteResult>();
    client.tasks.closeTask = vi.fn(() => gate.promise);
    await refreshTaskList(client, "host-close-fail");

    const action = closeTaskOptimistic(client, "host-close-fail", "t_1");
    expect(getTaskListSnapshot("host-close-fail").rows[0]?.stage).toBe("closed");

    gate.resolve({ ok: false, reason: "cas_rejected" });
    const result = await action;
    expect(result).toEqual({ ok: false, error: "cas_rejected" });
    expect(getTaskListSnapshot("host-close-fail").rows[0]?.stage).toBe("working");
    expect(getTaskDetailSnapshot("host-close-fail", "t_1").actionError).toBe("cas_rejected");
  });

  it("marks the pending question answered locally and rolls back when answer fails", async () => {
    const client = fakeClient();
    const question = {
      cause: "worker-question" as const,
      question: "用哪个库？",
      askedAt: 1,
    };
    client.tasks.fetchTasks = vi.fn(async () => [
      { ...row("t_1", 1, "person/answer"), pendingQuestion: question },
    ]);
    const gate = deferred<YuyiTaskWriteResult>();
    client.tasks.answerTask = vi.fn(() => gate.promise);
    await refreshTaskList(client, "host-answer");

    const action = answerTaskOptimistic(client, "host-answer", "t_1", { answer: "用 A" });
    const patched = getTaskListSnapshot("host-answer").rows[0];
    expect(patched?.stage).toBe("working");
    expect(patched?.pendingQuestion?.answeredAt).toBeTypeOf("number");

    gate.reject(new Error("inject failed"));
    const result = await action;
    expect(result.ok).toBe(false);
    const restored = getTaskListSnapshot("host-answer").rows[0];
    expect(restored?.stage).toBe("person/answer");
    expect(restored?.pendingQuestion?.answeredAt).toBeUndefined();
    expect(getTaskDetailSnapshot("host-answer", "t_1").actionError).toBe("inject failed");
    expect(client.tasks.answerTask).toHaveBeenCalledWith("t_1", { answer: "用 A" });
  });

  it("rolls back assignments when reassign fails", async () => {
    const client = fakeClient();
    client.tasks.fetchTasks = vi.fn(async () => [
      {
        ...row("t_1", 1),
        assignments: [{ workerId: "w_old", replyTo: "r1", state: "running" }],
      },
    ]);
    client.tasks.reassignTask = vi.fn(async () => {
      throw new Error("unknown worker");
    });
    await refreshTaskList(client, "host-reassign");

    const result = await reassignTaskOptimistic(client, "host-reassign", "t_1", "w_new");
    expect(result.ok).toBe(false);
    const restored = getTaskListSnapshot("host-reassign").rows[0];
    expect(restored?.assignments?.map((assignment) => assignment.workerId)).toEqual(["w_old"]);
    expect(restored?.assignments?.[0]?.state).toBe("running");
    expect(getTaskDetailSnapshot("host-reassign", "t_1").actionError).toBe("unknown worker");
  });

  it("refuses to patch a ticket missing from both list and detail", async () => {
    const client = fakeClient();
    client.tasks.fetchTaskDetail = vi.fn(async () => {
      throw new Error("404");
    });
    const result = await closeTaskOptimistic(client, "host-missing", "t_gone");
    expect(result).toEqual({ ok: false, error: "ticket not found" });
    expect(client.tasks.closeTask).not.toHaveBeenCalled();
  });
});
