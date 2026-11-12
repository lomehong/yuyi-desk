// v3 Fast-Path 规则表（§4.3）：@单指名 → @多指名 → Thread 亲和 → 唯一在线 → 规则库 → miss；纯函数无副作用。
import type { RuleStore } from "./router-rules.js";
import type { TicketStage } from "./task-stage.js";
import type { WorkerEntry, WorkerRegistry } from "./worker-registry.js";

export interface ActiveTicketSnapshot {
  taskId: string;
  workerId: string;
  updatedAt: number;
  stage: TicketStage;
}

export interface FastPathInput {
  message: string;
  threadKey: string;
  threadKind: "router" | "direct" | "task";
  activeTickets: ActiveTicketSnapshot[];
  registry: WorkerRegistry;
  rules: RuleStore;
  cwd: string;
  now: number;
  taskId?: string;
}

export interface FastPathDecision {
  kind: "direct" | "attach" | "dispatch" | "multi-dispatch" | "miss";
  workerId?: string;
  workerIds?: string[];
  taskId?: string;
  reason?: string;
  queued?: boolean;
}

const ATTACH_WINDOW_MS = 10 * 60_000;
const MENTION_PATTERN = /(?:^|\s)@([^\s@,;!?，。；！？、]+)/g;

// @token 取空白/常见标点前的连续段（保留 display 内部冒号），去尾部冒号/点；要求 @ 前为词边界。
function extractMentionTokens(message: string): string[] {
  const tokens: string[] = [];
  for (const match of message.matchAll(MENTION_PATTERN)) {
    const token = match[1]?.replace(/[:：.]+$/, "") ?? "";
    if (token !== "") tokens.push(token);
  }
  return tokens;
}

function resolveMentions(message: string, registry: WorkerRegistry): WorkerEntry[] {
  const resolved: WorkerEntry[] = [];
  const seen = new Set<string>();
  for (const token of extractMentionTokens(message)) {
    const entry = registry.resolveMention(token);
    if (entry && !seen.has(entry.id)) {
      seen.add(entry.id);
      resolved.push(entry);
    }
  }
  return resolved;
}

function liveTickets(tickets: ActiveTicketSnapshot[]): ActiveTicketSnapshot[] {
  return tickets.filter((ticket) => ticket.stage !== "closed");
}

function mostRecent(tickets: ActiveTicketSnapshot[]): ActiveTicketSnapshot {
  let best = tickets[0];
  for (const ticket of tickets) {
    if (ticket.updatedAt > best.updatedAt) best = ticket;
  }
  return best;
}

export function resolveFastPath(input: FastPathInput): FastPathDecision {
  const mentions = resolveMentions(input.message, input.registry);
  if (mentions.length >= 2) {
    return {
      kind: "multi-dispatch",
      workerIds: mentions.map((entry) => entry.id),
      reason: "mention",
    };
  }
  if (mentions.length === 1) {
    const entry = mentions[0];
    // 离线→queued 不改派；仅显式 offline 视为离线（presence 缺省不算）。
    if (entry.online === false) {
      return { kind: "dispatch", workerId: entry.id, reason: "mention", queued: true };
    }
    return { kind: "direct", workerId: entry.id, reason: "mention" };
  }
  const tickets = liveTickets(input.activeTickets);
  if (input.threadKind === "task" && input.taskId !== undefined) {
    return { kind: "attach", taskId: input.taskId, reason: "thread-affinity" };
  }
  if (input.threadKind === "direct" && tickets.length > 0) {
    return { kind: "attach", taskId: mostRecent(tickets).taskId, reason: "thread-affinity" };
  }
  if (input.threadKind === "router" && tickets.length === 1) {
    const only = tickets[0];
    if (input.now - only.updatedAt < ATTACH_WINDOW_MS) {
      return { kind: "attach", taskId: only.taskId, reason: "thread-affinity" };
    }
  }
  const online = input.registry.matchable().filter((entry) => entry.online === true);
  if (online.length === 1) {
    return { kind: "direct", workerId: online[0].id, reason: "single-worker" };
  }
  const rule = input.rules.match(input.message, input.cwd);
  if (rule) {
    // 纯函数（文件头约定）：不累计 hits——执行侧（message-router dispatch 落地）才计数
    return { kind: "direct", workerId: rule.workerId, reason: `rule:${rule.name}` };
  }
  return { kind: "miss" };
}
