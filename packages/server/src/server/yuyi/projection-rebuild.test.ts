import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { StageFacts } from "./task-stage.js";

const baseDir = mkdtempSync(join(tmpdir(), "yuyi-rebuild-"));
process.env.YUYI_STATE_DIR = join(baseDir, "core");

const { TicketWriter } = await import("./core-writer.js");
const { TasksProjectionStore } = await import("./tasks-projection.js");
const { rebuildProjectionFromCore } = await import("./projection-rebuild.js");
const records = await import("@qianji/core/task-record");

let projDir: string;
let store: InstanceType<typeof TasksProjectionStore>;
let writer: InstanceType<typeof TicketWriter>;
let n = 0;

beforeEach(async () => {
  projDir = join(baseDir, `proj-${n++}`);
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

describe("rebuildProjectionFromCore", () => {
  test("rebuilds rows field-for-field after wiping the projection", async () => {
    await writer.dispatch({
      taskId: "r1",
      workerId: "w",
      title: "重建验证",
      scope: "S",
      threadKey: "router",
      originTriggerId: "m1",
      routerReason: "mention",
    });
    await writer.applyReport(
      "r1",
      { workerId: "w", kind: "waiting", text: "允许?", question: "允许?" },
      facts({ latestReport: "waiting", pendingQuestion: {} }),
    );
    await writer.answer("r1", { answer: "允许" });
    await writer.applyTurn(
      "r1",
      { workerId: "w", replyTo: "m1", state: "ended", outcome: "replied" },
      facts({ latestReport: "ready", assignmentEnded: true }),
    );
    await writer.applyReport(
      "r1",
      { workerId: "w", kind: "ready", text: "完成" },
      facts({ latestReport: "ready", assignmentEnded: true }),
    );
    const before = store.get("r1");
    expect(before?.stage).toBe("idle");

    rmSync(projDir, { recursive: true, force: true });
    const revived = new TasksProjectionStore({ dir: projDir, snapshotDebounceMs: 0 });
    await revived.load();
    expect(revived.list()).toHaveLength(0);
    await rebuildProjectionFromCore(revived, ["r1"]);

    const after = revived.get("r1");
    expect(after).toBeDefined();
    expect(after?.title).toBe(before?.title);
    expect(after?.threadKey).toBe(before?.threadKey);
    expect(after?.mandate).toEqual(before?.mandate);
    expect(after?.stage).toBe(before?.stage);
    expect(after?.reports).toEqual(before?.reports);
    expect(after?.pendingQuestion?.answeredAt).toBe(before?.pendingQuestion?.answeredAt);
    expect(after?.assignments).toEqual(before?.assignments);
    expect(after?.createdAt).toBe(before?.createdAt);
    expect(after?.endedAt).toBe(before?.endedAt);
  });

  test("closed tickets rebuild as closed with terminal facts", async () => {
    await writer.dispatch({
      taskId: "r2",
      workerId: "w",
      title: "T",
      scope: "S",
      threadKey: "router",
    });
    await writer.close("r2", "done");
    rmSync(projDir, { recursive: true, force: true });
    const revived = new TasksProjectionStore({ dir: projDir, snapshotDebounceMs: 0 });
    await revived.load();
    await rebuildProjectionFromCore(revived, ["r2"]);
    expect(revived.get("r2")?.stage).toBe("closed");
    expect(revived.get("r2")?.closedReason).toBe("done");
  });
});
