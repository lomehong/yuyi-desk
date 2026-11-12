import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useHosts } from "@/runtime/host-runtime";
import { useHostRouteServerId } from "@/navigation/host-route-context";
import {
  createYuyiClient,
  type YuyiChatMessage,
  type YuyiClient,
  type YuyiProjectionRow,
  type YuyiTaskBadges,
  type YuyiTaskStage,
  type YuyiTaskWriteResult,
} from "@/yuyi/api";
import type { YuyiTaskEvent } from "@/yuyi/chat-events";
import {
  acquireWeChatData,
  registerWeChatPollListener,
  registerWeChatTaskEventHandler,
  useWeChatData,
} from "./wechat-data-store";

/** 列表快照（v3 §6.6：共享轮询定时器 + SSE task 事件只刷本 store） */
export interface TaskListSnapshot {
  rows: YuyiProjectionRow[];
  badges: YuyiTaskBadges | null;
  loaded: boolean;
  error: string | null;
}

/** 详情快照：投影行 + 任务线程消息流（task:<id>） */
export interface TaskDetailSnapshot {
  taskId: string;
  row: YuyiProjectionRow | null;
  messages: YuyiChatMessage[];
  loaded: boolean;
  error: string | null;
  /** 乐观补丁失败回滚后的错误（改派/回答/关闭） */
  actionError: string | null;
}

export interface TaskActionResult {
  ok: boolean;
  error?: string;
}

const EMPTY_LIST: TaskListSnapshot = { rows: [], badges: null, loaded: false, error: null };
const lists = new Map<string, TaskListSnapshot>();
const listGenerations = new Map<string, number>();
const listInflight = new Map<string, Promise<void>>();
const details = new Map<string, TaskDetailSnapshot>();
const detailGenerations = new Map<string, number>();
const listeners = new Set<() => void>();

