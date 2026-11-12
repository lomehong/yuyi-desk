// v3 Thread 队列（§4.2④ F19）：每 threadKey 至多一个在途路由调用；在途 trigger 排队，完成后 drain 合并批处理。
export type RouteFn<TTrigger, TDecision> = (batch: TTrigger[]) => Promise<TDecision>;

interface PendingEntry<TTrigger, TDecision> {
  trigger: TTrigger;
  routeFn: RouteFn<TTrigger, TDecision>;
  resolve: (decision: TDecision) => void;
  reject: (reason: unknown) => void;
}

interface ThreadState<TTrigger, TDecision> {
  running: boolean;
  pending: Array<PendingEntry<TTrigger, TDecision>>;
}

export class ThreadQueue<TTrigger, TDecision> {
  private readonly threads = new Map<string, ThreadState<TTrigger, TDecision>>();

  // Fast-Path 重判由调用方在 routeFn 内做（drain 时点注入最新票快照）。
  enqueue(
    threadKey: string,
    trigger: TTrigger,
    routeFn: RouteFn<TTrigger, TDecision>,
  ): Promise<TDecision> {
    let state = this.threads.get(threadKey);
    if (!state) {
      state = { running: false, pending: [] };
      this.threads.set(threadKey, state);
    }
    const current = state;
    return new Promise<TDecision>((resolve, reject) => {
      const entry: PendingEntry<TTrigger, TDecision> = { trigger, routeFn, resolve, reject };
      if (current.running) {
        current.pending.push(entry);
        return;
      }
      current.running = true;
      void this.runBatch(current, [entry]);
    });
  }

  // 批内决议共享：routeFn 取批首 trigger 携带者（同 thread 调用方恒传同一路由函数）。
  private async runBatch(
    state: ThreadState<TTrigger, TDecision>,
    entries: Array<PendingEntry<TTrigger, TDecision>>,
  ): Promise<void> {
    const routeFn = entries[0].routeFn;
    const batch = entries.map((entry) => entry.trigger);
    try {
      const decision = await routeFn(batch);
      for (const entry of entries) entry.resolve(decision);
    } catch (error) {
      for (const entry of entries) entry.reject(error);
    } finally {
      const next = state.pending.splice(0, state.pending.length);
      if (next.length > 0) {
        void this.runBatch(state, next);
      } else {
        state.running = false;
      }
    }
  }
}
