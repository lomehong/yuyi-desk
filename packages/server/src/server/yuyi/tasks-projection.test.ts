import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TasksProjectionStore } from "./tasks-projection.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yuyi-projection-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function store(opts: { onCorruptLine?: (line: string) => void } = {}) {
  return new TasksProjectionStore({ dir, snapshotDebounceMs: 0, ...opts });
}

describe("TasksProjectionStore", () => {
  test("assigns monotonic seq and reads rows back", async () => {
    const s = store();
    await s.load();
    const a = await s.update("task-a", { title: "A", stage: "working" });
    const b = await s.update("task-b", { title: "B", stage: "queued" });
    expect(a.seq).toBe(1);
    expect(b.seq).toBe(2);
    expect(s.get("task-a")?.title).toBe("A");
    expect(s.lastSeq).toBe(2);
    expect(s.list({ since: 1 }).map((r) => r.taskId)).toEqual(["task-b"]);
  });

  test("replays jsonl on load after restart", async () => {
    const s = store();
    await s.load();
    await s.update("task-a", { title: "A", stage: "working" });
    await s.update("task-a", { stage: "idle" });
    await s.flushSnapshot();

    const revived = store();
    await revived.load();
    expect(revived.get("task-a")?.stage).toBe("idle");
    expect(revived.get("task-a")?.title).toBe("A");
    expect(revived.lastSeq).toBe(2);
  });

  test("snapshot plus tail replay recovers writes after the watermark", async () => {
    const s = store();
    await s.load();
    await s.update("task-a", { title: "A", stage: "working" });
    await s.flushSnapshot();
    await s.update("task-b", { title: "B", stage: "queued" });

    const revived = store();
    await revived.load();
    expect(
      revived
        .list()
        .map((r) => r.taskId)
        .sort(),
    ).toEqual(["task-a", "task-b"]);
    expect(revived.lastSeq).toBe(2);
    const next = await revived.update("task-c", { title: "C", stage: "working" });
    expect(next.seq).toBe(3);
  });

  test("skips corrupt lines with a warning and keeps valid rows", async () => {
    const s = store();
    await s.load();
    await s.update("task-a", { title: "A", stage: "working" });
    await s.flushSnapshot();
    const corrupt: string[] = [];
    const jsonl = join(dir, "tasks-projection.jsonl");
    await writeFile(jsonl, `${await readFile(jsonl, "utf8")}{not json}\n`);

    const revived = store({ onCorruptLine: (line) => corrupt.push(line) });
    await revived.load();
    expect(revived.get("task-a")?.title).toBe("A");
    expect(corrupt).toHaveLength(1);
  });

  test("serializes concurrent updates without lost writes", async () => {
    const s = store();
    await s.load();
    await s.update("task-a", { title: "A", stage: "working" });
    await Promise.all([
      s.update("task-a", (row) => ({ ...row, title: "A2" })),
      s.update("task-a", (row) => ({ ...row, stage: "idle" })),
    ]);
    const row = s.get("task-a");
    expect(row?.title).toBe("A2");
    expect(row?.stage).toBe("idle");
    expect(row?.seq).toBe(3);
  });

  test("tracks pending effects until marked done and survives reload", async () => {
    const s = store();
    await s.load();
    await s.update(
      "task-a",
      { title: "A", stage: "working" },
      {
        effects: [{ kind: "deliver", key: "task-a:1" }],
      },
    );
    expect(s.pendingEffects()).toEqual([
      expect.objectContaining({ taskId: "task-a", kind: "deliver", key: "task-a:1", seq: 1 }),
    ]);
    await s.markEffectDone("task-a", "deliver", 1);
    expect(s.pendingEffects()).toHaveLength(0);

    await s.update("task-a", { stage: "idle" }, { effects: [{ kind: "sse", key: "task-a:2" }] });
    const revived = store();
    await revived.load();
    expect(revived.pendingEffects()).toEqual([
      expect.objectContaining({ taskId: "task-a", kind: "sse", seq: 2 }),
    ]);
  });
});
