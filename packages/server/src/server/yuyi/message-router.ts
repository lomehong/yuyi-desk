import type { YuyiMessage } from "@qianji/protocol";
import { resolveFastPath, type ActiveTicketSnapshot } from "./fast-path.js";
import { RouterCall, type CallModel, type RouterTicketRef } from "./router-call.js";
import type { RuleStore } from "./router-rules.js";
import type { TicketStage } from "./task-stage.js";
import { ThreadQueue } from "./thread-queue.js";
import type { TasksProjectionStore } from "./tasks-projection.js";
import type { TicketWriter } from "./core-writer.js";
import type { WorkerRegistry } from "./worker-registry.js";

export interface RouteInput {
  text: string;
  threadKey: string;
  threadKind: "router" | "direct" | "task";
  taskId?: string;
  messageId: string;
  myName?: string;
}

export interface RouteResolution {
  kind: "direct" | "fast-path" | "router-llm" | "ask-owner";
  rule?: string;
  workerId?: string;
  taskId?: string;
  taskIds?: string[];
}

export interface MessageRouterOptions {
  store: TasksProjectionStore;
  writer: TicketWriter;
  registry: WorkerRegistry;
  rules: RuleStore;
  callModel: CallModel;
  auditDir: string;
  /** v3 G21：Router 上下文窗口的数据源（§5.4 threadWindow 最近 8 条 Owner 消息） */
  conversations?: {
    history(
      peerKey: string,
      tail?: number,
    ): Promise<Array<{ text: string; dir: string; triggerKind?: string }>>;
  };
  cwd?: string;
  now?: () => number;
  budgetMs?: number;
}

function safeTaskId(messageId: string, suffix = ""): string {
  // 先去横线再截断：避免 dashed UUID 截出悬挂 "-"（如 t_xxxx-ad51-）
  const clean = messageId
    .replace(/-/g, "")
    .replace(/[^A-Za-z0-9_]/g, "")
    .slice(0, 24);
  return `t_${clean}${suffix}`;
}

/** 派单管线编排（v3 §4.2）：Thread 队列批处理 → Fast-Path → Router LLM → 决议执行 */
export class MessageRouter {
  private readonly opts: MessageRouterOptions;
  private readonly now: () => number;
  private readonly queue = new ThreadQueue<RouteInput, RouteResolution>();

