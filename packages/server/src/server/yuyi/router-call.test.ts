import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BuildContextInput,
  CallModel,
  ModelResponse,
  ModelToolCall,
  RouterCallInput,
  RouterCallOptions,
  RouterTicketRef,
  TimerApi,
} from "./router-call.js";
import { WorkerRegistry } from "./worker-registry.js";

const { RouterCall, buildContext, ROUTER_TOOLS } = await import("./router-call.js");

const NOW = Date.parse("2026-11-11T00:00:00.000Z");
let dir: string;

function makeRegistry(): WorkerRegistry {
  const registry = new WorkerRegistry();
  registry.addLocal({ id: "w-dev", kind: "opencode", display: "开发盒" });
  registry.addLocal({ id: "w-prod", kind: "omp", display: "生产盒" });
  registry.addLocal({ id: "w-off", kind: "omp", display: "离线盒" });
  registry.setOnline("w-dev", true);
  registry.setOnline("w-prod", true);
  registry.setOnline("w-off", false);
  return registry;
}

function ref(over: Partial<RouterTicketRef> = {}): RouterTicketRef {
  return {
    taskId: "t-active",
    workerId: "w-dev",
    title: "修复登录",
    scope: "登录链路",
    stage: "working",
    updatedAt: NOW - 1000,
    ...over,
  };
}

function baseInput(over: Partial<RouterCallInput> = {}): RouterCallInput {
  return {
    message: "修复登录问题",
    threadKey: "router",
    activeTickets: [ref()],
    idleTickets: [ref({ taskId: "t-idle", stage: "idle" })],
    threadWindow: ["上一条消息"],
    recentTasks: [],
    ruleNames: ["login-bug"],
    ...over,
  };
}

function response(...toolCalls: ModelToolCall[]): ModelResponse {
  return { toolCalls };
}

function dispatchCall(workerId: string, scope = "边界声明"): ModelToolCall {
  return { tool: "dispatch", args: { workerId, scope } };
}

function attachCall(taskId: string, note = "补充说明"): ModelToolCall {
  return { tool: "attach", args: { taskId, note } };
}

function askCall(options?: Array<{ label: string; action: string }>): ModelToolCall {
  return { tool: "askOwner", args: { question: "派给谁？", ...(options ? { options } : {}) } };
}

function sequencedModel(script: Array<ModelResponse | Error>): {
  callModel: CallModel;
  calls: () => number;
} {
  let index = 0;
  const callModel: CallModel = async () => {
    const next = script[index++];
    if (next === undefined) throw new Error("model script exhausted");
    if (next instanceof Error) throw next;
    return next;
  };
  return { callModel, calls: () => index };
}

function retryableError(message: string): Error {
  return Object.assign(new Error(message), { retryable: true });
}