function keyFor(serverId: string, taskId: string): string {
  return `${serverId}\0${taskId}`;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getTaskListSnapshot(serverId: string): TaskListSnapshot {
  return lists.get(serverId) ?? EMPTY_LIST;
}

export function getTaskDetailSnapshot(serverId: string, taskId: string): TaskDetailSnapshot {
  const key = keyFor(serverId, taskId);
  const existing = details.get(key);
  if (existing) return existing;
  const empty: TaskDetailSnapshot = {
    taskId,
    row: null,
    messages: [],
    loaded: false,
    error: null,
    actionError: null,
  };
  details.set(key, empty);
  return empty;
}

/** seq 即版本：低 seq 的迟到响应不得覆盖高 seq 的本地真相（taskId+seq 幂等对账） */
export function mergeRowBySeq(
  previous: YuyiProjectionRow | null | undefined,
  incoming: YuyiProjectionRow,
): YuyiProjectionRow {
  if (!previous) return incoming;
  return incoming.seq >= previous.seq ? incoming : previous;
}

function mergeRowsBySeq(
  previous: YuyiProjectionRow[],
  incoming: YuyiProjectionRow[],
): YuyiProjectionRow[] {
  const byId = new Map(previous.map((row) => [row.taskId, row]));
  return incoming.map((row) => mergeRowBySeq(byId.get(row.taskId), row));
}

export async function refreshTaskList(client: YuyiClient, serverId: string): Promise<void> {
  const inflight = listInflight.get(serverId);
  if (inflight) return inflight;
  const generation = (listGenerations.get(serverId) ?? 0) + 1;
  listGenerations.set(serverId, generation);
  const request = (async () => {
    const [tasksResult, badgesResult] = await Promise.allSettled([
      client.tasks.fetchTasks(),
      client.tasks.fetchBadges(),
    ]);
    if (listGenerations.get(serverId) !== generation) return;
    const previous = getTaskListSnapshot(serverId);
    const failed =
      tasksResult.status === "rejected"
        ? tasksResult.reason
        : badgesResult.status === "rejected"
          ? badgesResult.reason
          : null;
    lists.set(serverId, {
      rows:
        tasksResult.status === "fulfilled"
          ? mergeRowsBySeq(previous.rows, tasksResult.value)
          : previous.rows,
      badges: badgesResult.status === "fulfilled" ? badgesResult.value : previous.badges,
      loaded: true,
      error: failed ? String(failed) : null,
    });
    emit();
  })();
  listInflight.set(serverId, request);
  void request.finally(() => {
    if (listInflight.get(serverId) === request) listInflight.delete(serverId);
  });
  return request;
}

/**
 * v3 G19（§5.3）：断线重连后按 seq 游标补投 task 事件——
 * 用本地最大 seq 调 GET /tasks?since=，只取增量；chat 侧沿用 v2 ack-update/轮询兜底。
 */
export async function catchUpTasks(client: YuyiClient, serverId: string): Promise<void> {
  const previous = getTaskListSnapshot(serverId);
  const maxSeq = previous.rows.reduce((max, row) => Math.max(max, row.seq), 0);
  const rows = await client.tasks.fetchTasks({ since: maxSeq });
  if (rows.length === 0) return;
  lists.set(serverId, {
    ...previous,
    rows: mergeRowsBySeq(previous.rows, rows),
    loaded: true,
  });
  emit();
}

export async function refreshTaskDetail(
  client: YuyiClient,
  serverId: string,
  taskId: string,
): Promise<void> {
  const key = keyFor(serverId, taskId);
  const generation = (detailGenerations.get(key) ?? 0) + 1;
  detailGenerations.set(key, generation);
  const [detailResult, historyResult] = await Promise.allSettled([
    client.tasks.fetchTaskDetail(taskId),
    client.chats.fetchChatHistory(`task:${taskId}`),
  ]);
  if (detailGenerations.get(key) !== generation) return;
  const previous = getTaskDetailSnapshot(serverId, taskId);
  const failed =
    detailResult.status === "rejected"
      ? detailResult.reason
      : historyResult.status === "rejected"
        ? historyResult.reason
        : null;
  details.set(key, {
    taskId,
    row:
      detailResult.status === "fulfilled"
        ? mergeRowBySeq(previous.row, detailResult.value)
        : previous.row,
    messages:
      historyResult.status === "fulfilled" ? historyResult.value.messages : previous.messages,
    loaded: true,
    error: failed ? String(failed) : null,
    actionError: failed ? previous.actionError : null,
  });
  emit();
}

/** SSE task 事件：只刷 task store（列表 stage/seq 即时补丁 + 详情对账），不动 chat 快照 */
export function applyTaskEvent(client: YuyiClient, serverId: string, event: YuyiTaskEvent): void {
  const list = getTaskListSnapshot(serverId);
  const existing = list.rows.find((row) => row.taskId === event.taskId);
  if (existing && event.seq > existing.seq) {
    lists.set(serverId, {
      ...list,
      rows: list.rows.map((row) =>
        row.taskId === event.taskId
          ? { ...row, stage: event.stage as YuyiTaskStage, seq: event.seq }
          : row,
      ),
    });
    emit();
  }
  if (details.has(keyFor(serverId, event.taskId))) {
    void refreshTaskDetail(client, serverId, event.taskId);
  }
  void refreshTaskList(client, serverId);
}

function findRow(serverId: string, taskId: string): YuyiProjectionRow | null {
  const detail = details.get(keyFor(serverId, taskId));
  if (detail?.row) return detail.row;
  return getTaskListSnapshot(serverId).rows.find((row) => row.taskId === taskId) ?? null;
}

function patchRow(serverId: string, taskId: string, next: YuyiProjectionRow | null): void {
  const list = getTaskListSnapshot(serverId);
  if (list.rows.some((row) => row.taskId === taskId)) {
    lists.set(serverId, {
      ...list,
      rows: next
        ? list.rows.map((row) => (row.taskId === taskId ? next : row))
        : list.rows.filter((row) => row.taskId !== taskId),
    });
  }
  const key = keyFor(serverId, taskId);
  const detail = details.get(key);
  if (detail) details.set(key, { ...detail, row: next, actionError: null });
}

function setActionError(serverId: string, taskId: string, error: string | null): void {
  const key = keyFor(serverId, taskId);
  details.set(key, { ...getTaskDetailSnapshot(serverId, taskId), actionError: error });
}

/** 乐观补丁统一管线：本地先置目标态 → 请求 → 成功按 seq 对账 / 失败回滚 + error */
async function runOptimisticAction(
  client: YuyiClient,
  serverId: string,
  taskId: string,
  patch: (row: YuyiProjectionRow) => YuyiProjectionRow,
  request: () => Promise<YuyiProjectionRow | YuyiTaskWriteResult>,
): Promise<TaskActionResult> {
  let base = findRow(serverId, taskId);
  if (!base) {
    await refreshTaskDetail(client, serverId, taskId);
    base = findRow(serverId, taskId);
  }
  if (!base) {
    const error = "ticket not found";
    setActionError(serverId, taskId, error);
    emit();
    return { ok: false, error };
  }
  const previous = base;
  patchRow(serverId, taskId, patch(base));
  emit();
  try {
    const result = await request();
    const serverRow = "ok" in result ? (result.ok ? result.row : null) : result;
    if (!serverRow) {
      const reason = "ok" in result && !result.ok ? result.reason : "write rejected";
      throw new Error(reason);
    }
    const current = findRow(serverId, taskId) ?? previous;
    patchRow(serverId, taskId, mergeRowBySeq(current, serverRow));
    setActionError(serverId, taskId, null);
    emit();
    void refreshTaskDetail(client, serverId, taskId);
    return { ok: true };
  } catch (error) {
    const current = findRow(serverId, taskId);
    // 回滚对账：请求期间若有更高 seq 的真相到达（SSE/轮询），保留新真相不盲目回滚
    const restored = current && current.seq > previous.seq ? current : previous;
    patchRow(serverId, taskId, restored);
    const message = error instanceof Error ? error.message : String(error);
    setActionError(serverId, taskId, message);
    emit();
    return { ok: false, error: message };
  }
}

export function closeTaskOptimistic(
  client: YuyiClient,
  serverId: string,
  taskId: string,
  reason?: string,
): Promise<TaskActionResult> {
  return runOptimisticAction(
    client,
    serverId,
    taskId,
    (row) => ({
      ...row,
      stage: "closed",
      closedAt: Date.now(),
      ...(reason ? { closedReason: reason } : {}),
      pendingQuestion: undefined,
    }),
    () => client.tasks.closeTask(taskId, reason),
  );
}

export function answerTaskOptimistic(
  client: YuyiClient,
  serverId: string,
  taskId: string,
  input: { answer: string; action?: string },
): Promise<TaskActionResult> {
  return runOptimisticAction(
    client,
    serverId,
    taskId,
    (row) =>
      input.action === "cancel"
        ? { ...row, stage: "closed", closedAt: Date.now(), pendingQuestion: undefined }
        : {
            ...row,
            stage: "working",
            pendingQuestion: row.pendingQuestion
              ? { ...row.pendingQuestion, answeredAt: Date.now() }
              : undefined,
          },
    () => client.tasks.answerTask(taskId, input),
  );
}

export function reassignTaskOptimistic(
  client: YuyiClient,
  serverId: string,
  taskId: string,
  workerId: string,
  saveRule?: boolean,
): Promise<TaskActionResult> {
  const at = Date.now();
  return runOptimisticAction(
    client,
    serverId,
    taskId,
    (row) => ({
      ...row,
      stage: "working",
      pendingQuestion: undefined,
      assignments: [
        ...(row.assignments ?? []).map((assignment) =>
          assignment.state === "ended"
            ? assignment
            : { ...assignment, state: "ended", endedAt: at },
        ),
        { workerId, replyTo: `local:${taskId}:${at}`, state: "running", startedAt: at },
      ],
    }),
    () => client.tasks.reassignTask(taskId, workerId, saveRule),
  );
}

/** 共享数据层挂载：列表随 wechat-data-store 的共享轮询节拍（SSE 活跃 60s 退避），task 事件分流到本 store */
export function acquireWeChatTasks(client: YuyiClient, key: string): () => void {
  const releaseData = acquireWeChatData(client, key);
  const unregisterPoll = registerWeChatPollListener((pollClient, pollKey) => {
    if (pollKey === key) void refreshTaskList(pollClient, pollKey);
  });
  const unregisterEvents = registerWeChatTaskEventHandler(key, (event) => {
    applyTaskEvent(client, key, event);
  });
  void refreshTaskList(client, key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    unregisterPoll();
    unregisterEvents();
    releaseData();
  };
}

function useTaskClient(serverId?: string): { client: YuyiClient | null; key: string } {
  const hosts = useHosts();
  const routeServerId = useHostRouteServerId();
  const effectiveServerId = serverId ?? routeServerId;
  const host = effectiveServerId
    ? hosts.find((item) => item.serverId === effectiveServerId)
    : hosts[0];
  const client = useMemo(() => (host ? createYuyiClient(host) : null), [host]);
  return { client, key: host?.serverId ?? "" };
}

export function useWeChatTasks(serverId?: string): TaskListSnapshot & {
  refresh: () => Promise<void>;
} {
  const { client, key } = useTaskClient(serverId);
  useEffect(() => {
    if (!client) return;
    return acquireWeChatTasks(client, key);
  }, [client, key]);
  const snapshot = useSyncExternalStore(subscribe, () => getTaskListSnapshot(key));
  const refresh = useCallback(
    () => (client ? refreshTaskList(client, key) : Promise.resolve()),
    [client, key],
  );
  return { ...snapshot, refresh };
}

export function useTaskConversation(
  taskId: string,
  serverId?: string,
): TaskDetailSnapshot & {
  refresh: () => Promise<void>;
  answer: (input: { answer: string; action?: string }) => Promise<TaskActionResult>;
  reassign: (workerId: string, saveRule?: boolean) => Promise<TaskActionResult>;
  close: (reason?: string) => Promise<TaskActionResult>;
} {
  const { client, key } = useTaskClient(serverId);
  useEffect(() => {
    if (!client) return;
    return acquireWeChatTasks(client, key);
  }, [client, key]);
  const { eventRevision } = useWeChatData(serverId);
  const snapshot = useSyncExternalStore(subscribe, () => getTaskDetailSnapshot(key, taskId));
  const refresh = useCallback(async () => {
    if (client && taskId) await refreshTaskDetail(client, key, taskId);
  }, [client, key, taskId]);
  useEffect(() => {
    void refresh();
  }, [refresh, eventRevision]);
  const answer = useCallback(
    (input: { answer: string; action?: string }) =>
      client
        ? answerTaskOptimistic(client, key, taskId, input)
        : Promise.resolve({ ok: false, error: "no http origin" }),
    [client, key, taskId],
  );
  const reassign = useCallback(
    (workerId: string, saveRule?: boolean) =>
      client
        ? reassignTaskOptimistic(client, key, taskId, workerId, saveRule)
        : Promise.resolve({ ok: false, error: "no http origin" }),
    [client, key, taskId],
  );
  const close = useCallback(
    (reason?: string) =>
      client
        ? closeTaskOptimistic(client, key, taskId, reason)
        : Promise.resolve({ ok: false, error: "no http origin" }),
    [client, key, taskId],
  );
  return { ...snapshot, refresh, answer, reassign, close };
}
