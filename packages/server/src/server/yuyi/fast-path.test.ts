import { describe, expect, test } from "vitest";
import { tmpdir } from "node:os";
import type { ActiveTicketSnapshot, FastPathInput } from "./fast-path.js";
import { RuleStore } from "./router-rules.js";
import { WorkerRegistry } from "./worker-registry.js";

const { resolveFastPath } = await import("./fast-path.js");

const NOW = Date.parse("2026-11-11T00:00:00.000Z");
const MINUTE = 60_000;

function makeRegistry(): WorkerRegistry {
  const registry = new WorkerRegistry();
  registry.addLocal({ id: "w-dev", kind: "opencode", display: "开发盒" });
  registry.addLocal({ id: "w-prod", kind: "omp", display: "生产盒" });
  registry.setOnline("w-dev", true);
  registry.setOnline("w-prod", true);
  return registry;
}

function ticket(over: Partial<ActiveTicketSnapshot> = {}): ActiveTicketSnapshot {
  return {
    taskId: "task-1",
    workerId: "w-dev",
    updatedAt: NOW - MINUTE,
    stage: "working",
    ...over,
  };
}

function input(over: Partial<FastPathInput> = {}): FastPathInput {
  return {
    message: "修复登录问题",
    threadKey: "router",
    threadKind: "router",
    activeTickets: [],
    registry: makeRegistry(),
    rules: new RuleStore({ dir: tmpdir() }),
    cwd: "/repo",
    now: NOW,
    ...over,
  };
}

describe("resolveFastPath rule 1: @single mention", () => {
  test("exact display mention dispatches directly with reason=mention (case-insensitive)", () => {
    expect(resolveFastPath(input({ message: "@开发盒 修复登录" }))).toEqual({
      kind: "direct",
      workerId: "w-dev",
      reason: "mention",
    });
  });

  test("a unique prefix mention resolves", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "opencode:devbox" });
    expect(resolveFastPath(input({ message: "@opencode fix it", registry }))).toEqual({
      kind: "direct",
      workerId: "w1",
      reason: "mention",
    });
  });

  test("colon-form display mentions keep the internal colon", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "opencode:devbox" });
    registry.addLocal({ id: "w2", kind: "opencode", display: "opencode:prod" });
    expect(resolveFastPath(input({ message: "@opencode:devbox fix", registry }))?.workerId).toBe(
      "w1",
    );
  });

  test("an offline mention becomes dispatch+queued and never reroutes", () => {
    const registry = makeRegistry();
    registry.setOnline("w-dev", false);
    expect(resolveFastPath(input({ message: "@开发盒 修复登录", registry }))).toEqual({
      kind: "dispatch",
      workerId: "w-dev",
      reason: "mention",
      queued: true,
    });
  });

  test("presence unknown (online absent) is not treated as offline", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "alpha" });
    expect(resolveFastPath(input({ message: "@alpha go", registry }))).toEqual({
      kind: "direct",
      workerId: "w1",
      reason: "mention",
    });
  });

  test("trailing punctuation is not part of the mention token", () => {
    expect(resolveFastPath(input({ message: "请 @开发盒，修复登录" }))?.workerId).toBe("w-dev");
  });

  test("an email-style a@b is not a mention", () => {
    expect(resolveFastPath(input({ message: "联系 dev@开发盒 谢谢" }))?.kind).not.toBe("direct");
  });

  test("an unknown mention token falls through to later rules", () => {
    expect(resolveFastPath(input({ message: "@ghost 修复" }))).toEqual({ kind: "miss" });
  });

  test("an ambiguous prefix does not hit and falls through to miss", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "opencode:devbox" });
    registry.addLocal({ id: "w2", kind: "opencode", display: "opencode:prod" });
    registry.setOnline("w1", true);
    registry.setOnline("w2", true);
    expect(resolveFastPath(input({ message: "@opencode fix", registry }))).toEqual({
      kind: "miss",
    });
  });

  test("an ambiguous prefix still allows the single-worker rule downstream", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "opencode:devbox" });
    registry.addLocal({ id: "w2", kind: "opencode", display: "opencode:prod" });
    registry.setOnline("w1", true);
    expect(resolveFastPath(input({ message: "@opencode fix", registry }))).toEqual({
      kind: "direct",
      workerId: "w1",
      reason: "single-worker",
    });
  });
});

