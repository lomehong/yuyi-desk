/**
 * YuyiService —— 御驿设备端编排（fork M1）。
 *
 * 职责：
 *   - 持有 YuyiLink（设备主体 Hub 连接），把 config.yuyi.agents 映射表绑定到
 *     匹配的 Paseo agent（初始 listAgents + subscribe 事件流增量维护）。
 *   - deliver → prompt 注入：sendPromptToAgent（unarchive=true 唤醒语义，
 *     运行中 steer）；expectReply 时等 turn 完成后自动回信（先等 run start
 *     再等 finish，避开「注入后立刻查询、run 尚未启动读到旧状态」的竞态）。
 *   - per-agent YUYI_* 环境变量注入（经 AgentManager.setYuyiEnvResolver）。
 *
 * M1 边界：不做设备闸门（device/control 回绝）、不做 device/state 上报、
 * 不做凭证代领（映射表为显式配置）。
 */
import type { Logger } from "pino";
import { randomUUID } from "node:crypto";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
/* eslint-disable paseo/no-sync-io -- yuyi-gate/token-cache 小文件读写：损坏即空名单的容忍语义 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sendPromptToAgent, waitForAgentRunStartWithTimeout } from "../agent/agent-prompt.js";
import {
  matchMapping,
  resolveYuyiConfig,
  type YuyiAgentMapping,
  type YuyiConfig,
} from "./config.js";
import {
  ConversationStore,
  type ChatMessage,
  type PeerRef,
  type ConversationStoreEvent,
} from "./conversations.js";
import { YuyiLink, type YuyiBinding } from "./link.js";
import type { YuyiMessage } from "@qianji/protocol";
import { appendTaskRecord, listTaskIds, readTask } from "@qianji/core/task-record";
import { TurnEventProjection, runAgentTurn, type TurnProjection } from "./turn-events.js";
import { DaemonApprovalService, type DaemonApproval } from "./approval-service.js";
import { TasksProjectionStore, type ProjectionRow } from "./tasks-projection.js";
import { TicketWriter } from "./core-writer.js";
import { WorkerRegistry, registryFromConfig } from "./worker-registry.js";
import {
  periodicReconcile,
  startupReconcile,
  type ReconcileAction,
  type ReconcileWorker,
} from "./task-reconcile.js";
import { shouldEmitSummary } from "./parallel-group.js";
import { resolveFastPath } from "./fast-path.js";
import { MessageRouter, type RouteResolution } from "./message-router.js";
import { rebuildProjectionFromCore } from "./projection-rebuild.js";
import { RuleStore } from "./router-rules.js";
import type { CallModel } from "./router-call.js";
import {
  normalizeTurnOutcome,
  normalizeRunStartTimeout,
  injectionBackoff,
  truncateWords,
} from "./report-normalize.js";
import type { StageFacts } from "./task-stage.js";

type AgentEvent = Parameters<Parameters<AgentManager["subscribe"]>[0]>[0];

export type YuyiRuntimeEvent =
  | {
      kind: "peers-changed" | "turn-changed" | "approval-changed";
      peerKey: string;
      busy?: boolean;
      turn?: TurnProjection;
      approval?: DaemonApproval;
    }
  | { kind: "task"; taskId: string; stage: string; seq: number };

/** 事件/清单里的 agent 快照（只取我们关心的字段） */
interface AgentSnapshotLike {
  id: string;
  provider: string;
  internal?: boolean;
  config?: { title?: string | null } | null;
}

export interface YuyiServiceOptions {
  yuyiConfig: YuyiConfig | undefined;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  /** daemon 数据目录（~/.paseo）——凭证缓存落盘位置 */
  agentStoragePath?: string;
  /** v3 Router 模型注入（缺省=未配置→诚实降级 askOwner 澄清） */
  routerModel?: CallModel;
  logger: Logger;
}

/** 代领令牌缓存 TTL：72h（御符令牌轮换节奏内；过期即重申领） */
const TOKEN_CACHE_TTL_MS = 72 * 60 * 60 * 1000;

interface TokenCacheEntry {
  token: string;
  claimedAt: number;
}

function readTokenCache(path: string): Record<string, TokenCacheEntry> {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, TokenCacheEntry>;
  } catch {
    return {};
  }
}

function writeTokenCache(path: string, cache: Record<string, TokenCacheEntry>): void {
  try {
    writeFileSync(path, JSON.stringify(cache, null, 2), { mode: 0o600 });
  } catch {
    // best-effort；缓存失败只影响下次启动多申领一次
  }
}

/** 读取闸门名单（兼容两代形态：旧 string[] blocked / 新 {blocked, terminated}；
 * 文件缺失/损坏 = 空名单，不因持久化问题拒绝服务） */
interface BlockedEntry {
  reason: string;
  at: number;
  until?: number;
}

interface GateFile {
  blocked: Record<string, BlockedEntry>;
  terminated: Record<string, { reason: string; at: number }>;
}

/** 读取闸门名单（兼容三代形态：裸 string[] / {blocked: string[]} / {blocked: Record}） */
function readGateFile(path: string): GateFile {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const terminated: GateFile["terminated"] = {};
    let blockedRaw: unknown = parsed;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as GateFile & { blocked?: unknown; terminated?: unknown };
      blockedRaw = rec.blocked ?? parsed;
      if (rec.terminated && typeof rec.terminated === "object") {
        Object.assign(terminated, rec.terminated);
      }
    }
    const blocked: Record<string, BlockedEntry> = {};
    const entries: Array<{ id: string; v?: BlockedEntry }> = Array.isArray(blockedRaw)
      ? (blockedRaw as string[]).map((id) => ({ id }))
      : Object.entries((blockedRaw ?? {}) as Record<string, BlockedEntry>).map(([id, v]) => ({
          id,
          v,
        }));
    for (const e of entries) {
      if (typeof e.id === "string") {
        blocked[e.id] = e.v ?? { reason: "admin", at: 0 };
      }
    }
    return { blocked, terminated };
  } catch {
    return { blocked: {}, terminated: {} };
  }
}

/** gate 事件留痕（yuyi-agent events.jsonl 同款追加审计） */
function appendGateEvent(path: string, event: Record<string, unknown>): void {
  const line = JSON.stringify({ time: Date.now(), ...event });
  try {
    appendFileSync(path, line + "\n", { mode: 0o600 });
  } catch {
    // best-effort
  }
}

// writeFileSync 在顶部 node:fs 导入

export class YuyiService {
  private readonly logger: Logger;
  private link: YuyiLink | null = null;
  private unsubscribeAgents: (() => void) | null = null;
  private byPaseo = new Map<string, YuyiBinding>();
  private injectEnvEnabled = true;
  private cachedConfig: ReturnType<typeof resolveYuyiConfig> | null = null;
  /** 本进程代领到的令牌（agentId → token；映射缺 token 的绑定从这取） */
  private claimedTokens = new Map<string, string>();
  /** 被管理台屏蔽（block）的御符身份——拒绝自动注入/自动回信；until 到期自动解除 */
  private blockedAgents = new Map<string, { reason: string; at: number; until?: number }>();
  /** 被管理台终止（terminate）的身份快照（跨重启保持；同身份重新绑定即清） */
  private terminatedAgents = new Map<string, { reason: string; at: number }>();
  /** device/state 周期上报 timer */
  /** Agent 微信：本地会话存储（Owner 直发/收信流水） */
  private chats!: ConversationStore;
  private inboxPollTimer: ReturnType<typeof setInterval> | null = null;
  private stateTimer: ReturnType<typeof setInterval> | null = null;
  private taskReconcileTimer: ReturnType<typeof setInterval> | null = null;
  private tasksProjection!: TasksProjectionStore;
  private ticketWriter!: TicketWriter;
  private workerRegistry!: WorkerRegistry;
  private ruleStore!: RuleStore;
  private messageRouter!: MessageRouter;
  private deliverAttempts = new Map<string, number>();
  /** v3 §3.2c：注入退避重试定时器（与 15s drain 去重，见 deliverTicket 开头） */
  private readonly deliverRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private emittedGroups = new Set<string>();
  /** v3 §5.2：drain 处理层 seen-set（append 的 hubId 去重是持久兜底，这里是快路径） */
  private drainedHubIds = new Set<string>();
  private readonly turnsByReplyTo = new TurnEventProjection();
  private readonly approvals: DaemonApprovalService;

  constructor(private readonly opts: YuyiServiceOptions) {
    this.logger = opts.logger.child({ module: "yuyi" });
    this.approvals = new DaemonApprovalService({
      agentManager: opts.agentManager,
      agentStorage: opts.agentStorage,
      logger: this.logger,
      knownSecrets: () => this.knownSecrets(),
      // v3 G29（§5.2:280）：审批记录持久化（本机恢复）
      dir: opts.agentStoragePath ?? join(homedir(), ".yuyi-desk"),
      onChange: (approval) => {
        this.emitChatEvent({ kind: "approval-changed", peerKey: "*", approval });
        // v3 审批三层联动：approvalId 权威在 Hub，票阶段是其投影
        if (approval.taskId && this.ticketWriter) {
          void this.ticketWriter
            .applyApproval(approval.taskId, {
              approvalId: approval.approvalId,
              state: approval.state,
            })
            .then(() => this.drainTaskEffects())
            .catch((error) =>
              this.logger.warn({ err: error, taskId: approval.taskId }, "approval linkage failed"),
            );
        }
      },
    });
    this.turnsByReplyTo.subscribe((turn) => {
      const binding = [...this.byPaseo.values()].find(
        (candidate) => candidate.agentId === turn.agentId,
      );
      this.emitChatEvent({
        kind: "turn-changed",
        peerKey: binding ? `${binding.agentId}:${binding.name}` : "*",
        turn,
      });
    });
  }

  get connected(): boolean {
    return this.link?.connected ?? false;
  }

  /** MCP 注入是否激活（yuyi 配置就绪且 link 已建） */
  get mcpActive(): boolean {
    return this.link !== null;
  }

  // ---- YuyiMcpHost 实现（/mcp/yuyi 工具面；返回值不含机密） ----

  /**
   * 出站剥除用的凭证原文（P0-2）：设备级连接 token、设备凭证、各映射 token。
   * 只供 redactSecrets 值匹配；mcp-server 的 text() 出口统一剥除。
   */
  knownSecrets(): string[] {
    const config = this.cachedConfig;
    if (!config) return [];
    const secrets: string[] = [];
    if (config.token) secrets.push(config.token);
    for (const agent of config.agents) {
      if (agent.token) secrets.push(agent.token);
    }
    // 绑定态 token（代领结果在 YuyiBinding.token，与 config 可能不同批）
    for (const binding of this.byPaseo.values()) {
      if (binding.token) secrets.push(binding.token);
    }
    return secrets;
  }

  bindingFor(
    paseoAgentId: string,
  ): { name: string; agentId: string; paseoAgentId: string } | undefined {
    const binding = this.byPaseo.get(paseoAgentId);
    return binding
      ? { name: binding.name, agentId: binding.agentId, paseoAgentId: binding.paseoAgentId }
      : undefined;
  }