  constructor(opts: MessageRouterOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  route(input: RouteInput): Promise<RouteResolution> {
    return this.queue.enqueue(input.threadKey, input, (batch) => this.routeBatch(batch));
  }

  /**
   * v3 G15（§4.2④ / §8:412 验收「连发三条 = 单票 + 两条 attach」）：
   * 只对批首 trigger 做路由决策；批内其余 trigger 确定性 attach 到首个决议的票，
   * 不再「只路由批末 trigger、其余内容丢弃」。
   */
  private async routeBatch(batch: RouteInput[]): Promise<RouteResolution> {
    const first = batch[0]!;
    const resolution = await this.routeSingle(first);
    const taskId = resolution.taskId ?? resolution.taskIds?.[0];
    if (taskId) {
      for (const input of batch.slice(1)) {
        await this.attachDeliver(input, taskId);
      }
    }
    return resolution;
  }

  private snapshots(): ActiveTicketSnapshot[] {
    return this.opts.store.list().map((row) => ({
      taskId: row.taskId,
      workerId:
        row.assignments?.find((a) => a.state !== "ended")?.workerId ??
        row.assignments?.[0]?.workerId ??
        "",
      updatedAt: row.lastTurnAt ?? row.createdAt,
      stage: row.stage as TicketStage,
    }));
  }

  private async routeSingle(input: RouteInput): Promise<RouteResolution> {
    const decision = resolveFastPath({
      message: input.text,
      threadKey: input.threadKey,
      threadKind: input.threadKind,
      activeTickets: this.snapshots(),
      registry: this.opts.registry,
      rules: this.opts.rules,
      cwd: this.opts.cwd ?? process.cwd(),
      now: this.now(),
      taskId: input.taskId,
    });
    switch (decision.kind) {
      case "direct":
      case "dispatch": {
        const reason = decision.reason ?? "";
        const taskId = await this.dispatchTicket(
          input,
          decision.workerId!,
          reason,
          decision.queued,
        );
        // G18：规则命中在执行侧计数（resolveFastPath 保持纯函数）
        if (reason.startsWith("rule:")) {
          const rule = this.opts.rules.rules().find((r) => r.name === reason.slice("rule:".length));
          if (rule) this.opts.rules.hit(rule);
        }
        return {
          kind: reason === "mention" ? "direct" : "fast-path",
          rule: reason,
          workerId: decision.workerId,
          taskId,
        };
      }
      case "multi-dispatch": {
        const taskIds: string[] = [];
        for (const [index, workerId] of (decision.workerIds ?? []).entries()) {
          taskIds.push(
            await this.dispatchTicket(
              input,
              workerId,
              "mention",
              false,
              `_${index}`,
              input.messageId,
            ),
          );
        }
        return { kind: "direct", rule: "mention", workerId: decision.workerIds?.[0], taskIds };
      }
      case "attach": {
        await this.attachDeliver(input, decision.taskId!);
        const row = this.opts.store.get(decision.taskId!);
        return {
          kind: "fast-path",
          rule: decision.reason,
          taskId: decision.taskId,
          workerId: row?.assignments?.find((a) => a.state !== "ended")?.workerId,
        };
      }
      case "miss":
        return this.routeViaModel(input);
    }
  }

  private async dispatchTicket(
    input: RouteInput,
    workerId: string,
    reason?: string,
    queued?: boolean,
    suffix = "",
    groupKey?: string,
    override?: { scope?: string; title?: string },
  ): Promise<string> {
    const taskId = safeTaskId(input.messageId, suffix);
    await this.opts.writer.dispatch({
      taskId,
      workerId,
      title: override?.title ?? input.text.slice(0, 60),
      scope: override?.scope ?? input.text.slice(0, 500),
      threadKey: input.threadKey,
      originTriggerId: input.messageId,
      routerReason: reason,
      queued,
      groupKey,
    });
    await this.opts.store.update(
      taskId,
      {},
      {
        effects: [
          {
            kind: "deliver",
            key: `${taskId}:dispatch`,
            payload: { message: this.ownerMessage(input, workerId, taskId), workerId },
          },
        ],
      },
    );
    return taskId;
  }

  private async attachDeliver(input: RouteInput, taskId: string): Promise<void> {
    const row = this.opts.store.get(taskId);
    const workerId =
      row?.assignments?.find((a) => a.state !== "ended")?.workerId ??
      row?.assignments?.[0]?.workerId;
    if (!workerId) return;
    await this.opts.store.update(
      taskId,
      {},
      {
        effects: [
          {
            kind: "deliver",
            key: `${taskId}:followup:${input.messageId}`,
            payload: { message: this.ownerMessage(input, workerId, taskId), workerId },
          },
        ],
      },
    );
  }

  private ownerMessage(input: RouteInput, workerId: string, taskId?: string): YuyiMessage {
    return {
      id: input.messageId,
      mode: "notify",
      text: input.text,
      from: {
        name: input.myName ?? "owner",
        device: "yuyi-desk",
        sessionID: `owner:${input.myName ?? "owner"}`,
      },
      to: { target: workerId },
      time: this.now(),
      // 派单即要求回报：expectReply 驱动 deliverToAgent 的 autoReply（等 turn→Report 归一→回信）。
      // 协议契约：expectReply 必须伴随 taskId（经 Envelope.task 携带），否则丢失
      ...(taskId ? { taskId, expectReply: true } : {}),
    } as YuyiMessage;
  }

  private async routeViaModel(input: RouteInput): Promise<RouteResolution> {
    const rows = this.opts.store.list();
    const toRef = (row: (typeof rows)[number]): RouterTicketRef => ({
      taskId: row.taskId,
      workerId: row.assignments?.[0]?.workerId ?? "",
      title: row.title ?? "",
      scope: row.mandate?.scope ?? "",
      stage: row.stage,
      updatedAt: row.lastTurnAt ?? row.createdAt,
    });
    const call = new RouterCall({
      dir: this.opts.auditDir,
      registry: this.opts.registry,
      callModel: this.opts.callModel,
      now: this.now,
      budgetMs: this.opts.budgetMs,
    });
    const result = await call.run({
      message: input.text,
      threadKey: input.threadKey,
      activeTickets: rows
        .filter((row) => row.stage !== "idle" && row.stage !== "closed")
        .map(toRef),
      idleTickets: rows.filter((row) => row.stage === "idle").map(toRef),
      // v3 G21：§5.4 上下文窗口不再恒空——最近 8 条 Owner 消息 + 近 24h ended 票
      threadWindow: await this.threadWindow(input),
      recentTasks: rows
        .filter(
          (row) =>
            (row.stage === "idle" || row.stage === "closed") &&
            (row.endedAt ?? row.createdAt) >= this.now() - 24 * 3_600_000,
        )
        .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))
        .slice(0, 5)
        .map((row) => ({ taskId: row.taskId, title: row.title ?? "" })),
      ruleNames: this.opts.rules
        .rules()
        .filter((rule) => rule.enabled)
        .map((rule) => rule.name),
    });
    let firstTaskId: string | undefined;
    let firstWorkerId: string | undefined;
    // v3 G28（§4.4）：LLM 一次多个 dispatch 属并行任务，共享 groupKey=originTriggerId 聚成父壳
    const dispatchCount = result.accepted.filter((d) => d.tool === "dispatch").length;
    const groupKey = dispatchCount > 1 ? input.messageId : undefined;
    for (const decision of result.accepted) {
      if (decision.tool === "dispatch") {
        const taskId = await this.dispatchTicket(
          input,
          decision.args.workerId,
          "router-llm",
          false,
          "",
          groupKey,
          {
            scope: decision.args.scope,
            title: decision.args.title,
          },
        );
        firstTaskId ??= taskId;
        firstWorkerId ??= decision.args.workerId;
      } else if (decision.tool === "attach") {
        await this.attachDeliver(input, decision.args.taskId);
        firstTaskId ??= decision.args.taskId;
      } else {
        const taskId = await this.clarifyTicket(
          input,
          decision.args.question,
          decision.args.options,
        );
        return { kind: "ask-owner", taskId };
      }
    }
    if (result.degraded || firstTaskId === undefined) {
      const taskId = await this.clarifyTicket(
        input,
        result.fallback?.question ?? "路由需要确认：派给哪个 Worker？",
        result.fallback?.options,
      );
      return { kind: "ask-owner", taskId };
    }
    return { kind: "router-llm", taskId: firstTaskId, workerId: firstWorkerId };
  }

  /** v3 G21：§5.4 threadWindow——本 Thread 最近 8 条 Owner 消息，各截 200 字 */
  private async threadWindow(input: RouteInput): Promise<string[]> {
    if (!this.opts.conversations) return [];
    const messages = await this.opts.conversations.history(input.threadKey, 50).catch(() => []);
    return messages
      .filter((message) => message.dir === "out" || message.triggerKind === "owner")
      .slice(-8)
      .map((message) => message.text.slice(0, 200));
  }

  private async clarifyTicket(
    input: RouteInput,
    question: string,
    options?: Array<{ label: string; action: string }>,
  ): Promise<string> {
    const taskId = safeTaskId(input.messageId);
    await this.opts.writer.dispatch({
      taskId,
      workerId: "",
      title: input.text.slice(0, 60),
      scope: input.text.slice(0, 500),
      threadKey: input.threadKey,
      originTriggerId: input.messageId,
      basis: "router-clarify",
      clarifyQuestion: question,
      // §4.5/F4：options 由 router-call 产出（在线 Worker ≤4 + 其他:cancel）；无 options 时 UI 才落自由文本
      clarifyOptions: options,
    });
    return taskId;
  }
}