describe("resolveFastPath rule 1b: @multi mention", () => {
  test("two uniquely resolved mentions return multi-dispatch in message order", () => {
    expect(resolveFastPath(input({ message: "@生产盒 @开发盒 一起修" }))).toEqual({
      kind: "multi-dispatch",
      workerIds: ["w-prod", "w-dev"],
      reason: "mention",
    });
  });

  test("duplicate mentions of the same worker collapse to a single direct dispatch", () => {
    expect(resolveFastPath(input({ message: "@开发盒 @开发盒 修复" }))).toEqual({
      kind: "direct",
      workerId: "w-dev",
      reason: "mention",
    });
  });

  test("unresolved tokens are ignored; one resolved mention stays single", () => {
    expect(resolveFastPath(input({ message: "@ghost @开发盒 修复" }))).toEqual({
      kind: "direct",
      workerId: "w-dev",
      reason: "mention",
    });
  });
});

describe("resolveFastPath rule 2: thread affinity", () => {
  test("direct thread with multiple active tickets attaches to the most recently updated", () => {
    const tickets = [
      ticket({ taskId: "old", updatedAt: NOW - 30 * MINUTE }),
      ticket({ taskId: "recent", updatedAt: NOW - 2 * MINUTE }),
      ticket({ taskId: "mid", updatedAt: NOW - 10 * MINUTE }),
    ];
    expect(
      resolveFastPath(input({ threadKind: "direct", threadKey: "peer-1", activeTickets: tickets })),
    ).toEqual({
      kind: "attach",
      taskId: "recent",
      reason: "thread-affinity",
    });
  });

  test("direct thread with a single active ticket attaches regardless of age", () => {
    const tickets = [ticket({ taskId: "stale", updatedAt: NOW - 24 * 60 * MINUTE })];
    expect(resolveFastPath(input({ threadKind: "direct", activeTickets: tickets }))?.taskId).toBe(
      "stale",
    );
  });

  test("direct thread affinity does not require the worker to be online", () => {
    const registry = makeRegistry();
    registry.setOnline("w-dev", false);
    registry.setOnline("w-prod", false);
    const tickets = [ticket({ taskId: "t1" })];
    expect(
      resolveFastPath(input({ threadKind: "direct", activeTickets: tickets, registry }))?.kind,
    ).toBe("attach");
  });

  test("task thread deterministically attaches to input.taskId", () => {
    expect(
      resolveFastPath(
        input({
          threadKind: "task",
          threadKey: "task:t-9",
          taskId: "t-9",
          activeTickets: [ticket({ taskId: "other" })],
        }),
      ),
    ).toEqual({ kind: "attach", taskId: "t-9", reason: "thread-affinity" });
  });

  test("router thread with exactly one active ticket inside 10min attaches", () => {
    const tickets = [ticket({ taskId: "t1", updatedAt: NOW - 9 * MINUTE - 59_000 })];
    expect(resolveFastPath(input({ activeTickets: tickets }))).toEqual({
      kind: "attach",
      taskId: "t1",
      reason: "thread-affinity",
    });
  });

  test("router thread ticket exactly at the 10min boundary falls outside the window", () => {
    const tickets = [ticket({ taskId: "t1", updatedAt: NOW - 10 * MINUTE })];
    expect(resolveFastPath(input({ activeTickets: tickets }))).toEqual({ kind: "miss" });
  });

  test("router thread with two active tickets falls through to miss", () => {
    const tickets = [ticket({ taskId: "t1" }), ticket({ taskId: "t2", updatedAt: NOW - 30_000 })];
    expect(resolveFastPath(input({ activeTickets: tickets }))).toEqual({ kind: "miss" });
  });

  test("closed tickets never count for affinity", () => {
    const closed = [ticket({ taskId: "c1", stage: "closed" })];
    expect(resolveFastPath(input({ activeTickets: closed }))).toEqual({ kind: "miss" });
    expect(resolveFastPath(input({ threadKind: "direct", activeTickets: closed }))).toEqual({
      kind: "miss",
    });
  });

  test("idle tickets are attachable (wake semantics)", () => {
    const tickets = [ticket({ taskId: "idle-1", stage: "idle" })];
    expect(resolveFastPath(input({ activeTickets: tickets }))?.taskId).toBe("idle-1");
  });

  test("a mention outranks thread affinity", () => {
    const tickets = [ticket({ taskId: "t1" })];
    expect(
      resolveFastPath(
        input({ message: "@生产盒 修复", threadKind: "direct", activeTickets: tickets }),
      ),
    ).toEqual({
      kind: "direct",
      workerId: "w-prod",
      reason: "mention",
    });
  });

  test("thread affinity outranks the single-worker rule", () => {
    const registry = makeRegistry();
    registry.setOnline("w-prod", false);
    const tickets = [ticket({ taskId: "t1" })];
    expect(resolveFastPath(input({ activeTickets: tickets, registry }))?.kind).toBe("attach");
  });
});