  async sendFromAgent(
    paseoAgentId: string,
    params: { to: string; text: string; mode?: "notify" | "mail"; expectReply?: boolean },
  ): Promise<{ ok: boolean; detail?: string }> {
    const binding = this.byPaseo.get(paseoAgentId);
    const config = this.cachedConfig;
    if (!binding || !config || !this.link) {
      return { ok: false, detail: "本 agent 未绑定御驿身份或链接未激活" };
    }
    // 协议契约：expectReply 经 Envelope.task 携带，必须有 taskId 才不丢（E2E 实证）
    const expectReply = params.expectReply === true;
    const message: YuyiMessage = {
      id: `yuyidesk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      mode: params.mode ?? "notify",
      text: params.text,
      from: {
        device: config.device,
        agentId: binding.agentId,
        sessionID: `${binding.name}:${binding.paseoAgentId}`,
        name: binding.name,
      },
      to: { target: params.to },
      time: Date.now(),
      ...(expectReply
        ? { expectReply: true, taskId: `task_yuyidesk_${Date.now().toString(36)}` }
        : {}),
    };
    void this.observeAgentTraffic(binding, message, "out");
    return this.link.sendFromBinding(binding, message);
  }

  statusSnapshot(): {
    connected: boolean;
    hub: string;
    device: string;
    principal: "device" | "agent" | null;
    bindings: Array<{ name: string; agentId: string; paseoAgentId: string; title?: string | null }>;
  } {
    return {
      connected: this.connected,
      hub: this.cachedConfig?.hub ?? "",
      device: this.cachedConfig?.device ?? "",
      principal: this.link?.principal ?? null,
      bindings: [...this.byPaseo.values()].map((b) => ({
        name: b.name,
        // 御符权威 agentId（身份卡「本机」徽章的匹配键——Agent 微信 UI v2 §1.1）
        agentId: b.agentId,
        paseoAgentId: b.paseoAgentId,
        title: b.sessions[0]?.title ?? null,
      })),
    };
  }

  async taskSnapshot(taskId: string): Promise<unknown> {
    if (!this.link) throw new Error("yuyi hub offline");
    const task = await this.link.taskFetch(taskId);
    return task ? { task } : {};
  }

  approvalList(): unknown {
    return { approvals: this.approvals.list() };
  }

  async resolveApproval(input: {
    approvalId: string;
    decision: "approved" | "denied";
    note?: string;
  }): Promise<{ ok: boolean; detail?: string }> {
    const approval = this.approvals.get(input.approvalId);
    if (!approval || approval.state !== "pending" || approval.expiresAt <= Date.now()) {
      return { ok: false, detail: "approval missing or expired" };
    }
    if (!this.link) return { ok: false, detail: "yuyi hub offline" };
    try {
      const ack = await this.link.resolveApproval({
        agentId: approval.fromAgentId ?? approval.agentId,
        approvalId: input.approvalId,
        decision: input.decision,
        note: input.note,
      });
      if (ack.ok && approval.remote)
        this.approvals.markResolved(input.approvalId, input.decision, input.note);
      return { ok: ack.ok, detail: ack.detail };
    } catch (error) {
      return { ok: false, detail: String(error) };
    }
  }

  async peersSnapshot(): Promise<
    Array<{
      device: string;
      role?: string;
      agentId?: string;
      sessions: Array<{ sessionID: string; name?: string; title?: string }>;
    }>
  > {
    const raw = (await this.link?.peers()) as Array<Record<string, unknown>> | undefined;
    if (!raw) {
      throw new Error("yuyi hub offline");
    }
    return raw.map((d) => ({
      device: String(d.device ?? ""),
      role: d.role === undefined ? undefined : String(d.role),
      agentId: d.agentId === undefined ? undefined : String(d.agentId),
      // P1-7 工作现场（Hub 已透传，此前投影剥掉）：身份卡/处理中的真实信号源
      //（Agent 微信 UI v2 §1；对端设备 opt-in，未开启则字段缺失=诚实降级）
      activity:
        d.activity !== undefined && d.activity !== null && typeof d.activity === "object"
          ? (d.activity as Record<string, unknown>)
          : undefined,
      sessions: Array.isArray(d.sessions)
        ? (d.sessions as Array<Record<string, unknown>>).map((s) => ({
            sessionID: String(s.sessionID ?? ""),
            name: s.name === undefined ? undefined : String(s.name),
            title: s.title === undefined ? undefined : String(s.title),
          }))
        : [],
    }));
  }

  private inboxTargets(): Array<{ agentId: string; name: string; recipientID: string }> {
    const targets: Array<{ agentId: string; name: string; recipientID: string }> = [];
    const seenRecipients = new Set<string>();
    for (const binding of this.byPaseo.values()) {
      const recipientID = `${binding.agentId}:${binding.name.toLowerCase()}`;
      if (seenRecipients.has(recipientID)) continue;
      seenRecipients.add(recipientID);
      targets.push({ agentId: binding.agentId, name: binding.name, recipientID });
    }
    const ownerUid = this.link?.ownerUserId;
    const device = this.cachedConfig?.device;
    if (ownerUid && device && this.link?.principal === "device") {
      const recipientID = `owner:${ownerUid}:owner@${device.toLowerCase()}`;
      if (!seenRecipients.has(recipientID)) {
        targets.push({
          agentId: `owner:${ownerUid}`,
          name: `owner@${device}`,
          recipientID,
        });
      }
    }
    return targets;
  }

  /** 逐绑定拉取 Hub 收件箱（全部条目）；单绑定失败不拖垮整体，记 error 字段 */
  async inboxSnapshot(): Promise<{
    bindings: Array<{
      name: string;
      recipientID: string;
      entries: unknown[];
      error?: string;
    }>;
  }> {
    const targets = this.inboxTargets();
    const results = await Promise.all(
      targets.map(async (b) => {
        const recipientID = `${b.agentId}:${b.name.toLowerCase()}`;
        try {
          const entries = (await this.link?.inboxFetch(recipientID)) as unknown[] | undefined;
          return {
            name: b.name,
            recipientID,
            entries: entries ?? [],
          };
        } catch (error) {
          return {
            name: b.name,
            recipientID,
            entries: [] as unknown[],
            error: String(error),
          };
        }
      }),
    );
    return { bindings: results };
  }

  // ---- 「Agent 微信」M1：Owner 直发 + 会话面 ----

  /** Owner 本人直发（UI 输入框 → Hub Owner 通道 → 本地流水 out 条目） */
  /** v3 入口反转：Owner 对总管/任务会话说话 → 派单管线（直连 peer 仍走 sendAsOwner 逃生门） */
  async routeOwnerMessage(input: {
    text: string;
    to: string;
    myName?: string;
    messageId?: string;
  }): Promise<RouteResolution> {
    const isTask = input.to.startsWith("task:");
    // v3 G27/G20：记录 Owner 追问时间（ownerMessageSinceReport 的真实数据源）
    if (isTask) {
      await this.tasksProjection.update(input.to.slice("task:".length), {
        lastOwnerMessageAt: Date.now(),
      });
    }
    const resolution = await this.messageRouter.route({
      text: input.text,
      threadKey: input.to,
      threadKind: isTask ? "task" : "router",
      taskId: isTask ? input.to.slice("task:".length) : undefined,
      messageId: input.messageId ?? randomUUID(),
      myName: input.myName,
    });
    // v3 §6.2：Owner 指令气泡落盘（Trigger 可视化）——直连 sendAsOwner 有同款落盘，
    // 管线路径此前缺失导致总管会话只见 system 回信、不见 Owner 自己说的话
    if (this.chats) {
      await this.chats.append(
        { key: input.to, title: isTask ? "任务会话" : "总管", kind: "task" },
        {
          id: input.messageId ?? randomUUID(),
          at: Date.now(),
          dir: "out",
          triggerKind: "owner",
          text: input.text,
          from: { name: input.myName ?? "我" },
        },
      );
    }
    await this.drainTaskEffects();
    return resolution;
  }

  async sendAsOwner(input: { to: string; text: string; myName?: string }): Promise<{
    ok: boolean;
    detail?: string;
    /** 结构化投递分类（UI 状态机 S0→S1/S2/S3/S5 的判定键，替代字符串猜测） */
    delivery?: "injected" | "mailed" | "delivered" | "failed";
    /** 本地流水 id（乐观气泡与 history 对账键） */
    messageId?: string;
  }> {
    if (!this.link?.connected) {
      return { ok: false, detail: "yuyi 链接未激活", delivery: "failed" };
    }
    const text = input.text.trim();
    if (!text) {
      return { ok: false, detail: "消息为空", delivery: "failed" };
    }
    const config = this.cachedConfig;
    const message = {
      id: `chat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      mode: "notify" as const,
      text,
      time: Date.now(),
      to: { target: input.to },
      from: { device: config?.device ?? "", name: input.myName ?? "我" },
    };
    const ack = await this.link.sendFromOwner(message);
    // 结构化分类（daemon 侧一次判定，App 免去 detail 正则——UI v2 状态机 G2 修复）
    const delivery = classifyOwnerDelivery(ack.ok, ack.detail ?? "");
    // 本地流水（无论成败都记——失败也是会话历史的一部分，气泡可重试态）
    const peer = this.peerForTarget(input.to);
    const messageId = randomUUID();
    await this.chats.append(peer, {
      id: messageId,
      at: Date.now(),
      dir: "out",
      triggerKind: "owner",
      text,
      from: { name: input.myName ?? "我" },
      hubId: message.id,
      ack: { ok: ack.ok, detail: ack.detail, delivery },
    });
    return { ok: ack.ok, detail: ack.detail, delivery, messageId };
  }

  async taskMessages(rootTaskId: string): Promise<unknown> {
    return this.chats.taskMessages(rootTaskId);
  }

  /** 会话列表（置顶优先；归档仅在显式请求时包含） */
  async chatList(includeArchived = false): Promise<unknown> {
    return this.chats.list({ includeArchived });
  }

  async chatSearch(
    query: string,
    options: { includeArchived: boolean; limit: number; signal: AbortSignal },
  ): Promise<unknown> {
    const results = await this.chats.searchMessages(query, options);
    // v3：搜索扩 task 维度（标题 + 派单理由）
    const q = query.toLowerCase();
    const tickets = (this.tasksProjection?.list() ?? [])
      .filter(
        (row) =>
          (row.title ?? "").toLowerCase().includes(q) ||
          (row.mandate?.routerReason ?? "").toLowerCase().includes(q),
      )
      .slice(0, options.limit)
      .map((row) => ({ taskId: row.taskId, title: row.title, stage: row.stage }));
    return { results, tickets };
  }

  async chatHistoryAround(
    peerKey: string,
    messageId: string,
    context = 40,
  ): Promise<unknown | null> {
    const messages = await this.chats.historyAround(peerKey, messageId, context);
    return messages === null ? null : { peerKey, messages };
  }

  async setChatArchived(peerKey: string, archived: boolean): Promise<boolean> {
    return this.chats.setArchived(peerKey, archived);
  }

  async setChatPinned(peerKey: string, pinned: boolean): Promise<boolean> {
    return this.chats.setPinned(peerKey, pinned);
  }

  async deleteChat(peerKey: string): Promise<boolean> {
    return this.chats.deleteConversation(peerKey);
  }

  /** 某会话消息流 + 清未读（同时滑动抑制该会话桌面通知——正盯着看的会话不再弹） */
  async chatHistory(peerKey: string, tail?: number): Promise<unknown> {
    const history = await this.chats.history(peerKey, tail);
    await this.chats.markRead(peerKey);
    this.notifySuppress(peerKey, 5_000);
    return { peerKey, messages: history };
  }

  /** Agent 微信总未读（主区本地计数；通知桥红点数据源之一） */
  async chatUnread(): Promise<number> {
    return this.chats.totalUnread();
  }

  /**
   * 只读消息预览（UI v2 状态反馈 G6）：与 chatHistory 的唯一差异是**不 markRead**——
   * 通知桥取内容、乐观气泡对账等高频只读场景专用；sinceTs 给定时仅返回该时刻之后
   * 的条目（增量拉取）。
   */
  async chatPreview(peerKey: string, tail = 200, sinceTs?: number): Promise<unknown> {
    const history = await this.chats.history(peerKey, tail);
    const messages = sinceTs ? history.filter((m) => m.at > sinceTs) : history;
    return { peerKey, messages };
  }

