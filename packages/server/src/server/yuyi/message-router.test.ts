import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const baseDir = mkdtempSync(join(tmpdir(), "yuyi-msg-router-"));
process.env.YUYI_STATE_DIR = join(baseDir, "core");

const { MessageRouter } = await import("./message-router.js");
const { TicketWriter } = await import("./core-writer.js");
const { TasksProjectionStore } = await import("./tasks-projection.js");
const { WorkerRegistry } = await import("./worker-registry.js");
const { RuleStore } = await import("./router-rules.js");
const records = await import("@qianji/core/task-record");
import type { CallModel, ModelResponse } from "./router-call.js";

let dir: string;
let store: InstanceType<typeof TasksProjectionStore>;
let writer: InstanceType<typeof TicketWriter>;
let registry: InstanceType<typeof WorkerRegistry>;
let rules: InstanceType<typeof RuleStore>;
let modelCalls: number;
let n = 0;

function model(script: ModelResponse[]): CallModel {
  return async () => {
    modelCalls++;
    return script[Math.min(modelCalls - 1, script.length - 1)]!;
  };
}

async function makeRouter(callModel: CallModel) {
  return new MessageRouter({
    store,
    writer,
    registry,
    rules,
    callModel,
    auditDir: dir,
    cwd: baseDir,
    now: () => Date.now(),
  });
}

beforeEach(async () => {
  dir = join(baseDir, `r${n++}`);
  store = new TasksProjectionStore({ dir, snapshotDebounceMs: 0 });
  await store.load();
  writer = new TicketWriter(store);
  registry = new WorkerRegistry();
  registry.addLocal({ id: "w-dev", kind: "opencode", display: "开发盒" });
  registry.addLocal({ id: "w-prod", kind: "omp", display: "生产盒" });
  registry.setOnline("w-dev", true);
  registry.setOnline("w-prod", true);
  rules = new RuleStore({ dir });
  await rules.load();
  modelCalls = 0;
});

afterEach(() => {
  const coreState = dirname(dirname(records.taskFilePath("probe")));
  if (existsSync(coreState)) rmSync(coreState, { recursive: true, force: true });
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe("MessageRouter", () => {
  test("@mention dispatches with zero model calls", async () => {
    const router = await makeRouter(model([]));
    const result = await router.route({
      text: "@开发盒 修登录",
      threadKey: "router",
      threadKind: "router",
      messageId: "m1",
    });
    expect(result.kind).toBe("direct");
    expect(result.workerId).toBe("w-dev");
    expect(result.taskId).toBeDefined();
    expect(modelCalls).toBe(0);
    expect(store.get(result.taskId!)?.stage).toBe("working");
    expect(store.pendingEffects().some((e) => e.kind === "deliver")).toBe(true);
  });

  test("miss goes to the model and executes its dispatch", async () => {
    const router = await makeRouter(
      model([{ toolCalls: [{ tool: "dispatch", args: { workerId: "w-prod", scope: "调研" } }] }]),
    );
    const result = await router.route({
      text: "对比两个库",
      threadKey: "router",
      threadKind: "router",
      messageId: "m2",
    });
    expect(result.kind).toBe("router-llm");
    expect(modelCalls).toBe(1);
    expect(store.get(result.taskId!)?.mandate?.scope).toBe("调研");
  });

  test("all-invalid model output degrades to a clarify ticket", async () => {
    const router = await makeRouter(
      model([{ toolCalls: [{ tool: "dispatch", args: { workerId: "ghost", scope: "x" } }] }]),
    );
    const result = await router.route({
      text: "含糊请求",
      threadKey: "router",
      threadKind: "router",
      messageId: "m3",
    });
    expect(result.kind).toBe("ask-owner");
    const row = store.get(result.taskId!);
    expect(row?.mandate?.basis).toBe("router-clarify");
    expect(row?.pendingQuestion?.question).toContain("Worker");
  });

  test("task thread attaches without creating a new ticket", async () => {
    const row = await writer.dispatch({
      taskId: "existing",
      workerId: "w-dev",
      title: "T",
      scope: "S",
      threadKey: "task:existing",
      originTriggerId: "m0",
    });
    const router = await makeRouter(model([]));
    const result = await router.route({
      text: "补充要求",
      threadKey: "task:existing",
      threadKind: "task",
      taskId: "existing",
      messageId: "m4",
    });
    expect(result.taskId).toBe("existing");
    expect(store.list()).toHaveLength(1);
    expect(modelCalls).toBe(0);
    expect(
      store.pendingEffects().filter((e) => e.kind === "deliver").length,
    ).toBeGreaterThanOrEqual(1);
    void row;
  });

  test("multi-mention creates sibling tickets sharing a groupKey", async () => {
    const router = await makeRouter(model([]));
    const result = await router.route({
      text: "@开发盒 @生产盒 对比调研",
      threadKey: "router",
      threadKind: "router",
      messageId: "m5",
    });
    expect(result.taskIds).toHaveLength(2);
    const rows = store.list();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.groupKey).toBe(rows[1]?.groupKey);
    expect(modelCalls).toBe(0);
  });

  test("concurrent messages on one thread batch into a single model call", async () => {
    let release!: (value: ModelResponse) => void;
    const gate = new Promise<ModelResponse>((resolve) => {
      release = resolve;
    });
    const callModel: CallModel = async () => {
      modelCalls++;
      return gate;
    };
    const router = await makeRouter(callModel);
    const first = router.route({
      text: "第一条",
      threadKey: "router",
      threadKind: "router",
      messageId: "m6",
    });
    const second = router.route({
      text: "第二条",
      threadKey: "router",
      threadKind: "router",
      messageId: "m7",
    });
    await Promise.resolve();
    release({ toolCalls: [{ tool: "dispatch", args: { workerId: "w-dev", scope: "合并处理" } }] });
    const [a, b] = await Promise.all([first, second]);
    expect(modelCalls).toBe(1);
    expect(a.taskId).toBeDefined();
    expect(b.taskId).toBeDefined();
  });
});