describe("resolveFastPath rules 3-4: single worker and rule store", () => {
  test("exactly one online matchable worker dispatches with reason=single-worker", () => {
    const registry = makeRegistry();
    registry.setOnline("w-prod", false);
    expect(resolveFastPath(input({ registry }))).toEqual({
      kind: "direct",
      workerId: "w-dev",
      reason: "single-worker",
    });
  });

  test("two online workers fall through to miss", () => {
    expect(resolveFastPath(input())).toEqual({ kind: "miss" });
  });

  test("zero online workers fall through to miss", () => {
    const registry = makeRegistry();
    registry.setOnline("w-dev", false);
    registry.setOnline("w-prod", false);
    expect(resolveFastPath(input({ registry }))).toEqual({ kind: "miss" });
  });

  test("a candidate worker online does not count as single worker", () => {
    const registry = new WorkerRegistry();
    registry.addRemoteCandidate("peer-1", "opencode", "远端盒");
    registry.setOnline("peer-1", true);
    expect(resolveFastPath(input({ registry }))).toEqual({ kind: "miss" });
  });

  test("rule store hit dispatches with reason=rule:<name> and respects pathPrefix", () => {
    const rules = new RuleStore({ dir: tmpdir() });
    rules.add({
      name: "login-bug",
      match: { keywords: ["登录"], pathPrefix: "/repo/app" },
      workerId: "w-prod",
      enabled: true,
      source: "manual",
      createdAt: "2026-11-01T00:00:00.000Z",
      hits: 0,
    });
    expect(resolveFastPath(input({ rules, cwd: "/repo/app/src" }))).toEqual({
      kind: "direct",
      workerId: "w-prod",
      reason: "rule:login-bug",
    });
    expect(resolveFastPath(input({ rules, cwd: "/repo/server" }))).toEqual({ kind: "miss" });
  });

  test("the single-worker rule outranks the rule store", () => {
    const registry = makeRegistry();
    registry.setOnline("w-prod", false);
    const rules = new RuleStore({ dir: tmpdir() });
    rules.add({
      name: "login-bug",
      match: { keywords: ["登录"] },
      workerId: "w-prod",
      enabled: true,
      source: "manual",
      createdAt: "2026-11-01T00:00:00.000Z",
      hits: 0,
    });
    expect(resolveFastPath(input({ registry, rules }))?.reason).toBe("single-worker");
  });

  test("resolveFastPath is pure: a rule hit does not increment hits (caller counts on execution)", () => {
    const rules = new RuleStore({ dir: tmpdir() });
    rules.add({
      name: "login-bug",
      match: { keywords: ["登录"] },
      workerId: "w-prod",
      enabled: true,
      source: "manual",
      createdAt: "2026-11-01T00:00:00.000Z",
      hits: 0,
    });
    resolveFastPath(input({ rules }));
    expect(rules.rules()[0]!.hits).toBe(0);
  });

  test("no candidates at all yields miss", () => {
    const registry = new WorkerRegistry();
    expect(resolveFastPath(input({ registry, message: "你好" }))).toEqual({ kind: "miss" });
  });

  test("M3-R3 performance gate: 1000 fast-path resolutions complete within 1s", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w-dev", kind: "opencode", display: "开发盒" });
    registry.setOnline("w-dev", true);
    const rules = new RuleStore({ dir: tmpdir() });
    const start = performance.now();
    for (let i = 0; i < 1000; i++) {
      resolveFastPath(input({ registry, rules, message: `修复登录问题 ${i}` }));
    }
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