  /** 会话通知抑制表（peerKey → 抑制截止时刻；会话页聚焦时桌面通知静默） */
  private notifySuppressUntil = new Map<string, number>();

  /** UI v2 P1：显式清未读（POST /chat/mark-read） */
  async markConversationRead(peerKey: string): Promise<void> {
    await this.chats?.markRead(peerKey);
  }

  private mutedChatPeers: Set<string> | null = null;

  private readMutedChatPeers(): Set<string> {
    if (this.mutedChatPeers) return this.mutedChatPeers;
    const path = join(
      this.opts.agentStoragePath ?? join(homedir(), ".yuyi-desk"),
      "chat-mutes.json",
    );
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      this.mutedChatPeers = new Set(
        Array.isArray(parsed)
          ? parsed.filter((value): value is string => typeof value === "string")
          : [],
      );
    } catch {
      this.mutedChatPeers = new Set();
    }
    return this.mutedChatPeers;
  }

  isChatMuted(peerKey: string): boolean {
    return this.readMutedChatPeers().has(peerKey);
  }

  setChatMuted(peerKey: string, muted: boolean): void {
    const peers = this.readMutedChatPeers();
    if (muted) peers.add(peerKey);
    else peers.delete(peerKey);
    const path = join(
      this.opts.agentStoragePath ?? join(homedir(), ".yuyi-desk"),
      "chat-mutes.json",
    );
    writeFileSync(path, JSON.stringify([...peers]), { mode: 0o600 });
  }

  /** UI v2 P1：agent 定位（深链预选；name→绑定→agentManager 投影） */
  locateAgent(name: string): {
    found: boolean;
    agentId?: string;
    paseoAgentId?: string;
    workspaceId?: string;
    cwd?: string;
    title?: string | null;
  } {
    const binding = [...this.byPaseo.values()].find((b) => b.name === name);
    if (!binding) return { found: false };
    try {
      const agent = this.opts.agentManager.getAgent(binding.paseoAgentId);
      return {
        found: true,
        agentId: binding.agentId,
        paseoAgentId: binding.paseoAgentId,
        workspaceId: agent?.workspaceId ?? undefined,
        cwd: agent?.cwd ?? undefined,
        title: agent?.config?.title ?? null,
      };
    } catch {
      return { found: true, agentId: binding.agentId, paseoAgentId: binding.paseoAgentId };
    }
  }

  private chatEventListeners = new Set<
    (event: ConversationStoreEvent | YuyiRuntimeEvent) => void
  >();
  private chatStoreSubscription: (() => void) | null = null;
  private lastStateFingerprint = "";
  private lastTurnBusy = new Map<string, boolean>();

  subscribeChatEvents(
    listener: (event: ConversationStoreEvent | YuyiRuntimeEvent) => void,
  ): () => void {
    this.chatEventListeners.add(listener);
    return () => this.chatEventListeners.delete(listener);
  }

  private emitChatEvent(event: ConversationStoreEvent | YuyiRuntimeEvent): void {
    for (const listener of this.chatEventListeners) {
      try {
        listener(event);
      } catch {
        // 单个 SSE 订阅失败不影响 daemon 或其他监听者
      }
    }
  }

  private recordStateEvents(agents: Array<Record<string, unknown>>): void {
    const fingerprint = JSON.stringify(agents);
    if (this.lastStateFingerprint && fingerprint !== this.lastStateFingerprint) {
      this.emitChatEvent({ kind: "peers-changed", peerKey: "*" });
    }
    this.lastStateFingerprint = fingerprint;
    for (const agent of agents) {
      if (typeof agent.agentId !== "string" || typeof agent.name !== "string") continue;
      const peerKey = `${agent.agentId}:${agent.name}`;
      const busy = (agent.activity as { busy?: unknown } | undefined)?.busy;
      if (typeof busy !== "boolean") {
        this.lastTurnBusy.delete(peerKey);
        continue;
      }
      const previous = this.lastTurnBusy.get(peerKey);
      if (previous !== undefined && previous !== busy) {
        this.emitChatEvent({ kind: "turn-changed", peerKey, busy });
      }
      this.lastTurnBusy.set(peerKey, busy);
    }
  }

  notifySuppress(peerKey: string, ttlMs: number): void {
    this.notifySuppressUntil.set(peerKey, Date.now() + Math.min(Math.max(ttlMs, 0), 60_000));
  }

  isNotifySuppressed(peerKey: string): boolean {
    const until = this.notifySuppressUntil.get(peerKey);
    if (!until) return false;
    if (Date.now() > until) {
      this.notifySuppressUntil.delete(peerKey);
      return false;
    }
    return true;
  }

  /**
   * 对端「处理中」真实信号（UI v2 状态机 S1 佐证，P0.5）：
   * 本机 agent → hasInFlightRun/lifecycle 真实忙碌；远端 agent → busy=null
   * （本机不可知，诚实降级——UI 按未知处理，不伪状态）。
   */
  turnsSnapshot(peerKey: string): { peerKey: string; busy: boolean | null } {
    const agentId = peerKey.split(":")[0] ?? "";
    const binding = [...this.byPaseo.values()].find((b) => b.agentId === agentId);
    if (!binding) {
      return { peerKey, busy: null };
    }
    const activity = this.activityFieldsFor(binding.paseoAgentId, {
      busy: true,
      doing: false,
      repo: "off",
    });
    const busy = (activity.activity as { busy?: boolean } | undefined)?.busy;
    return { peerKey, busy: busy ?? false };
  }

  /** 各 recipient 上轮 count 基线（3s 探针的变化检测） */
  private inboxCountBaseline = new Map<string, number>();
  /** 探针强制全量对账节流 */
  private lastForcedDrainAt = 0;

  /**
   * 3s 廉价探针：inboxCount(limit=0) 只问未读计数、零副作用；计数较上轮变化
   * 才触发全量 drain（归组+ack）。15s 强制对账一次（count 误判兜底）。
   */
  /** v3 §5.1b Worker presence：本机绑定存在 ⇒ online。绑定是持久事实；agent 懒加载（agents.total=0）不代表不可派单，deliver 管线自行处理。随 3s 探针刷新，驱动 Fast-Path 规则 3 */
  private refreshWorkerPresence(): void {
    if (!this.workerRegistry) return;
    const boundAgentIds = new Set<string>();
    for (const binding of this.byPaseo.values()) boundAgentIds.add(binding.agentId);
    for (const entry of this.workerRegistry.matchable()) {
      if (entry.trust !== "local") continue;
      this.workerRegistry.setOnline(entry.id, boundAgentIds.has(entry.id));
    }
  }

  private async pollInboxProbe(): Promise<void> {
    this.refreshWorkerPresence();
    if (!this.link?.connected || !this.chats) return;
    try {
      let changed = false;
      for (const binding of this.inboxTargets()) {
        const count = await this.link.inboxCount(binding.recipientID).catch(() => undefined);
        if (count === undefined) continue;
        const prev = this.inboxCountBaseline.get(binding.recipientID);
        if (prev !== undefined && count !== prev) changed = true;
        this.inboxCountBaseline.set(binding.recipientID, count);
      }
      const now = Date.now();
      const dueForced = now - this.lastForcedDrainAt >= 15_000;
      if (changed || dueForced) {
        if (dueForced) this.lastForcedDrainAt = now;
        const snapshot = await this.inboxSnapshot();
        for (const binding of snapshot.bindings) {
          await this.drainBindingIntoChats(binding);
        }
      }
    } catch {
      // 探针失败静默（下轮重试）
    }
  }

  /**
   * 收件箱轮询合并进会话流：Owner 直发的回信进各绑定身份的 Hub 收件箱
   * （wakeup_failed→mail），这里拉取→按发送方归组到会话→ack 清读。
   * 已合并过的 hubId 跳过（消息 id 幂等）。
   */
  private async pollInboxIntoChats(): Promise<void> {
    if (!this.link?.connected || !this.chats) return;
    try {
      const snapshot = await this.inboxSnapshot();
      for (const binding of snapshot.bindings) {
        await this.drainBindingIntoChats(binding);
      }
    } catch {
      // 轮询失败静默（下轮重试）；不影响 daemon 主流程
    }
  }

  /** 单收件人 drain：inbox 条目归组会话 + ack（「Agent 微信」M1 会话数据源） */
  private async drainBindingIntoChats(binding: {
    recipientID: string;
    entries: unknown[];
  }): Promise<void> {
    const entries = binding.entries as Array<{
      message?: {
        id?: string;
        text?: string;
        time?: number;
        from?: Record<string, unknown>;
        replyTo?: string;
        taskId?: string;
      };
      receivedAt?: number;
    }>;
    if (!Array.isArray(entries) || entries.length === 0) return;
    const ackIds: string[] = [];
    for (const e of entries) {
      const msg = e?.message;
      const hubId = msg?.id;
      if (!hubId) continue;
      if (this.drainedHubIds.has(hubId)) continue;
      ackIds.push(hubId);
      const from = (msg?.from ?? {}) as {
        name?: string;
        device?: string;
        role?: string;
        agentId?: string;
        ownerUsername?: string;
      };
      const senderKey = this.peerKeyOfFrom(from);
      const peer: PeerRef = {
        key: senderKey,
        title: from.ownerUsername || from.name || from.device || "未知",
        kind: from.role === "owner" ? "owner" : "agent",
        role: from.role,
      };
      const chatMsg: ChatMessage = {
        id: randomUUID(),
        at: e.receivedAt ?? msg.time ?? Date.now(),
        dir: "in",
        text: msg.text ?? "",
        from,
        hubId,
        // 协议引用链/任务段（UI v2 结果卡引用行 + 旁观回合分组的数据基础）
        ...(msg.replyTo ? { replyTo: String(msg.replyTo) } : {}),
        ...(msg.taskId ? { taskId: String(msg.taskId) } : {}),
        triggerKind: "worker",
      };
      // v3 §6.1：按 taskId + 投影 threadKey 分流，Report 不落错会话
      const taskId = msg.taskId ? String(msg.taskId) : undefined;
      const projection = taskId ? this.tasksProjection?.get(taskId) : undefined;
      const message: ChatMessage = {
        ...chatMsg,
        // 带 taskId 的入向即 Worker 回报（Report），四类语义里 report 类此前从未生产写入（G31）
        triggerKind: taskId ? "report" : "worker",
      };
      if (!taskId) {
        // 普通 Worker 消息：直连会话
        await this.chats.append(peer, message);
      } else if (projection?.threadKey === "router") {
        // 规则 2：Router 派单票 Report 不落 Worker 直连会话；落任务会话 + Router 摘要
        await this.chats.appendTaskMessage(message);
        await this.chats.append(
          { key: "router", title: "总管", kind: "task" },
          // G31：前端 YuyiChatMessage 只认 kind=system；G5：对外摘要 ≤100 词硬限
          { ...message, text: truncateWords(message.text, 100), kind: "system" },
        );
      } else {
        // 规则 1：Direct 票只投影直连会话 + 任务会话两处（不进 Router 会话）
        await this.chats.append(peer, message);
        await this.chats.appendTaskMessage(message);
      }
      this.drainedHubIds.add(hubId);
      if (this.drainedHubIds.size > 10_000) {
        const first = this.drainedHubIds.values().next().value;
        if (first !== undefined) this.drainedHubIds.delete(first);
      }
    }
    if (ackIds.length > 0 && this.link) {
      await this.link.inboxAck(ackIds, binding.recipientID).catch(() => {});
    }
  }

  /** 由 to.target 推会话对端（发向未知目标也建会话，展示名用 target 原文） */
  private peerForTarget(target: string): PeerRef {
    // canonical agentId:name / owner:uid:name / 裸名
    const parts = target.split(":");
    if (parts.length >= 2 && parts[0] === "owner") {
      // owner 的 uid 含冒号（owner:yufu:lisi:alias）——取最后一个冒号后的段为
      // 别名（owner@<device>），与 Hub ownerRecipientID 对齐，peerKey 可直接复发
      const alias = target.slice(target.lastIndexOf(":") + 1) || target;
      return { key: target, title: alias, kind: "owner" };
    }
    if (parts.length >= 2) {
      return { key: target, title: parts.slice(1).join(":"), kind: "agent" };
    }
    return { key: target, title: target, kind: "agent" };
  }

  /** 由入向消息 from 推 canonical peerKey */
  private peerKeyOfFrom(from: { name?: string; agentId?: string; ownerUsername?: string }): string {
    if (from.agentId?.startsWith("owner:")) {
      // canonical owner:<uid>:owner@<device>（Hub 投递补的合成会话名）——可直接
      // 作 target 复发（Hub resolve 裸名/精确都能命中注册的 owner 收件人）。
      // 旧形态 owner:<uid>:<自报名> 的历史会话保留展示，不再新造。
      const device = (from as { device?: string }).device;
      if (from.agentId && device) {
        return `${from.agentId}:owner@${device.toLowerCase()}`;
      }
      return `${from.agentId}:${from.name ?? from.ownerUsername ?? "owner"}`;
    }
    if (from.agentId && from.name) return `${from.agentId}:${from.name}`;
    return from.agentId ?? from.name ?? "unknown";
  }

  /**
   * 各收件身份的未读计数（P0-1 桌面通知轮询用）：只计数不取内容、不标记下发，
   * 高频轮询不产生投递副作用。unread 为 null 表示该来源当前不可用（未连接等），
   * 调用方不得当作 0。
   */
  async unreadSnapshot(): Promise<{
    bindings: Array<{ name: string; recipientID: string; unread: number | null }>;
  }> {
    const bindings = [...this.byPaseo.values()];
    const seen = new Set<string>();
    const targets = bindings.filter((b) => {
      const recipientID = `${b.agentId}:${b.name.toLowerCase()}`;
      if (seen.has(recipientID)) return false;
      seen.add(recipientID);
      return true;
    });
    const results = await Promise.all(
      targets.map(async (b) => {
        const recipientID = `${b.agentId}:${b.name.toLowerCase()}`;
        const unread = this.link ? await this.link.inboxCount(recipientID) : undefined;
        return { name: b.name, recipientID, unread: unread === undefined ? null : unread };
      }),
    );
    return { bindings: results };
  }

  /** 标记某绑定的收件箱条目已读（Hub 侧清读即删） */
  async inboxAckFor(name: string, ids: string[]): Promise<{ ok: boolean; detail?: string }> {
    const binding = [...this.byPaseo.values()].find((b) => b.name === name);
    if (!binding || !this.link) {
      return { ok: false, detail: `未找到绑定 ${name}` };
    }
    try {
      const ack = await this.link.inboxAck(ids, `${binding.agentId}:${binding.name.toLowerCase()}`);
      return { ok: ack.ok, detail: ack.detail };
    } catch (error) {
      return { ok: false, detail: String(error) };
    }
  }

  async start(): Promise<void> {
    const raw = this.opts.yuyiConfig;
    if (!raw || raw.enabled === false || !raw.hub || raw.agents.length === 0) {
      this.logger.info("Yuyi link not configured; skipping");
      return;
    }
    const config = resolveYuyiConfig(raw);
    this.cachedConfig = config;
    this.injectEnvEnabled = config.injectEnv;
    // 凭证代领（R1「设备=Agent 凭证供给通道」）：映射缺 token 时用设备凭证向御符
    // 申领——必须在连接前完成（agent 模式连接身份就是 agents[0] 的 token）
    await this.ensureTokens(config);
    // 恢复闸门状态（yuyi-gate.json：blocked 名单 + terminated 快照，0600）
    const gate = readGateFile(this.gatePath);
    for (const [agentId, entry] of Object.entries(gate.blocked)) {
      this.blockedAgents.set(agentId, entry);
    }
    for (const [agentId, t] of Object.entries(gate.terminated)) {
      this.terminatedAgents.set(agentId, t);
    }
    this.link = new YuyiLink({
      config,
      log: (msg) => this.logger.info(msg),
      deliverToAgent: (binding, message) => this.deliverToAgent(binding, message),
      onDeviceControl: (op, agentId, opts) => this.handleDeviceControl(op, agentId, opts),
      onTurnEvent: (frame) => this.turnsByReplyTo.apply(frame),
      onTaskPhase: (frame) => {
        // v3 R6/G24：跨设备 phase:stalled → 本机投影同步停滞标记
        if (frame.phase !== "stalled") return;
        void (async () => {
          const row = this.tasksProjection.get(frame.taskId);
          if (!row || row.stalledAt) return;
          appendTaskRecord(frame.taskId, { kind: "phase", name: "stalled", note: "remote" });
          const updated = await this.tasksProjection.update(frame.taskId, { stalledAt: frame.at });
          this.emitTaskEvent(updated);
        })();
      },
      onApprovalRequest: (frame) => {
        if (!frame.approvalId || !frame.summary || !frame.expiresAt) return;
        this.approvals.registerExternal({
          approvalId: frame.approvalId,
          agentId: frame.agentId,
          summary: frame.summary,
          expiresAt: frame.expiresAt,
        });
      },
      onApprovalResult: (frame) => {
        void this.approvals.applyResult({
          approvalId: frame.approvalId,
          decision: frame.decision,
          state: frame.state,
          note: frame.note,
        });
      },
    });
    // 初始绑定：持久层扫描（注册表懒加载，listAgents 只含已初始化 agent）+ 内存扫描
    this.rescanBindings();
    this.unsubscribeAgents = this.opts.agentManager.subscribe((event: AgentEvent) => {
      if (event.type === "agent_state") {
        this.rebindAgent(event.agent as AgentSnapshotLike);
      } else if (event.type === "agent_removed") {
        this.onAgentRemoved(event.agentId);
      }
    });
    // 注册表恢复可能在 service.start() 之后完成且不逐个发事件——延迟重扫兜底
    for (const delay of [5_000, 20_000]) {
      const t = setTimeout(() => this.rescanBindings(), delay);
      t.unref?.();
    }
    this.link.start();
    // 「Agent 微信」M1：本地会话存储 + 收件箱轮询合并（Owner 直发的回信走
    // inbox——wakeup_failed 降级 mail，恰好「死信=等人看=Owner 的信」语义）
    this.chats = new ConversationStore(
      this.opts.agentStoragePath ?? join(homedir(), ".yuyi-desk"),
      (m) => this.logger.info(m),
    );
    this.chatStoreSubscription?.();
    this.chatStoreSubscription = this.chats.subscribe((event) => this.emitChatEvent(event));
    // v3 M3-R1：工单投影 + 所有者写入 + 注册表 + 启动对账（投影可清空重建，core 是真相）
    this.tasksProjection = new TasksProjectionStore({
      dir: this.opts.agentStoragePath ?? join(homedir(), ".yuyi-desk"),
      onCorruptLine: (line) =>
        this.logger.warn({ line: line.slice(0, 200) }, "tasks-projection corrupt line skipped"),
    });
    await this.tasksProjection.load();
    // 崩溃窗口收敛：core 领先投影（写 core 后、写投影前崩溃）→ 从真相重建缺失票
    const missing = listTaskIds().filter((id) => !this.tasksProjection.get(id));
    if (missing.length > 0) {
      await rebuildProjectionFromCore(this.tasksProjection, missing);
      this.logger.info({ count: missing.length }, "v3 projection rebuilt from core truth");
    }
    this.ticketWriter = new TicketWriter(this.tasksProjection);
    this.workerRegistry = registryFromConfig(config.agents);
    this.refreshWorkerPresence();
    this.ruleStore = new RuleStore({
      dir: this.opts.agentStoragePath ?? join(homedir(), ".yuyi-desk"),
    });
    await this.ruleStore.load();
    this.messageRouter = new MessageRouter({
      store: this.tasksProjection,
      writer: this.ticketWriter,
      registry: this.workerRegistry,
      rules: this.ruleStore,
      callModel:
        this.opts.routerModel ??
        (async () => {
          throw new Error("router model not configured");
        }),
      auditDir: this.opts.agentStoragePath ?? join(homedir(), ".yuyi-desk"),
      // v3 G21：Router 上下文窗口数据源（§5.4）
      conversations: this.chats,
    });
    for (const action of startupReconcile(this.reconcileContext())) {
      await this.executeReconcileAction(action);
    }
    await this.drainTaskEffects();
    this.taskReconcileTimer = setInterval(() => {
      void (async () => {
        for (const action of periodicReconcile(this.reconcileContext())) {
          await this.executeReconcileAction(action);
        }
        await this.drainTaskEffects();
      })().catch((error) => this.logger.warn({ err: error }, "task reconcile failed"));
    }, 15_000);
    this.taskReconcileTimer.unref?.();
    // UI v2 批次1（状态反馈 G3）：3s inboxCount 廉价探针（limit=0 零副作用）——
    // 计数变化才全量 drain（归组+ack）；15s 强制对账一次兜底防漏。回信可见延迟
    // 30s（daemon 15s+App 15s 串联）→ daemon 侧 ≤3s。
    this.inboxPollTimer = setInterval(() => void this.pollInboxProbe(), 3_000);
    this.inboxPollTimer.unref?.();
    void this.pollInboxIntoChats();
    // device/state 周期上报（30s；变更即推由 bind/unbind/control 后调 pushDeviceState）
    this.stateTimer = setInterval(() => this.pushDeviceState(), 30_000);
    this.stateTimer.unref?.();
    this.pushDeviceState();
    this.logger.info(
      {
        hub: config.hub,
        device: config.device,
        agents: config.agents.map((a) => a.name),
      },
      "Yuyi link started",
    );
  }

  // ---------- v3 工单投影：对账 / 效果 drain / tasks API ----------

  private reconcileContext() {
    const workers: ReconcileWorker[] = this.workerRegistry.list().map((entry) => {
      // 本机 Worker 用 agentManager 实测 run 状态（§5.1a：不得用常量误判）；
      // 远端 candidate 无本机 run 概念，startupReconcile 已跳过（remote 标记）。
      const binding = [...this.byPaseo.values()].find((b) => b.agentId === entry.id);
      const hasInFlightRun = binding
        ? this.opts.agentManager.hasInFlightRun(binding.paseoAgentId)
        : false;
      return {
        id: entry.id,
        online: entry.online ?? false,
        // v1 无并发槽位管理（§5.1b inUse 不持久化、重启实测重建），恒 true；
        // 人的直连消息永远有额外槽（§3.1）。
        hasFreeSlot: true,
        hasInFlightRun,
        remote: entry.trust === "candidate",
      };
    });
    // attachedTriggers：以投影的未投递 deliver 效果为近似数据源
    // （§5.1 要求的 originTriggerId 索引属后续增强，见 G18）。
    const attachedTriggers = this.tasksProjection.list().flatMap((row) =>
      (row.pendingEffects ?? [])
        .filter((effect) => effect.kind === "deliver")
        .map((effect) => ({
          triggerId: effect.key,
          taskId: row.taskId,
          delivered: false,
          acknowledged: false,
        })),
    );
    return {
      rows: this.tasksProjection.list(),
      coreEvents: (taskId: string) => readTask(taskId).events,
      attachedTriggers,
      workers,
      now: Date.now(),
      staleAfterMs: 2 * 3_600_000,
    };
  }

  private async executeReconcileAction(action: ReconcileAction): Promise<void> {
    switch (action.kind) {
      case "orphan":
        this.logger.warn(
          { taskId: action.taskId, triggerId: action.triggerId },
          "v3 orphan trigger without ticket",
        );
        return;
      case "end_unknown": {
        const row = this.tasksProjection.get(action.taskId);
        const replyTo =
          row?.assignments?.find((a) => a.workerId === action.workerId)?.replyTo ?? "";
        await this.ticketWriter.applyTurn(
          action.taskId,
          { workerId: action.workerId, replyTo, state: "ended", outcome: "unknown" },
          this.reportFacts(action.taskId, "failed"),
        );
        await this.ticketWriter.applyReport(
          action.taskId,
          { workerId: action.workerId, kind: "failed", text: "", cause: "unknown" },
          this.reportFacts(action.taskId, "failed"),
        );
        await this.drainTaskEffects();
        return;
      }
      case "deliver_queued": {
        const row = this.tasksProjection.get(action.taskId);
        const effect = row?.pendingEffects?.find((e) => e.kind === "deliver");
        if (effect?.payload) await this.deliverTicket(action.taskId, effect.key, effect.payload);
        return;
      }
      case "release":
        this.logger.info(
          { taskId: action.taskId, triggerId: action.triggerId },
          "v3 release: undelivered follow-up re-enters routing",
        );
        await this.tasksProjection.markEffectDone(
          action.taskId,
          "release",
          this.tasksProjection.get(action.taskId)?.seq ?? 0,
        );
        return;
      case "drain_effect": {
        const row = this.tasksProjection.get(action.taskId);
        const effect = row?.pendingEffects?.find(
          (e) => e.kind === action.effectKind && e.key === action.key,
        );
        if (action.effectKind === "deliver" && effect?.payload) {
          await this.deliverTicket(action.taskId, action.key, effect.payload);
        } else if (action.effectKind === "sse" && row) {
          this.emitTaskEvent(row);
          await this.tasksProjection.markEffectDone(action.taskId, "sse", effect?.seq ?? row.seq);
        } else if (effect) {
          await this.tasksProjection.markEffectDone(action.taskId, action.effectKind, effect.seq);
        }
        return;
      }
      case "stall": {
        const row = this.tasksProjection.get(action.taskId);
        if (!row || row.stalledAt) return;
        appendTaskRecord(action.taskId, { kind: "phase", name: "stalled" });
        const updated = await this.tasksProjection.update(action.taskId, { stalledAt: Date.now() });
        this.emitTaskEvent(updated);
        // G24/R6：phase:stalled 跨设备可见（经 Hub 转发 Owner 其他设备）
        const workerId = row.assignments?.[0]?.workerId;
        const binding = workerId
          ? [...this.byPaseo.values()].find((b) => b.agentId === workerId)
          : undefined;
        if (binding) {
          await this.link
            ?.sendTaskPhase(binding, { taskId: action.taskId, phase: "stalled" })
            .catch(() => {});
        }
        return;
      }
      case "auto_dispatch": {
        const row = this.tasksProjection.get(action.taskId);
        if (!row || row.stage !== "person/answer") return;
        // §4.5/F4：澄清票超时自动派单并通知；此刻 Fast-Path 可命中
        const decision = resolveFastPath({
          message: row.mandate?.scope ?? row.title ?? "",
          threadKey: row.threadKey ?? "router",
          threadKind: "router",
          activeTickets: [],
          registry: this.workerRegistry,
          rules: this.ruleStore,
          cwd: process.cwd(),
          now: Date.now(),
        });
        const workerId = decision.workerId ?? decision.workerIds?.[0];
        // 无可用 Worker 则继续等待（不强行错派）；有则同票补 Mandate+Assignment 转 working
        if (!workerId) return;
        await this.ticketWriter.answer(action.taskId, {
          answer: "timeout-auto-dispatch",
          action: `dispatch:${workerId}`,
        });
        await this.drainTaskEffects();
        return;
      }
    }
  }

  private async drainTaskEffects(): Promise<void> {
    for (const effect of this.tasksProjection.pendingEffects()) {
      const row = this.tasksProjection.get(effect.taskId);
      if (!row) continue;
      if (effect.kind === "deliver") {
        if (effect.payload) await this.deliverTicket(effect.taskId, effect.key, effect.payload);
      } else if (effect.kind === "sse") {
        this.emitTaskEvent(row);
        await this.tasksProjection.markEffectDone(effect.taskId, "sse", effect.seq);
      } else if (effect.kind === "release") {
        // F21：idle → 未投递 deliver 效果继续由本循环 drain（唤醒续接，不吞消息）；
        // closed → 丢弃未投递追问（Owner 显式关闭意图）
        if (row.stage === "closed") {
          for (const pending of row.pendingEffects ?? []) {
            if (pending.kind === "deliver") {
              await this.tasksProjection.markEffectDone(effect.taskId, "deliver", pending.seq);
            }
          }
          this.logger.info(
            { taskId: effect.taskId },
            "v3 release: closed ticket undelivered follow-ups discarded",
          );
        }
        await this.tasksProjection.markEffectDone(effect.taskId, "release", effect.seq);
      } else {
        // notify：R5 阶段驱动通知接入；当前仅确认水位
        await this.tasksProjection.markEffectDone(effect.taskId, effect.kind, effect.seq);
      }
    }
  }

  private async deliverTicket(taskId: string, key: string, payload: unknown): Promise<void> {
    // 退避中：等定时器，不被 15s drain 节拍重复触发（保证 2s→60s 指数间隔真实生效）
    if (this.deliverRetryTimers.has(key)) return;
    const { message, workerId } = (payload ?? {}) as { message?: YuyiMessage; workerId?: string };
    const binding = [...this.byPaseo.values()].find((b) => b.agentId === workerId);
    if (!message || !binding) {
      this.logger.warn({ taskId, key }, "v3 deliver effect missing message/binding");
      await this.tasksProjection.markEffectDone(
        taskId,
        "deliver",
        this.tasksProjection.get(taskId)?.seq ?? 0,
      );
      return;
    }
    try {
      await this.deliverToAgent(binding, { ...message, taskId });
      await this.tasksProjection.markEffectDone(
        taskId,
        "deliver",
        this.tasksProjection.get(taskId)?.seq ?? 0,
      );
      this.deliverAttempts.delete(key);
    } catch (error) {
      const attempt = (this.deliverAttempts.get(key) ?? 0) + 1;
      this.deliverAttempts.set(key, attempt);
      this.logger.warn({ err: error, taskId, attempt }, "v3 deliver failed");
      const backoff = injectionBackoff(attempt);
      if (backoff.retry) {
        // §3.2c/§4.5：注入 settle 失败 → 2s→60s 指数退避重试×3，重试期落 phase:delivering 供对账
        appendTaskRecord(taskId, { kind: "phase", name: "delivering", note: `attempt=${attempt}` });
        this.scheduleDeliverRetry(taskId, key, payload, backoff.delayMs);
        return;
      }
      // 重试耗尽 → failed hold(cause:delivery)
      await this.ticketWriter.applyReport(
        taskId,
        { workerId: workerId ?? "", kind: "failed", text: "", cause: "delivery" },
        this.reportFacts(taskId, "failed", "delivery"),
      );
      await this.tasksProjection.markEffectDone(
        taskId,
        "deliver",
        this.tasksProjection.get(taskId)?.seq ?? 0,
      );
      await this.drainTaskEffects();
    }
  }

  /** v3 §3.2c：注入退避重试调度（2s→60s 指数）；与 15s drain 去重 */
  private scheduleDeliverRetry(
    taskId: string,
    key: string,
    payload: unknown,
    delayMs: number,
  ): void {
    const existing = this.deliverRetryTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.deliverRetryTimers.delete(key);
      void this.deliverTicket(taskId, key, payload);
    }, delayMs);
    this.deliverRetryTimers.set(key, timer);
  }

  /**
   * v3 G27：§3.2「阶段 = 存量事实导出」的真实数据源——
   * 从投影行 + 注册表读存量事实，不再写死常量；这是唯一归一层的输入。
   */
  private reportFacts(
    taskId: string,
    kind: "ready" | "waiting" | "failed",
    cause?: string,
  ): StageFacts {
    const row = this.tasksProjection?.get(taskId);
    const latestReportAt = row?.reports?.at(-1)?.at ?? 0;
    return {
      closed: row?.stage === "closed",
      approvalPending: row?.approvalRef?.state === "pending",
      approvalExpired: row?.approvalRef?.state === "expired",
      latestReport: kind,
      deliveryRetriesExhausted: cause === "delivery",
      // Owner 追问解除 failed hold（§3.2c）：Owner 最近追问晚于最新 Report
      ownerMessageSinceReport: (row?.lastOwnerMessageAt ?? 0) > latestReportAt,
      allWorkersOffline: this.workerRegistry.matchable().every((w) => w.online === false),
      dispatched: true,
      hasFreeSlot: true,
      assignmentEnded: kind !== "waiting",
      pendingQuestion: row?.pendingQuestion,
    };
  }

  private emitTaskEvent(row: ProjectionRow): void {
    this.emitChatEvent({ kind: "task", taskId: row.taskId, stage: row.stage, seq: row.seq });
  }

  listTasks(filter: { stage?: string; since?: number } = {}): ProjectionRow[] {
    return this.tasksProjection
      .list({ since: filter.since })
      .filter((row) => !filter.stage || row.stage === filter.stage);
  }

  /** v3 §5.3：注册表快照（@补全/改派选择数据源；远端自报仅候选展示） */
  listWorkers(): unknown[] {
    return this.workerRegistry.list();
  }

  taskDetail(taskId: string): ProjectionRow | undefined {
    return this.tasksProjection.get(taskId);
  }

  async taskBadges(): Promise<{ unread: number; personOrFail: number; stalled: number }> {
    const rows = this.tasksProjection.list();
    return {
      unread: await this.chats.totalUnread(),
      personOrFail: rows.filter((r) => r.stage.startsWith("person/") || r.stage === "failed")
        .length,
      stalled: rows.filter((r) => r.stalledAt && r.stage === "working").length,
    };
  }

  async closeTask(ticketId: string, reason?: string): Promise<unknown> {
    const before = this.tasksProjection.get(ticketId);
    const result = await this.ticketWriter.close(ticketId, reason);
    if (result.ok) {
      // v3 G29（§4.5:190 / §5.3:291）：本机 working 票关闭联动 cancelAgentRun
      if (before?.stage === "working") {
        const workerId = before.assignments?.find((a) => a.state !== "ended")?.workerId;
        const binding = workerId
          ? [...this.byPaseo.values()].find((b) => b.agentId === workerId)
          : undefined;
        if (binding) {
          await this.opts.agentManager.cancelAgentRun(binding.paseoAgentId).catch(() => {});
        }
      }
      this.emitTaskEvent(result.row);
      await this.drainTaskEffects();
    }
    return result;
  }

  async reassignTask(
    ticketId: string,
    workerId: string,
    saveRule?: boolean,
  ): Promise<ProjectionRow> {
    const before = this.tasksProjection.get(ticketId);
    const row = await this.ticketWriter.reassign(ticketId, workerId);
    // v3 G18（§4.3 防污染）：规则命中→改派计数，连续 3 次即被改派则建议停用
    const reason = before?.mandate?.routerReason;
    if (reason?.startsWith("rule:")) {
      const rule = this.ruleStore.rules().find((r) => r.name === reason.slice(5));
      if (rule) this.ruleStore.recordReassign(rule);
    }
    // v3 G18（§4.3 沉淀流程）：改派确认时可沉淀为路由规则（title 确定性分词预填候选键）
    if (saveRule) {
      this.ruleStore.sediment({
        title: row.title ?? ticketId,
        workerId,
        registry: this.workerRegistry,
      });
    }
    this.emitTaskEvent(row);
    await this.drainTaskEffects();
    return row;
  }

  async answerTask(ticketId: string, input: { answer: string; action?: string }): Promise<unknown> {
    const result = await this.ticketWriter.answer(ticketId, input);
    if (result.ok) {
      this.emitTaskEvent(result.row);
      await this.drainTaskEffects();
    }
    return result;
  }

  /** 最小直连建票（R1）：Owner 直发消息 → 票 + deliver 效果（携带原文 payload） */
  async createDirectTicket(
    message: YuyiMessage,
    binding: YuyiBinding,
    peerKey: string,
  ): Promise<ProjectionRow> {
    const taskId = message.taskId ?? `t_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const row = await this.ticketWriter.dispatch({
      taskId,
      workerId: binding.agentId,
      title: message.text.slice(0, 60),
      scope: message.text.slice(0, 500),
      threadKey: peerKey,
      originTriggerId: message.id,
    });
    await this.tasksProjection.update(
      taskId,
      {},
      {
        effects: [
          {
            kind: "deliver",
            key: `${taskId}:direct`,
            payload: { message, workerId: binding.agentId },
          },
        ],
      },
    );
    await this.drainTaskEffects();
    return row;
  }

  /** 父壳汇总（§4.4 单点触发）：全部子票离开 working/queued 且无 person/* 时吐一条系统行 */
  private async maybeEmitGroupSummary(taskId: string): Promise<void> {
    const row = this.tasksProjection.get(taskId);
    const groupKey = row?.groupKey;
    if (!groupKey || this.emittedGroups.has(groupKey)) return;
    const siblings = this.tasksProjection.list().filter((r) => r.groupKey === groupKey);
    if (!shouldEmitSummary(siblings)) return;
    this.emittedGroups.add(groupKey);
    const ready = siblings.filter((r) => r.stage === "idle" || r.stage === "closed").length;
    const failed = siblings.filter((r) => r.stage === "failed").length;
    await this.chats.append(
      { key: "router", title: "总管", kind: "task" },
      {
        id: randomUUID(),
        at: Date.now(),
        dir: "in",
        text: `并行任务汇总：${siblings.length} 个子票全部离开执行（${ready} 就绪 / ${failed} 失败）`,
        triggerKind: "system",
        // G31：前端 YuyiChatMessage 只认 kind=system（triggerKind 全仓零读取、无映射）
        kind: "system",
      },
    );
    // v3 G4（§4.4）：全部子票 ended 时父壳自动撤组（不关子票）
    for (const sibling of siblings) {
      const updated = await this.tasksProjection.update(sibling.taskId, { groupKey: undefined });
      this.emitTaskEvent(updated);
    }
  }

  async stop(): Promise<void> {
    if (this.inboxPollTimer) clearInterval(this.inboxPollTimer);
    if (this.taskReconcileTimer) clearInterval(this.taskReconcileTimer);
    for (const timer of this.deliverRetryTimers.values()) clearTimeout(timer);
    this.deliverRetryTimers.clear();
    await this.tasksProjection?.flushSnapshot().catch(() => {});
    if (this.stateTimer) {
      clearInterval(this.stateTimer);
      this.stateTimer = null;
    }
    this.unsubscribeAgents?.();
    this.unsubscribeAgents = null;
    this.chatStoreSubscription?.();
    this.chatStoreSubscription = null;
    this.link?.stop();
    this.link = null;
    this.byPaseo.clear();
  }

  /**
   * 上报 device/state（管理台设备视图数据源）。帧结构对齐协议 DeviceStateFrame；
   * 未连接时静默跳过（下个周期重报）。
   */
  pushDeviceState(): void {
    if (!this.link?.connected) {
      return;
    }
    try {
      const config = this.cachedConfig;
      const visibility = config?.activity ?? { busy: false, doing: false, repo: "off" as const };
      const gateAgents = [...this.byPaseo.values()].map((b) => {
        const entry: Record<string, unknown> = { agentId: b.agentId, name: b.name };
        if (this.isBlocked(b.agentId)) {
          entry.blocked = this.blockedAgents.get(b.agentId)!;
        }
        if (this.terminatedAgents.has(b.agentId)) {
          entry.terminated = this.terminatedAgents.get(b.agentId);
        }
        // P1-7 会话目录：字段级 opt-in——只在配置显式允许时上报对应字段
        Object.assign(entry, this.activityFieldsFor(b.paseoAgentId, visibility));
        return entry;
      });
      this.link.rawRequest({
        type: "device/state",
        id: `devstate_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        daemonVersion: "yuyi-desk",
        gate: { agents: gateAgents },
        claimedAgents: [...this.claimedTokens.keys()],
      });
      this.recordStateEvents(gateAgents);
    } catch (error) {
      this.logger.debug({ err: String(error) }, "device/state report skipped");
    }
  }

  /**
   * P1-7 会话目录字段（按 yuyi.activity 可见性过滤）：
   * busy = lifecycle running 或 hasInFlightRun；doing = Agent 标题；
   * repo = 工作目录名（name-branch 的分支探测 v1 未实现，只回报目录名）。
   * 全部 off 时不产生字段（帧不膨胀）。
   */
  private activityFieldsFor(
    paseoAgentId: string,
    visibility: { busy: boolean; doing: boolean; repo: "off" | "name" | "name-branch" },
  ): Record<string, unknown> {
    if (!visibility.busy && !visibility.doing && visibility.repo === "off") {
      return {};
    }
    const activity: Record<string, unknown> = {};
    try {
      const agent = this.opts.agentManager.getAgent(paseoAgentId);
      if (!agent) return {};
      if (visibility.busy) {
        activity.busy =
          agent.lifecycle === "running" || this.opts.agentManager.hasInFlightRun(paseoAgentId);
      }
      if (visibility.doing && agent.config?.title) {
        activity.doing = String(agent.config.title).slice(0, 80);
      }
      if (visibility.repo !== "off" && agent.cwd) {
        // 目录名即仓库展示名（与 paseo 工作区命名一致）；不含盘符路径
        const parts = String(agent.cwd)
          .replace(/[\\/]+$/, "")
          .split(/[\\/]/);
        const repoName = parts[parts.length - 1];
        if (repoName) activity.repo = repoName;
      }
    } catch {
      // 活动字段是辅助信息——取不到就不带，绝不影响 state 上报本体
    }
    return Object.keys(activity).length > 0 ? { activity } : {};
  }

  /** AgentManager.buildLaunchContext 注入 YUYI_* env（未启用/未绑定返回 null） */
  envForAgent(paseoAgentId: string): Record<string, string> | null {
    if (!this.link || !this.injectEnvEnabled) {
      return null;
    }
    const binding = this.byPaseo.get(paseoAgentId);
    const config = this.cachedConfig;
    if (!binding || !config) {
      return null;
    }
    return {
      YUYI_HUB: config.hub,
      YUYI_DEVICE: config.device,
      YUYI_NAME: binding.name,
      YUYI_AGENT_ID: binding.agentId,
      YUYI_TOKEN: binding.token,
    };
  }

  // ---- 内部 ----

  /**
   * Hub 下发 device/control（管理台闸门，yuyi-agent 吸收合并落地）：
   *   terminate → 运行中先打断，再归档 Paseo agent（UI 可见、可手动恢复）并解绑
   *   block     → 屏蔽该身份的自动注入/自动回信（消息由 Hub 入收件箱，不丢）
   *   release   → 解除屏蔽
   * agentId 为御符权威 id；block 名单持久化 <home>/yuyi-gate.json（0600）。
   */
  /** 屏蔽判定：until 到期自动解除（并持久化） */
  private isBlocked(agentId: string): boolean {
    const entry = this.blockedAgents.get(agentId);
    if (!entry) return false;
    if (entry.until && Date.now() >= entry.until) {
      this.blockedAgents.delete(agentId);
      this.appendGateEvent("release(auto-expired)", agentId);
      this.persistGate();
      return false;
    }
    return true;
  }

  private appendGateEvent(op: string, agentId: string, reason?: string): void {
    appendGateEvent(this.eventsPath, { op, agentId, reason });
  }

  private async handleDeviceControl(
    op: "terminate" | "block" | "release",
    agentId: string,
    _opts?: { reason?: string; until?: number },
  ): Promise<{ ok: boolean; detail?: string }> {
    const binding = [...this.byPaseo.values()].find((b) => b.agentId === agentId);
    if (!binding) {
      return { ok: false, detail: `该身份当前无绑定 agent（${agentId.slice(0, 8)}）` };
    }
    const manager = this.opts.agentManager;
    if (op === "terminate") {
      try {
        await manager.cancelAgentRun(binding.paseoAgentId);
      } catch {
        // 不在运行中——忽略，归档继续
      }
      await manager.archiveAgent(binding.paseoAgentId);
      this.blockedAgents.set(agentId, {
        reason: _opts?.reason ?? "terminated",
        at: Date.now(),
      });
      this.terminatedAgents.set(agentId, {
        reason: _opts?.reason ?? "admin terminate",
        at: Date.now(),
      });
      this.appendGateEvent("terminate", agentId);
      this.persistGate();
      this.pushDeviceState();
      this.link?.unbindPaseo(binding.paseoAgentId);
      this.byPaseo.delete(binding.paseoAgentId);
      return {
        ok: true,
        detail: `已停止并归档 agent ${binding.paseoAgentId.slice(0, 8)}（身份已屏蔽自动注入）`,
      };
    }
    if (op === "block") {
      this.blockedAgents.set(agentId, {
        reason: _opts?.reason ?? "admin block",
        at: Date.now(),
        ...(_opts?.until ? { until: _opts.until } : {}),
      });
      this.appendGateEvent("block", agentId, _opts?.reason);
      this.persistGate();
      this.pushDeviceState();
      return { ok: true, detail: `已屏蔽 ${binding.name} 的自动注入（release 解除）` };
    }
    this.blockedAgents.delete(agentId);
    this.appendGateEvent("release", agentId);
    this.persistGate();
    this.pushDeviceState();
    return { ok: true, detail: `已解除 ${binding.name} 屏蔽` };
  }

  private persistGate(): void {
    try {
      writeFileSync(
        this.gatePath,
        JSON.stringify(
          {
            blocked: Object.fromEntries(this.blockedAgents),
            terminated: Object.fromEntries(this.terminatedAgents),
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    } catch (error) {
      this.logger.warn({ err: String(error) }, "yuyi gate persist failed");
    }
  }

  private get gatePath(): string {
    return join(this.opts.agentStoragePath ?? join(homedir(), ".yuyi-desk"), "yuyi-gate.json");
  }

  private get eventsPath(): string {
    return join(
      this.opts.agentStoragePath ?? join(homedir(), ".yuyi-desk"),
      "yuyi-gate-events.jsonl",
    );
  }

  /**
   * 凭证代领（移植自御驿 packages/agent credentials.ts 的语义，端点
   * POST /api/v1/device/agents/{agentId}/token，设备凭证 Bearer）。
   * 御符申领**非幂等**（每次调用即轮换），沿用其三条护栏：
   *   缓存复用 → 每进程每 agent 至多一次成功申领 → 失败不占配额。
   * 结果落盘 <paseoHome>/yuyi-agent-credentials.json（0600），不回写 config。
   */
  private async ensureTokens(config: ReturnType<typeof resolveYuyiConfig>): Promise<void> {
    const missing = config.agents.filter((m) => !m.token);
    if (missing.length === 0) {
      return;
    }
    const deviceToken =
      config.deviceCredential ??
      (() => {
        try {
          const text = readFileSync(
            join(homedir(), ".yuyi", "yuyi-agent", "device-credential"),
            "utf8",
          ).trim();
          return text.startsWith("dev-") ? text : undefined;
        } catch {
          return undefined;
        }
      })();
    if (!deviceToken) {
      this.logger.warn(
        { agents: missing.map((m) => m.name) },
        "映射缺 token 且无设备凭证（yuyi.deviceCredential 或 ~/.yuyi/yuyi-agent/device-credential），无法代领",
      );
      return;
    }

    const cachePath = join(
      this.opts.agentStoragePath ?? join(homedir(), ".yuyi-desk"),
      "yuyi-agent-credentials.json",
    );
    const cache = readTokenCache(cachePath);
    for (const mapping of missing) {
      const cached = cache[mapping.agentId];
      if (cached?.token && Date.now() - cached.claimedAt < TOKEN_CACHE_TTL_MS) {
        this.claimedTokens.set(mapping.agentId, cached.token);
        continue;
      }
      try {
        const res = await fetch(
          `${config.yufu.replace(/\/$/, "")}/api/v1/device/agents/${encodeURIComponent(mapping.agentId)}/token`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${deviceToken}`,
            },
            signal: AbortSignal.timeout(8000),
          },
        );
        const body = (await res.json().catch(() => ({}))) as {
          agent_token?: string;
          key_id?: string;
          code?: string;
          message?: string;
        };
        if (res.status === 200 && typeof body.agent_token === "string" && body.agent_token) {
          this.claimedTokens.set(mapping.agentId, body.agent_token);
          cache[mapping.agentId] = { token: body.agent_token, claimedAt: Date.now() };
          writeTokenCache(cachePath, cache);
          this.logger.info({ name: mapping.name }, "Yuyi token claimed via device credential");
        } else {
          this.logger.warn(
            { name: mapping.name, http: res.status, detail: body.code ?? body.message },
            "Yuyi token claim rejected",
          );
        }
      } catch (error) {
        this.logger.warn({ name: mapping.name, err: String(error) }, "Yuyi token claim failed");
      }
    }
  }

  /** 映射 token 合并：显式 token 优先，否则用代领结果；两者皆无返回 undefined */
  private mappingWithToken(
    mapping: YuyiAgentMapping,
  ): (YuyiAgentMapping & { token: string }) | undefined {
    if (mapping.token) {
      return mapping as YuyiAgentMapping & { token: string };
    }
    const claimed = this.claimedTokens.get(mapping.agentId);
    return claimed ? { ...mapping, token: claimed } : undefined;
  }

  /** 持久层 + 内存全量重扫绑定 */
  private async rescanBindings(): Promise<void> {
    try {
      const records = await this.opts.agentStorage.list();
      for (const record of records) {
        if (record.internal || record.archivedAt) {
          continue;
        }
        this.rebindAgent({
          id: record.id,
          provider: record.provider,
          config: { title: record.title ?? null },
        });
      }
    } catch (error) {
      this.logger.warn({ err: error }, "Yuyi storage rescan failed");
    }
    for (const agent of this.opts.agentManager.listAgents()) {
      this.rebindAgent(agent as AgentSnapshotLike);
    }
  }

  /** agent 出现/变化 → 重新匹配映射表（不命中则解绑） */
  private rebindAgent(agent: AgentSnapshotLike): void {
    if (!this.link || agent.internal) {
      return;
    }
    const config = this.cachedConfig;
    if (!config) {
      return;
    }
    const mapping = matchMapping(config.agents, {
      provider: agent.provider,
      title: agent.config?.title,
    });
    if (!mapping) {
      // 之前绑定过、现在不再匹配 → 解绑
      if (this.byPaseo.has(agent.id)) {
        this.link.unbindPaseo(agent.id);
        this.byPaseo.delete(agent.id);
      }
      return;
    }
    const prev = this.byPaseo.get(agent.id);
    // token 合并：显式配置优先，否则用代领结果；两者皆无则不绑定（fail-closed）
    // 被管理台 terminate 的身份：解绑+屏蔽（跨重启保持）；用户在同一身份下
    // 重新创建 agent 属主动行为——自动清除 terminated 快照允许重新绑定
    if (this.terminatedAgents.has(mapping.agentId)) {
      this.terminatedAgents.delete(mapping.agentId);
      this.persistGate();
    }
    const effectiveMapping = this.mappingWithToken(mapping);
    if (!effectiveMapping) {
      if (this.byPaseo.has(agent.id)) {
        this.link.unbindPaseo(agent.id);
        this.byPaseo.delete(agent.id);
      }
      this.logger.warn(
        { paseoAgentId: agent.id, yuyiName: mapping.name },
        "映射无 token 且代领不可用，跳过绑定",
      );
      return;
    }
    if (this.isBlocked(effectiveMapping.agentId)) {
      this.logger.info(
        { paseoAgentId: agent.id, yuyiName: mapping.name },
        "身份被管理台屏蔽，跳过绑定（release 后恢复）",
      );
      return;
    }
    const binding = this.link.bind(effectiveMapping, agent.id, agent.config?.title);
    this.byPaseo.set(agent.id, binding);
    if (!prev || prev.name !== mapping.name) {
      this.logger.info(
        { paseoAgentId: agent.id, provider: agent.provider, yuyiName: mapping.name },
        "Yuyi agent bound",
      );
    }
  }

  private onAgentRemoved(agentId: string): void {
    if (!this.link) {
      return;
    }
    if (this.byPaseo.has(agentId)) {
      this.link.unbindPaseo(agentId);
      this.byPaseo.delete(agentId);
    }
  }

  /** deliver 到达：注入 prompt；expectReply 时异步等待完成并自动回信 */
  /**
   * Agent 会话旁观（M1.5，设计 §4/§5）：本机 Agent 经手的 agent↔agent 流量按
   * 对端归组进会话列表，只读呈现——Owner 可见 Agent 间的协作，不干预。
   * 挂点：deliverToAgent（入向）与 sendFromBinding 调用侧（出向）。
   */
  /** 旁观对端快照：入向=发送方 / 出向=收件目标（canonical agentId:name / 裸名） */
  private async observeOwnerDirectIntoChat(message: YuyiMessage): Promise<void> {
    if (!this.chats) return;
    // Owner 直发 dogfood（设计 §5「我 ↔ 本机 Agent」）：from.role=owner 的入向
    // 不是旁观流量——归入 Owner↔agent 主会话（notify 直投不进 inbox，只能在此
    // 补记；mail 路径另有 inbox 轮询归组，同 hubId 双写时由 UI 端文本幂等兜底）。
    {
      const senderKey = this.peerKeyOfFrom(message.from);
      await this.chats.append(
        {
          key: senderKey,
          title:
            message.from?.ownerUsername || message.from?.name || message.from?.device || "Owner",
          kind: "owner",
          role: "owner",
        },
        {
          id: randomUUID(),
          at: message.time ?? Date.now(),
          dir: "in",
          text: message.text ?? "",
          from: message.from as unknown as Record<string, unknown>,
          hubId: message.id,
          ...(message.replyTo ? { replyTo: message.replyTo } : {}),
          ...(message.taskId ? { taskId: message.taskId } : {}),
          ...(message.parentTaskId ? { parentTaskId: message.parentTaskId } : {}),
        },
      );
      if (message.taskId) {
        await this.chats.appendTaskMessage({
          id: randomUUID(),
          at: message.time ?? Date.now(),
          dir: "in",
          text: message.text ?? "",
          from: message.from as unknown as Record<string, unknown>,
          hubId: message.id,
          taskId: message.taskId,
          ...(message.replyTo ? { replyTo: message.replyTo } : {}),
          ...(message.parentTaskId ? { parentTaskId: message.parentTaskId } : {}),
        });
      }
      return;
    }
  }

  private async observeAgentTraffic(
    _binding: YuyiBinding,
    message: YuyiMessage,
    dir: "in" | "out",
  ): Promise<void> {
    if (!this.chats) return;
    try {
      // v3：旁观流量挂关联工单 context（note 事件，授予新权限为零）；
      // closed 票不挂（core 会拒收，且 §3.1 不唤醒 ended 票）
      const projection = message.taskId ? this.tasksProjection?.get(message.taskId) : undefined;
      if (message.taskId && projection && projection.stage !== "closed") {
        appendTaskRecord(message.taskId, {
          kind: "note",
          text: `[旁观${dir}] ${(message.text ?? "").slice(0, 200)}`,
        });
      }
      await this.observeOwnerDirectIntoChat(message);
      // G26：删除 return 后的不可达死代码（observe peer 追加从未执行）
    } catch {
      // 旁观是尽力而为：不影响投递/发送主流程
    }
  }

  private async recordInjectionEvent(
    binding: YuyiBinding,
    message: YuyiMessage,
    result: { ok: boolean; detail?: string },
  ): Promise<void> {
    if (!this.chats) return;
    const at = Date.now();
    await this.chats.append(
      {
        key: `${binding.agentId}:${binding.name}`,
        title: binding.name,
        kind: "agent",
        role: "worker",
      },
      {
        id: randomUUID(),
        at,
        dir: "in",
        kind: "system",
        text: result.ok
          ? `⟳ ${new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 已注入 ${binding.name}（运行中消息将转向处理）`
          : `✗ ${new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 注入 ${binding.name} 失败：${result.detail ?? "未知错误"}`,
        from: { name: "御驿", role: "system", agentId: binding.agentId },
        ...(message.taskId ? { taskId: message.taskId } : {}),
      },
    );
  }

  private async deliverToAgent(
    binding: YuyiBinding,
    message: YuyiMessage,
  ): Promise<{ ok: boolean; detail?: string }> {
    void this.observeAgentTraffic(binding, message, "in");
    // 管理台屏蔽（block）的身份：拒绝自动注入——回 wakeup_failed 让 Hub 入
    // 收件箱（消息不丢），release 后可从收件箱补看
    if (this.isBlocked(binding.agentId)) {
      return { ok: false, detail: `身份 ${binding.name} 已被管理台屏蔽自动注入` };
    }
    const prompt = formatYuyiPrompt(message);
    // 快速受理（15s ack 超时实证）：注入超过 5s（agent 冷加载/服务冷启动）即回
    // accepted_async，Hub 不再降级 mail；注入本身继续，失败仅记日志（Hub 侧
    // 已有收件箱重复保险）。5s 内完成则按真实结果回执。
    const injection = sendPromptToAgent({
      agentManager: this.opts.agentManager,
      agentStorage: this.opts.agentStorage,
      agentId: binding.paseoAgentId,
      prompt,
      logger: this.logger,
      unarchive: true, // notify 唤醒语义：归档的 agent 也拉起
      activeTurnBehavior: "steer", // 运行中的 agent → 转向处理新消息
    })
      .then(() => ({ ok: true as const, detail: undefined as string | undefined }))
      .catch((error) => {
        this.logger.warn(
          { err: error, paseoAgentId: binding.paseoAgentId },
          "Yuyi deliver injection failed",
        );
        return { ok: false as const, detail: `injection failed: ${String(error)}` };
      });
    const settled = await Promise.race([
      injection,
      new Promise<{ ok: true; detail: undefined }>((resolve) =>
        setTimeout(() => resolve({ ok: true, detail: undefined }), 5000),
      ),
    ]);
    void injection
      .then((result) => this.recordInjectionEvent(binding, message, result))
      .catch(() => undefined);
    if (settled.ok) {
      this.logger.info(
        { from: message.from.name ?? message.from.agentId, to: binding.name },
        "Yuyi deliver injected",
      );
      // ack-update 修正（UI v2 P1）：5s 快速受理已回 ok，注入 settle 失败时向
      // 发送方会话追加修正行（App 下轮轮询即见 S1→S5′，假阳性最多活一个轮询周期）
      if (settled.detail === undefined) {
        void injection.then(async (r) => {
          if (r.ok) return undefined;
          const senderKey = this.peerKeyOfFrom(message.from ?? {});
          await this.chats
            ?.appendAckUpdate(senderKey, message.id, {
              ok: false,
              delivery: "failed",
              detail: `injection failed: ${r.detail ?? ""}`,
            })
            .catch(() => undefined);
          return undefined;
        });
      }
      if (message.expectReply) {
        // 快速受理后注入仍在进行（agent 懒加载/冷启动）——autoReply 必须等
        // 注入 settle（agent 实体就位）再启动，否则 waitForAgentRunStart 找不到实体。
        // 但 injection 可能因 provider 秒败（如 401）永不 settle——15s 兜底按已注入对待，
        // 启动 autoReply（幂等：后续 injection settle 不再触发第二份；收敛交给
        // waitForRunStart 超时与死亡收敛看门狗，Report 三态如实落）
        void Promise.race([
          injection,
          new Promise<{ ok: true; detail: undefined }>((resolve) =>
            setTimeout(() => resolve({ ok: true, detail: undefined }), 15_000),
          ),
        ]).then((r) => {
          if (r.ok) return this.autoReply(binding, message);
          this.logger.warn(
            { detail: r.detail, paseoAgentId: binding.paseoAgentId },
            "注入失败，跳过自动回信",
          );
          return undefined;
        });
      }
    }
    return settled;
  }

  /** 等 run start → 等 finish → 以绑定身份回信（notify 模式，replyTo 关联原消息） */
  private async autoReply(binding: YuyiBinding, message: YuyiMessage): Promise<void> {
    const manager = this.opts.agentManager;
    const link = this.link;
    const config = this.cachedConfig;
    let lastReplyText = "";
    let permissionQuestion: string | undefined;
    const taskId = message.taskId;
    await runAgentTurn({
      waitForRunStart: async () => {
        this.logger.info({ replyTo: message.id }, "Yuyi auto-reply wait start");
        try {
          await waitForAgentRunStartWithTimeout(manager, binding.paseoAgentId);
        } catch (error) {
          if (taskId) {
            const report = normalizeRunStartTimeout();
            await this.ticketWriter.applyReport(
              taskId,
              {
                workerId: binding.agentId,
                kind: report.kind,
                text: report.text,
                cause: report.cause,
              },
              this.reportFacts(taskId, "failed", report.cause),
            );
            await this.drainTaskEffects();
          }
          throw error;
        }
      },
      waitForFinish: async () => {
        // 死亡收敛看门狗：turn 秒败（如 401）时 pendingForegroundRun 泄漏会让 waitForAgentEvent
        // 的 waitForActive 分支永挂（replay 无 busy/foregroundTurn → hasStarted 恒 false）。
        // 只在快照确认「非 busy 且无 foreground turn」时提前返回——活着的 run（running）不触发，不伪状态。
        const deadWatch = (async () => {
          for (;;) {
            await new Promise((r) => setTimeout(r, 30_000));
            const agent = this.opts.agentManager.getAgent(binding.paseoAgentId);
            this.logger.info(
              {
                taskId,
                lifecycle: agent?.lifecycle,
                foregroundTurn: agent?.activeForegroundTurnId ?? null,
              },
              "Yuyi dead-watch tick",
            );
            if (!agent) return { status: "error" as const, permission: null, lastMessage: null };
            if (
              agent.lifecycle !== "running" &&
              agent.lifecycle !== "initializing" &&
              !agent.activeForegroundTurnId
            ) {
              this.logger.info({ taskId, lifecycle: agent.lifecycle }, "Yuyi dead-watch fired");
              return { status: agent.lifecycle, permission: null, lastMessage: null };
            }
          }
        })();
        const wait = await Promise.race([
          manager.waitForAgentEvent(binding.paseoAgentId, { waitForActive: true }),
          deadWatch,
        ]);
        this.logger.info(
          { status: wait.status, permission: Boolean(wait.permission) },
          "Yuyi auto-reply wait done",
        );
        if (wait.permission) {
          permissionQuestion = String(
            (wait.permission as { prompt?: string }).prompt ?? "权限请求",
          );
          try {
            await this.approvals.request({
              agentId: binding.paseoAgentId,
              fromAgentId: binding.agentId,
              permission: wait.permission,
              taskId,
              send: async (input) => {
                if (!link) return { ok: false, detail: "yuyi hub offline" };
                return link.requestApproval(binding, input);
              },
            });
          } catch (error) {
            this.logger.warn({ err: error, replyTo: message.id }, "Yuyi approval request failed");
          }
        }
        return wait;
      },
      sendStarted: async () => {
        // F6/Outbox：Hub turn 帧是跨设备通道（生产 Hub 未部署时不存在）——尽力而为，本机 Assignment truth 不依赖它
        if (link) {
          await link
            .sendTurnStarted(binding, { replyTo: message.id, taskId: message.taskId })
            .catch((error) =>
              this.logger.debug(
                { err: String(error), replyTo: message.id },
                "turn-started frame skipped (hub unsupported/offline)",
              ),
            );
        }
        if (taskId) {
          await this.ticketWriter.applyTurn(
            taskId,
            { workerId: binding.agentId, replyTo: message.id, state: "running" },
            this.reportFacts(taskId, "ready"),
          );
          await this.tasksProjection.update(taskId, {
            lastTurnAt: Date.now(),
            stalledAt: undefined,
          });
        }
      },
      sendFinished: async (outcome) => {
        // 同上：先尽力发 Hub 帧，本机 Report/Assignment 闭环无条件落
        if (link) {
          await link
            .sendTurnFinished(binding, {
              replyTo: message.id,
              taskId: message.taskId,
              outcome,
            })
            .catch((error) =>
              this.logger.debug(
                { err: String(error), replyTo: message.id },
                "turn-finished frame skipped (hub unsupported/offline)",
              ),
            );
        }
        if (taskId) {
          await this.ticketWriter.applyTurn(
            taskId,
            { workerId: binding.agentId, replyTo: message.id, state: "ended", outcome },
            this.reportFacts(taskId, "ready"),
          );
          const report = normalizeTurnOutcome({
            outcome,
            replyText: lastReplyText,
            permissionQuestion,
          });
          await this.ticketWriter.applyReport(
            taskId,
            {
              workerId: binding.agentId,
              kind: report.kind,
              text: report.text,
              cause: report.cause,
              question: report.question,
            },
            this.reportFacts(taskId, report.kind, report.cause),
          );
          await this.tasksProjection.update(taskId, { lastTurnAt: Date.now() });
          await this.drainTaskEffects();
          await this.maybeEmitGroupSummary(taskId);
        }
      },
      sendReply: async (text) => {
        lastReplyText = text;
        // v3 派单（taskId 存在 = daemon 本地直投 Worker）：回信直接落本地会话
        // （Router 摘要/任务会话/直连，按投影 threadKey 分流），不经 Hub——
        // 派单 Trigger 本身没走 Hub，回信 replyTo 必被「防伪造关联」拒绝。
        // Report 闭环（applyReport）独立于此已落；此处只做会话可见性。
        if (taskId && this.chats) {
          const projection = this.tasksProjection.get(taskId);
          const localReply: YuyiMessage = {
            id: `yuyidesk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
            mode: "notify",
            text,
            from: {
              device: config?.device ?? "local",
              agentId: binding.agentId,
              sessionID: `${binding.name}:${binding.paseoAgentId}`,
              name: binding.name,
            },
            to: { target: replyTarget(message) },
            time: Date.now(),
            replyTo: message.id,
            taskId,
          };
          void this.observeAgentTraffic(binding, localReply, "out");
          // ChatMessage 构造照 828 行 Hub 入向同款（不硬 cast）
          const chatMsg: ChatMessage = {
            id: localReply.id,
            at: localReply.time,
            dir: "in",
            text: localReply.text,
            from: localReply.from as unknown as Record<string, unknown>,
            hubId: localReply.id,
            ...(localReply.replyTo ? { replyTo: String(localReply.replyTo) } : {}),
            taskId,
            triggerKind: "report",
          };
          if (projection?.threadKey === "router") {
            // 规则 2：Router 派单票 → 任务会话 + Router 摘要（与 Hub 入向 drain 同构）
            await this.chats.appendTaskMessage(chatMsg);
            await this.chats.append(
              { key: "router", title: "总管", kind: "task" },
              { ...chatMsg, kind: "system" },
            );
          } else {
            // 规则 1：Direct 票 → 直连会话 + 任务会话
            await this.chats.append(
              { key: `${binding.agentId}:${binding.name}`, title: binding.name, kind: "agent" },
              chatMsg,
            );
            await this.chats.appendTaskMessage(chatMsg);
          }
          this.logger.info(
            { taskId, replyTo: message.id },
            "Yuyi auto-reply landed locally (v3 dispatch)",
          );
          return { ok: true, detail: "delivered locally" };
        }
        if (!link || !config) return { ok: false, detail: "yuyi hub offline" };
        const reply: YuyiMessage = {
          id: `yuyidesk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          mode: "notify",
          text,
          from: {
            device: config.device,
            agentId: binding.agentId,
            sessionID: `${binding.name}:${binding.paseoAgentId}`,
            name: binding.name,
          },
          to: { target: replyTarget(message) },
          time: Date.now(),
          replyTo: message.id,
          ...(message.taskId ? { taskId: message.taskId } : {}),
          ...(message.traceId ? { traceId: message.traceId } : {}),
          ...(typeof message.hopCount === "number" ? { hopCount: message.hopCount } : {}),
        };
        void this.observeAgentTraffic(binding, reply, "out");
        const ack = await link.sendFromBinding(binding, reply);
        this.logger.info(
          { ok: ack.ok, detail: ack.detail },
          ack.ok ? "Yuyi auto-reply sent" : "Yuyi auto-reply send failed",
        );
        return ack;
      },
      onReportError: (error) => {
        this.logger.warn({ err: error, replyTo: message.id }, "Yuyi turn event report failed");
      },
    });
  }
}

/** Owner 直发 ack → 结构化投递分类（UI v2 状态机 G2：daemon 一次判定） */
function classifyOwnerDelivery(
  ok: boolean,
  detail: string,
): "injected" | "mailed" | "delivered" | "failed" {
  if (!ok) return "failed";
  if (/已注入/.test(detail)) return "injected";
  if (/mail|收件箱/i.test(detail)) return "mailed";
  return "delivered";
}

/** 组装注入 prompt（来源可辨识；expectReply 时告知将有自动回信） */
function formatYuyiPrompt(message: YuyiMessage): string {
  const sender =
    message.from.name ?? message.from.ownerUsername ?? message.from.agentId ?? "unknown";
  const lines = [`【御驿消息】来自 ${sender}（device: ${message.from.device}）`, "", message.text];
  if (message.expectReply) {
    lines.push("", "（本消息期待回信：本轮完成后你的最终回复将自动回传给发送方）");
  }
  return lines.join("\n");
}

/** 回信目标：优先发送方名，其次其会话 ID */
function replyTarget(message: YuyiMessage): string {
  return message.from.name ?? message.from.sessionID ?? "*";
}
