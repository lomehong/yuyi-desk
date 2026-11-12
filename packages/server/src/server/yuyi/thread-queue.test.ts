import { describe, expect, test } from "vitest";

interface Trigger {
  id: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe("ThreadQueue", () => {
  test("three triggers arriving during one in-flight call drain as a single merged batch", async () => {
    const { ThreadQueue } = await import("./thread-queue.js");
    const queue = new ThreadQueue<Trigger, string>();
    const first = createDeferred<string>();
    const calls: Trigger[][] = [];
    let inFlight = 0;
    let peak = 0;
    const routeFn = async (batch: Trigger[]): Promise<string> => {
      calls.push([...batch]);
      inFlight++;
      peak = Math.max(peak, inFlight);
      const decision = await (calls.length === 1
        ? first.promise
        : Promise.resolve(batch.map((t) => t.id).join("+")));
      inFlight--;
      return decision;
    };
    const p1 = queue.enqueue("t1", { id: "a" }, routeFn);
    const p2 = queue.enqueue("t1", { id: "b" }, routeFn);
    const p3 = queue.enqueue("t1", { id: "c" }, routeFn);
    await flushMicrotasks();
    expect(calls).toEqual([[{ id: "a" }]]);
    first.resolve("first");
    expect(await p1).toBe("first");
    const merged = await Promise.all([p2, p3]);
    expect(merged).toEqual(["b+c", "b+c"]);
    expect(calls).toEqual([[{ id: "a" }], [{ id: "b" }, { id: "c" }]]);
    expect(peak).toBe(1);
  });

  test("sequential triggers each start their own single-item call", async () => {
    const { ThreadQueue } = await import("./thread-queue.js");
    const queue = new ThreadQueue<Trigger, string>();
    const calls: Trigger[][] = [];
    const routeFn = async (batch: Trigger[]): Promise<string> => {
      calls.push([...batch]);
      return batch.map((t) => t.id).join("+");
    };
    expect(await queue.enqueue("t1", { id: "a" }, routeFn)).toBe("a");
    expect(await queue.enqueue("t1", { id: "b" }, routeFn)).toBe("b");
    expect(calls).toEqual([[{ id: "a" }], [{ id: "b" }]]);
  });

  test("different thread keys run concurrently without merging", async () => {
    const { ThreadQueue } = await import("./thread-queue.js");
    const queue = new ThreadQueue<Trigger, string>();
    const gate = createDeferred<void>();
    const calls: Trigger[][] = [];
    const routeFn = async (batch: Trigger[]): Promise<string> => {
      calls.push([...batch]);
      await gate.promise;
      return batch.map((t) => t.id).join("+");
    };
    const p1 = queue.enqueue("t1", { id: "a" }, routeFn);
    const p2 = queue.enqueue("t2", { id: "b" }, routeFn);
    await flushMicrotasks();
    expect(calls).toEqual([[{ id: "a" }], [{ id: "b" }]]);
    gate.resolve();
    expect(await p1).toBe("a");
    expect(await p2).toBe("b");
  });

  test("triggers arriving during a drain merge into the next batch (FIFO)", async () => {
    const { ThreadQueue } = await import("./thread-queue.js");
    const queue = new ThreadQueue<Trigger, string>();
    const first = createDeferred<string>();
    const second = createDeferred<string>();
    const calls: Trigger[][] = [];
    let n = 0;
    const routeFn = async (batch: Trigger[]): Promise<string> => {
      calls.push([...batch]);
      n++;
      if (n === 1) return first.promise;
      if (n === 2) return second.promise;
      return batch.map((t) => t.id).join("+");
    };
    const p1 = queue.enqueue("t1", { id: "a" }, routeFn);
    const p2 = queue.enqueue("t1", { id: "b" }, routeFn);
    await flushMicrotasks();
    first.resolve("first");
    await flushMicrotasks();
    const p3 = queue.enqueue("t1", { id: "c" }, routeFn);
    const p4 = queue.enqueue("t1", { id: "d" }, routeFn);
    expect(await p1).toBe("first");
    await flushMicrotasks();
    expect(calls).toEqual([[{ id: "a" }], [{ id: "b" }]]);
    second.resolve("second");
    expect(await p2).toBe("second");
    const merged = await Promise.all([p3, p4]);
    expect(merged).toEqual(["c+d", "c+d"]);
    expect(calls).toEqual([[{ id: "a" }], [{ id: "b" }], [{ id: "c" }, { id: "d" }]]);
  });

  test("routeFn rejection rejects only the triggers of that batch", async () => {
    const { ThreadQueue } = await import("./thread-queue.js");
    const queue = new ThreadQueue<Trigger, string>();
    const boom = new Error("route failed");
    const p1 = queue.enqueue("t1", { id: "a" }, async () => {
      throw boom;
    });
    await expect(p1).rejects.toBe(boom);
    expect(await queue.enqueue("t1", { id: "b" }, async (batch) => batch[0]!.id)).toBe("b");
    expect(await queue.enqueue("t2", { id: "c" }, async (batch) => batch[0]!.id)).toBe("c");
  });

  test("a rejection during drain does not lose queued triggers", async () => {
    const { ThreadQueue } = await import("./thread-queue.js");
    const queue = new ThreadQueue<Trigger, string>();
    const first = createDeferred<string>();
    const boom = new Error("drain failed");
    const calls: Trigger[][] = [];
    let n = 0;
    const routeFn = async (batch: Trigger[]): Promise<string> => {
      calls.push([...batch]);
      n++;
      if (n === 1) return first.promise;
      if (n === 2) throw boom;
      return batch.map((t) => t.id).join("+");
    };
    const p1 = queue.enqueue("t1", { id: "a" }, routeFn);
    const p2 = queue.enqueue("t1", { id: "b" }, routeFn);
    await flushMicrotasks();
    first.resolve("first");
    await expect(p1).resolves.toBe("first");
    await expect(p2).rejects.toBe(boom);
    expect(await queue.enqueue("t1", { id: "c" }, routeFn)).toBe("c");
    expect(calls).toEqual([[{ id: "a" }], [{ id: "b" }], [{ id: "c" }]]);
  });

  test("each trigger is routed exactly once", async () => {
    const { ThreadQueue } = await import("./thread-queue.js");
    const queue = new ThreadQueue<Trigger, string>();
    const gate = createDeferred<string>();
    const seen: string[] = [];
    const routeFn = async (batch: Trigger[]): Promise<string> => {
      for (const trigger of batch) seen.push(trigger.id);
      if (batch[0]!.id === "a") return gate.promise;
      return "ok";
    };
    const promises = [
      queue.enqueue("t1", { id: "a" }, routeFn),
      queue.enqueue("t1", { id: "b" }, routeFn),
      queue.enqueue("t1", { id: "c" }, routeFn),
      queue.enqueue("t1", { id: "d" }, routeFn),
    ];
    await flushMicrotasks();
    gate.resolve("ok");
    await Promise.all(promises);
    expect(seen).toEqual(["a", "b", "c", "d"]);
  });
});
