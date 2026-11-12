import { describe, expect, test } from "vitest";
import { periodicReconcile, startupReconcile } from "./task-reconcile.js";
import type { ReconcileContext } from "./task-reconcile.js";

function ctx(over: Partial<ReconcileContext> = {}): ReconcileContext {
  return {
    rows: [],
    coreEvents: () => [],
    attachedTriggers: [],
    workers: [],
    now: 1_000_000,
    staleAfterMs: 2 * 3_600_000,
    ...over,
  };
}

const row = (taskId: string, stage: string, extra: Record<string, unknown> = {}) => ({
  taskId,
  seq: 1,
  stage,
  effectMarks: { deliver: 0, sse: 0, notify: 0, release: 0 },
  createdAt: 0,
  ...extra,
});

describe("startupReconcile", () => {
  test("flags triggers whose ticket is missing as orphan", () => {
    const actions = startupReconcile(
      ctx({
        attachedTriggers: [
          { triggerId: "m1", taskId: "ghost", delivered: false, acknowledged: false },
        ],
      }),
    );
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "orphan", taskId: "ghost", triggerId: "m1" }),
    );
  });

  test("ends running assignments with no in-flight run as unknown", () => {
    const actions = startupReconcile(
      ctx({
        rows: [
          row("t1", "working", {
            assignments: [{ workerId: "w1", replyTo: "m1", state: "running" }],
          }),
        ],
        workers: [{ id: "w1", online: true, hasFreeSlot: true, hasInFlightRun: false }],
      }),
    );
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "end_unknown", taskId: "t1", workerId: "w1" }),
    );
  });

  test("does not end remote workers without local run concept", () => {
    const actions = startupReconcile(
      ctx({
        rows: [
          row("t1", "working", {
            assignments: [{ workerId: "remote", replyTo: "m1", state: "running" }],
          }),
        ],
        workers: [
          { id: "remote", online: true, hasFreeSlot: true, hasInFlightRun: false, remote: true },
        ],
      }),
    );
    expect(actions.filter((a) => a.kind === "end_unknown")).toHaveLength(0);
  });

  test("delivers queued tickets when the worker has a free slot", () => {
    const actions = startupReconcile(
      ctx({
        rows: [
          row("t1", "queued", {
            assignments: [{ workerId: "w1", replyTo: "m1", state: "pending" }],
          }),
        ],
        workers: [{ id: "w1", online: true, hasFreeSlot: true, hasInFlightRun: false }],
      }),
    );
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "deliver_queued", taskId: "t1" }),
    );
  });

  test("releases undelivered triggers when the ticket ended", () => {
    const actions = startupReconcile(
      ctx({
        rows: [row("t1", "idle")],
        attachedTriggers: [
          { triggerId: "m2", taskId: "t1", delivered: false, acknowledged: false },
        ],
      }),
    );
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "release", taskId: "t1", triggerId: "m2" }),
    );
  });

  test("drains effects behind the watermark", () => {
    const actions = startupReconcile(
      ctx({
        rows: [
          row("t1", "working", {
            pendingEffects: [{ kind: "deliver", key: "t1:dispatch", seq: 1 }],
          }),
        ],
      }),
    );
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "drain_effect", taskId: "t1", effectKind: "deliver" }),
    );
  });
});

describe("periodicReconcile", () => {
  test("marks working tickets stale after the threshold without turn activity", () => {
    const actions = periodicReconcile(
      ctx({
        rows: [row("t1", "working", { lastTurnAt: 0 })],
        now: 3 * 3_600_000,
      }),
    );
    expect(actions).toContainEqual(expect.objectContaining({ kind: "stall", taskId: "t1" }));
  });

  test("does not mark recent activity stale", () => {
    const actions = periodicReconcile(
      ctx({
        rows: [row("t1", "working", { lastTurnAt: 2 * 3_600_000 })],
        now: 3 * 3_600_000,
      }),
    );
    expect(actions.filter((a) => a.kind === "stall")).toHaveLength(0);
  });

  test("advances queued tickets on free slots", () => {
    const actions = periodicReconcile(
      ctx({
        rows: [
          row("t1", "queued", {
            assignments: [{ workerId: "w1", replyTo: "m1", state: "pending" }],
          }),
        ],
        workers: [{ id: "w1", online: true, hasFreeSlot: true, hasInFlightRun: false }],
      }),
    );
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "deliver_queued", taskId: "t1" }),
    );
  });
});