function createFakeTimer() {
  const state = { callback: undefined as (() => void) | undefined, ms: 0, handles: 0 };
  const timer: TimerApi = {
    setTimeout(callback, ms) {
      state.callback = callback;
      state.ms = ms;
      state.handles++;
      return state.handles;
    },
    clearTimeout() {
      state.callback = undefined;
    },
  };
  function fire(): void {
    const callback = state.callback;
    state.callback = undefined;
    if (callback) callback();
  }
  return { timer, state, fire };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function makeCall(
  over: Partial<RouterCallOptions> & Pick<RouterCallOptions, "callModel">,
): InstanceType<typeof RouterCall> {
  return new RouterCall({ dir, registry: makeRegistry(), now: () => NOW, ...over });
}

function auditLines(): Array<Record<string, unknown>> {
  return readFileSync(join(dir, "router-audit.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yuyi-router-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("RouterCall per-item hard validation", () => {
  test("multiple valid decisions are accepted in model order, ready for execution", async () => {
    const prompts: string[] = [];
    const callModel: CallModel = async (prompt, tools) => {
      prompts.push(prompt);
      expect(tools).toEqual(ROUTER_TOOLS);
      return response(
        { tool: "dispatch", args: { workerId: "w-dev", scope: "登录链路", title: "修复登录" } },
        attachCall("t-active"),
        askCall([{ label: "取消", action: "cancel" }]),
      );
    };
    const result = await makeCall({ callModel }).run(baseInput());
    expect(result.degraded).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.refused).toEqual([]);
    expect(result.accepted).toEqual([
      { tool: "dispatch", args: { workerId: "w-dev", scope: "登录链路", title: "修复登录" } },
      { tool: "attach", args: { taskId: "t-active", note: "补充说明" } },
      {
        tool: "askOwner",
        args: { question: "派给谁？", options: [{ label: "取消", action: "cancel" }] },
      },
    ]);
    const parsed = JSON.parse(prompts[0]!) as { message: string; context: { workers: unknown[] } };
    expect(parsed.message).toBe("修复登录问题");
    expect(parsed.context.workers).toHaveLength(3);
  });

  test("one invalid item is refused with reason without aborting the batch", async () => {
    const { callModel } = sequencedModel([
      response(dispatchCall("ghost"), attachCall("t-active"), dispatchCall("w-prod")),
    ]);
    const result = await makeCall({ callModel }).run(baseInput());
    expect(result.degraded).toBe(false);
    expect(result.accepted.map((decision) => decision.tool)).toEqual(["attach", "dispatch"]);
    expect(result.refused).toEqual([
      {
        index: 0,
        tool: "dispatch",
        reason: "invalid_reference",
        args: { workerId: "ghost", scope: "边界声明" },
      },
    ]);
    expect(result.validation[0]).toEqual({
      index: 0,
      tool: "dispatch",
      status: "refused",
      reason: "invalid_reference",
    });
    expect(result.validation[1]?.status).toBe("accepted");
  });

  test("dispatch to a candidate-trust worker is refused", async () => {
    const registry = makeRegistry();
    registry.addRemoteCandidate("peer-1", "opencode", "远端盒");
    const { callModel } = sequencedModel([response(dispatchCall("peer-1"), dispatchCall("w-dev"))]);
    const result = await makeCall({ callModel, registry }).run(baseInput());
    expect(result.refused.map((item) => item.reason)).toEqual(["invalid_reference"]);
    expect(result.accepted).toHaveLength(1);
  });

  test("attach accepts active and wakeable idle tickets, refuses unknown taskId", async () => {
    const { callModel } = sequencedModel([
      response(attachCall("t-idle"), attachCall("t-active"), attachCall("t-ghost")),
    ]);
    const result = await makeCall({ callModel }).run(baseInput());
    expect(
      result.accepted.map((decision) => (decision.tool === "attach" ? decision.args.taskId : "")),
    ).toEqual(["t-idle", "t-active"]);
    expect(result.refused.map((item) => item.reason)).toEqual(["invalid_reference"]);
  });

  test("askOwner validates options limit and online-only workers", async () => {
    const five = [1, 2, 3, 4, 5].map((n) => ({ label: `w${n}`, action: "dispatch:w-dev" }));
    const { callModel } = sequencedModel([
      response(
        askCall(five),
        askCall([{ label: "离线", action: "dispatch:w-off" }]),
        askCall([{ label: "幽灵", action: "dispatch:ghost" }]),
        askCall([
          { label: "开发", action: "dispatch:w-dev" },
          { label: "其他", action: "cancel" },
        ]),
        askCall(),
      ),
    ]);
    const result = await makeCall({ callModel }).run(baseInput());
    expect(result.refused.map((item) => item.reason)).toEqual([
      "options_limit",
      "invalid_reference",
      "invalid_reference",
    ]);
    expect(result.accepted).toHaveLength(2);
    expect(result.degraded).toBe(false);
  });

  test("malformed args are refused as invalid_arguments", async () => {
    const { callModel } = sequencedModel([
      response(
        { tool: "dispatch", args: { workerId: "w-dev" } },
        { tool: "attach", args: { taskId: "t-active" } },
        { tool: "askOwner", args: { question: "" } },
        { tool: "dispatch", args: null },
      ),
    ]);
    const result = await makeCall({ callModel }).run(baseInput());
    expect(result.refused.map((item) => item.reason)).toEqual([
      "invalid_arguments",
      "invalid_arguments",
      "invalid_arguments",
      "invalid_arguments",
    ]);
    expect(result.degraded).toBe(true);
  });

  test("dispatch scope over 500 chars is truncated to the limit", async () => {
    const { callModel } = sequencedModel([response(dispatchCall("w-dev", "x".repeat(600)))]);
    const result = await makeCall({ callModel }).run(baseInput());
    const accepted = result.accepted[0];
    expect(accepted?.tool).toBe("dispatch");
    if (accepted?.tool === "dispatch") expect(accepted.args.scope).toHaveLength(500);
  });
});

describe("RouterCall degradation and truncation", () => {
  test("all-invalid batch degrades to askOwner with online workers <=4 plus other", async () => {
    const { callModel } = sequencedModel([response(dispatchCall("ghost"), attachCall("t-ghost"))]);
    const result = await makeCall({ callModel }).run(baseInput());
    expect(result.degraded).toBe(true);
    expect(result.accepted).toEqual([]);
    expect(result.fallback).toEqual({
      question: "路由需要确认：派给哪个 Worker？（校验错误：invalid_reference，invalid_reference）",
      options: [
        { label: "开发盒", action: "dispatch:w-dev" },
        { label: "生产盒", action: "dispatch:w-prod" },
        { label: "其他", action: "cancel" },
      ],
    });
  });

  test("zero decisions degrade to askOwner", async () => {
    const { callModel } = sequencedModel([response()]);
    const result = await makeCall({ callModel }).run(baseInput());
    expect(result.degraded).toBe(true);
    expect(result.fallback?.options).toHaveLength(3);
  });

  test("fallback caps online workers at 4 and works with zero online", async () => {
    const registry = new WorkerRegistry();
    for (let i = 0; i < 6; i++) {
      registry.addLocal({ id: `w${i}`, kind: "opencode", display: `盒${i}` });
      registry.setOnline(`w${i}`, true);
    }
    const { callModel } = sequencedModel([response()]);
    const result = await makeCall({ callModel, registry }).run(baseInput());
    expect(result.fallback?.options).toHaveLength(5);
    expect(result.fallback?.options?.[4]).toEqual({ label: "其他", action: "cancel" });
    const offline = new WorkerRegistry();
    offline.addLocal({ id: "w-off", kind: "omp", display: "离线盒" });
    const second = await makeCall({
      callModel: sequencedModel([response()]).callModel,
      registry: offline,
    }).run(baseInput());
    expect(second.fallback?.options).toEqual([{ label: "其他", action: "cancel" }]);
  });

  test("more than five valid dispatches are truncated with truncated=true", async () => {
    const calls = [1, 2, 3, 4, 5, 6, 7].map(() => dispatchCall("w-dev"));
    const { callModel } = sequencedModel([response(...calls)]);
    const result = await makeCall({ callModel }).run(baseInput());
    expect(result.accepted).toHaveLength(5);
    expect(result.truncated).toBe(true);
    expect(result.refused.map((item) => item.reason)).toEqual(["dispatch_limit", "dispatch_limit"]);
    expect(result.degraded).toBe(false);
  });

  test("truncation applies after validation: invalid items never consume dispatch slots", async () => {
    const calls = [dispatchCall("ghost"), ...[1, 2, 3, 4, 5, 6].map(() => dispatchCall("w-dev"))];
    const { callModel } = sequencedModel([response(...calls)]);
    const result = await makeCall({ callModel }).run(baseInput());
    expect(result.accepted).toHaveLength(5);
    expect(result.truncated).toBe(true);
    expect(result.refused.map((item) => item.reason)).toEqual([
      "invalid_reference",
      "dispatch_limit",
    ]);
  });
});

describe("RouterCall transport retry and timeout", () => {
  test("a retryable transport error is silently retried exactly once", async () => {
    const model = sequencedModel([
      retryableError("connection reset"),
      response(dispatchCall("w-dev")),
    ]);
    const result = await makeCall({ callModel: model.callModel }).run(baseInput());
    expect(model.calls()).toBe(2);
    expect(result.retries).toBe(1);
    expect(result.accepted).toHaveLength(1);
    expect(result.degraded).toBe(false);
  });

  test("retry exhaustion degrades to askOwner and records the error", async () => {
    const model = sequencedModel([retryableError("net down"), retryableError("net down again")]);
    const result = await makeCall({ callModel: model.callModel }).run(baseInput());
    expect(model.calls()).toBe(2);
    expect(result.degraded).toBe(true);
    expect(result.error).toBe("net down again");
    expect(result.fallback).toBeDefined();
  });

  test("a non-retryable error is not retried and degrades", async () => {
    const model = sequencedModel([new Error("bad api key")]);
    const result = await makeCall({ callModel: model.callModel }).run(baseInput());
    expect(model.calls()).toBe(1);
    expect(result.retries).toBe(0);
    expect(result.degraded).toBe(true);
    expect(result.error).toBe("bad api key");
  });

  test("timeout uses the 8s default budget, retries once, then degrades", async () => {
    const fake = createFakeTimer();
    let calls = 0;
    const callModel: CallModel = async () => {
      calls++;
      return new Promise<ModelResponse>(() => {});
    };
    const pending = makeCall({ callModel, timer: fake.timer }).run(baseInput());
    await flushMicrotasks();
    expect(fake.state.ms).toBe(8000);
    fake.fire();
    await flushMicrotasks();
    expect(calls).toBe(2);
    fake.fire();
    const result = await pending;
    expect(result.degraded).toBe(true);
    expect(result.retries).toBe(1);
    expect(result.error).toContain("8000ms");
  });

  test("the timeout budget is configurable", async () => {
    const fake = createFakeTimer();
    const callModel: CallModel = async () => new Promise<ModelResponse>(() => {});
    const pending = makeCall({ callModel, timer: fake.timer, budgetMs: 1234 }).run(baseInput());
    await flushMicrotasks();
    expect(fake.state.ms).toBe(1234);
    fake.fire();
    await flushMicrotasks();
    fake.fire();
    const result = await pending;
    expect(result.error).toContain("1234ms");
  });

  test("a successful response clears the timeout timer", async () => {
    const fake = createFakeTimer();
    const { callModel } = sequencedModel([response(dispatchCall("w-dev"))]);
    const result = await makeCall({ callModel, timer: fake.timer }).run(baseInput());
    expect(result.accepted).toHaveLength(1);
    expect(fake.state.callback).toBeUndefined();
  });
});

describe("RouterCall audit", () => {
  test("each call appends one audit line with input/output/validation/truncated", async () => {
    const first = sequencedModel([response(dispatchCall("w-dev"), dispatchCall("ghost"))]);
    await makeCall({ callModel: first.callModel }).run(baseInput());
    const second = sequencedModel([
      response(...[1, 2, 3, 4, 5, 6].map(() => dispatchCall("w-dev"))),
    ]);
    await makeCall({ callModel: second.callModel }).run(baseInput({ message: "第二条" }));
    const lines = auditLines();
    expect(lines).toHaveLength(2);
    const entry = lines[0]!;
    expect(Object.keys(entry).sort()).toEqual([
      "at",
      "degraded",
      "input",
      "output",
      "retries",
      "truncated",
      "validation",
    ]);
    expect(entry.at).toBe("2026-11-11T00:00:00.000Z");
    expect((entry.input as RouterCallInput).message).toBe("修复登录问题");
    expect((entry.output as ModelResponse).toolCalls).toHaveLength(2);
    expect(entry.validation).toEqual([
      { index: 0, tool: "dispatch", status: "accepted" },
      { index: 1, tool: "dispatch", status: "refused", reason: "invalid_reference" },
    ]);
    expect(entry.truncated).toBe(false);
    expect(lines[1]!.truncated).toBe(true);
    expect((lines[1]!.input as RouterCallInput).message).toBe("第二条");
  });

  test("transport failure is captured in the audit output", async () => {
    const model = sequencedModel([new Error("bad api key")]);
    await makeCall({ callModel: model.callModel }).run(baseInput());
    const entry = auditLines()[0]!;
    expect(entry.output).toEqual({ error: "bad api key" });
    expect(entry.degraded).toBe(true);
  });
});

describe("buildContext", () => {
  test("bounds threadWindow to the last 8 messages of 200 chars each", () => {
    const messages = Array.from({ length: 10 }, (_, i) => `m${i}-${"字".repeat(300)}`);
    const context = buildContext({
      registry: makeRegistry(),
      threadWindow: messages,
      activeTasks: [],
      recentTasks: [],
      ruleNames: [],
    });
    expect(context.threadWindow).toHaveLength(8);
    expect(context.threadWindow[0]!.startsWith("m2-")).toBe(true);
    expect(context.threadWindow.every((message) => message.length === 200)).toBe(true);
  });

  test("caps activeTasks at 5 sorted by updatedAt descending with scope summaries", () => {
    const tasks = Array.from({ length: 7 }, (_, i) =>
      ref({ taskId: `t${i}`, updatedAt: NOW - i * 1000, scope: "s".repeat(300) }),
    );
    const context = buildContext({
      registry: makeRegistry(),
      threadWindow: [],
      activeTasks: tasks,
      recentTasks: [],
      ruleNames: [],
    });
    expect(context.activeTasks.map((task) => task.taskId)).toEqual(["t0", "t1", "t2", "t3", "t4"]);
    expect(context.activeTasks[0]!.scope).toHaveLength(200);
  });

  test("caps recentTasks at 5 stubs and passes rule names without match keys", () => {
    const recentTasks = Array.from({ length: 7 }, (_, i) => ({
      taskId: `r${i}`,
      title: `旧票${i}`,
    }));
    const context = buildContext({
      registry: makeRegistry(),
      threadWindow: [],
      activeTasks: [],
      recentTasks,
      ruleNames: ["login-bug"],
    });
    expect(context.recentTasks).toHaveLength(5);
    expect(context.recentTasks[0]).toEqual({ taskId: "r0", title: "旧票0" });
    expect(context.ruleNames).toEqual(["login-bug"]);
  });

  test("workers include the full registry with trust tiers and fixed instructions", () => {
    const registry = makeRegistry();
    registry.addRemoteCandidate("peer-1", "opencode", "远端盒");
    const context = buildContext({
      registry,
      threadWindow: [],
      activeTasks: [],
      recentTasks: [],
      ruleNames: [],
    });
    expect(context.workers.map((worker) => worker.id)).toEqual([
      "w-dev",
      "w-prod",
      "w-off",
      "peer-1",
    ]);
    expect(context.workers[3]!.trust).toBe("candidate");
    expect(context.instructions).toContain("attach");
    expect(context.instructions).toContain("30");
    expect(context.instructions).toContain("不构成派单依据");
  });

  test("buildContext does not mutate its inputs", () => {
    const input: BuildContextInput = {
      registry: makeRegistry(),
      threadWindow: ["m1", "m2"],
      activeTasks: [ref({ taskId: "a", updatedAt: 1 }), ref({ taskId: "b", updatedAt: 2 })],
      recentTasks: [],
      ruleNames: [],
    };
    buildContext(input);
    expect(input.activeTasks.map((task) => task.taskId)).toEqual(["a", "b"]);
    expect(input.threadWindow).toEqual(["m1", "m2"]);
  });
});
