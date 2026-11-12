import { useSyncExternalStore } from "react";
import { isWeb } from "@/constants/platform";

/**
 * 顶层模式（「Agent 微信」UI 重构）：工作台（现有三栏）与微信（IM 布局）两个
 * 平级顶层模式，标题栏左上角分段切换。持久化记住上次所在模式（启动时
 * HostIndexRoute 据此重定向）。
 */

export type AppTopLevelMode = "workbench" | "wechat";

const STORAGE_KEY = "yuyi:top-level-mode";
const PEER_STORAGE_KEY = "yuyi:wechat-selected-peer";

/** 微信模式内选中的会话（v3 §6.0 判别联合：总管 / 工单 / 直连 peer） */
export type WeChatSelectedPeer =
  | { kind: "router"; serverId?: string }
  | { kind: "task"; taskId: string; serverId?: string }
  | {
      kind: "peer";
      key: string;
      title: string;
      peerKind?: "owner" | "agent" | "observe";
      serverId?: string;
    };

/** 旧 {key,title,kind} 会话条目 → 新选择模型（router/task 线程升格，其余归 peer） */
export function peerToSelection(
  peer: { key: string; title: string; kind?: string },
  serverId?: string,
): WeChatSelectedPeer {
  const scope = serverId ? { serverId } : {};
  if (peer.key === "router") return { kind: "router", ...scope };
  if (peer.kind === "task") {
    return {
      kind: "task",
      taskId: peer.key.startsWith("task:") ? peer.key.slice(5) : peer.key,
      ...scope,
    };
  }
  const result: Extract<WeChatSelectedPeer, { kind: "peer" }> = {
    kind: "peer",
    key: peer.key,
    title: peer.title,
  };
  if (peer.kind === "owner" || peer.kind === "agent" || peer.kind === "observe") {
    result.peerKind = peer.kind;
  }
  if (serverId) result.serverId = serverId;
  return result;
}

/** 草稿/滚动键空间（v3 §6.0）：router | task:<id> | <peerKey> */
export function selectionKey(peer: WeChatSelectedPeer): string {
  if (peer.kind === "router") return "router";
  if (peer.kind === "task") return `task:${peer.taskId}`;
  return peer.key;
}

function sameSelection(a: WeChatSelectedPeer | null, b: WeChatSelectedPeer | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.serverId !== b.serverId) return false;
  switch (a.kind) {
    case "router":
      return b.kind === "router";
    case "task":
      return b.kind === "task" && a.taskId === b.taskId;
    case "peer":
      return b.kind === "peer" && a.key === b.key;
  }
}

export interface WeChatMessageTarget {
  serverId: string;
  peerKey: string;
  messageId: string;
  title?: string;
  kind?: string;
}

export type WeChatConversationFilter = "all" | "local" | "archived";

function readStoredPeer(): WeChatSelectedPeer | null {
  if (!isWeb) return null;
  try {
    const raw = window.localStorage.getItem(PEER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      kind?: unknown;
      key?: unknown;
      title?: unknown;
      taskId?: unknown;
      peerKind?: unknown;
      serverId?: unknown;
    };
    const serverId = typeof parsed.serverId === "string" ? parsed.serverId : undefined;
    const scope = serverId ? { serverId } : {};
    if (parsed.kind === "router") return { kind: "router", ...scope };
    if (parsed.kind === "task" && typeof parsed.taskId === "string") {
      return { kind: "task", taskId: parsed.taskId, ...scope };
    }
    if (
      parsed.kind === "peer" &&
      typeof parsed.key === "string" &&
      typeof parsed.title === "string"
    ) {
      const result: Extract<WeChatSelectedPeer, { kind: "peer" }> = {
        kind: "peer",
        key: parsed.key,
        title: parsed.title,
      };
      if (
        parsed.peerKind === "owner" ||
        parsed.peerKind === "agent" ||
        parsed.peerKind === "observe"
      ) {
        result.peerKind = parsed.peerKind;
      }
      if (serverId) result.serverId = serverId;
      return result;
    }
    // 旧形态 {key,title,kind,serverId?} 迁移（v2 持久化兼容）
    if (
      typeof parsed.key === "string" &&
      typeof parsed.title === "string" &&
      typeof parsed.kind === "string"
    ) {
      return peerToSelection({ key: parsed.key, title: parsed.title, kind: parsed.kind }, serverId);
    }
    return null;
  } catch {
    return null;
  }
}

function writeStoredPeer(peer: WeChatSelectedPeer | null): void {
  if (!isWeb) return;
  try {
    if (peer) window.localStorage.setItem(PEER_STORAGE_KEY, JSON.stringify(peer));
    else window.localStorage.removeItem(PEER_STORAGE_KEY);
  } catch {
    // 存储不可用时仍在当前会话内保持
  }
}

const MUTE_STORAGE_KEY = "yuyi:wechat-muted-peers";

function readStoredMutedPeers(): string[] {
  if (!isWeb) return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(MUTE_STORAGE_KEY) ?? "[]") as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

function writeStoredMutedPeers(peers: Set<string>): void {
  if (!isWeb) return;
  try {
    window.localStorage.setItem(MUTE_STORAGE_KEY, JSON.stringify([...peers]));
  } catch {
    // 存储不可用时仅在当前会话内保持
  }
}

let mode: AppTopLevelMode = readStoredMode();
let selectedPeer: WeChatSelectedPeer | null = readStoredPeer();
let selectedApprovalId: string | null = null;
const mutedPeers = new Set(readStoredMutedPeers());
const listeners = new Set<() => void>();

function readStoredMode(): AppTopLevelMode {
  if (!isWeb) return "workbench";
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "wechat" ? "wechat" : "workbench";
  } catch {
    return "workbench";
  }
}

function writeStoredMode(next: AppTopLevelMode): void {
  if (!isWeb) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // 存储不可用（隐私模式等）：模式仍在会话内生效，仅不跨启动
  }
}

function setMode(next: AppTopLevelMode): void {
  if (mode === next) return;
  mode = next;
  writeStoredMode(next);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

let observeExpanded = false;
let observeTouched = false;
let tasksExpanded = true;
let reassignOverlayOpen = false;
let sidebarSearch = "";
let directoryOpen = false;
let directoryFilter = "";
let searchFocusVersion = 0;
let messageTarget: WeChatMessageTarget | null = null;
let conversationFilter: WeChatConversationFilter = "all";
const scrollPositions = new Map<string, number>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export const topLevelModeStore = {
  get: () => mode,
  set: setMode,
  subscribe,
  getPeer: () => selectedPeer,
  selectPeer(peer: WeChatSelectedPeer | null): void {
    if (sameSelection(selectedPeer, peer) && selectedApprovalId === null) return;
    selectedApprovalId = null;
    selectedPeer = peer;
    writeStoredPeer(peer);
    for (const listener of listeners) listener();
  },
};

export function useWeChatSelectedPeer(): WeChatSelectedPeer | null {
  return useSyncExternalStore(subscribe, () => selectedPeer);
}

/** v3：任务选择派生自判别联合（M2 消费方形状兼容：rootTaskId/title/serverId） */
export function useWeChatSelectedTask(): {
  rootTaskId: string;
  title: string;
  serverId?: string;
} | null {
  return useSyncExternalStore(subscribe, () =>
    selectedPeer?.kind === "task"
      ? {
          rootTaskId: selectedPeer.taskId,
          title: selectedPeer.taskId,
          serverId: selectedPeer.serverId,
        }
      : null,
  );
}

export function useWeChatSelectedApproval(): string | null {
  return useSyncExternalStore(subscribe, () => selectedApprovalId);
}

export function usePeerMuted(peerKey: string): boolean {
  return useSyncExternalStore(subscribe, () => mutedPeers.has(peerKey));
}

export function useObserveExpanded(): boolean {
  return useSyncExternalStore(subscribe, () => observeExpanded);
}

export function useTasksExpanded(): boolean {
  return useSyncExternalStore(subscribe, () => tasksExpanded);
}

export function useReassignOverlayOpen(): boolean {
  return useSyncExternalStore(subscribe, () => reassignOverlayOpen);
}

export const wechatUiStore = {
  getObserveExpanded: () => observeExpanded,
  setObserveExpanded(v: boolean): void {
    observeTouched = true;
    if (observeExpanded === v) return;
    observeExpanded = v;
    notifyListeners();
  },
  expandObserveForUnread(): void {
    if (observeTouched || observeExpanded) return;
    observeExpanded = true;
    notifyListeners();
  },
  getTasksExpanded: () => tasksExpanded,
  setTasksExpanded(v: boolean): void {
    if (tasksExpanded === v) return;
    tasksExpanded = v;
    notifyListeners();
  },
  isReassignOverlayOpen: () => reassignOverlayOpen,
  openReassignOverlay(): void {
    if (reassignOverlayOpen) return;
    reassignOverlayOpen = true;
    notifyListeners();
  },
  closeReassignOverlay(): void {
    if (!reassignOverlayOpen) return;
    reassignOverlayOpen = false;
    notifyListeners();
  },
  getSearch: () => sidebarSearch,
  setSearch(q: string): void {
    if (sidebarSearch === q) return;
    sidebarSearch = q;
    notifyListeners();
  },
  getDirectoryOpen: () => directoryOpen,
  openDirectory(): void {
    directoryOpen = true;
    notifyListeners();
  },
  closeDirectory(): void {
    if (!directoryOpen) return;
    directoryOpen = false;
    notifyListeners();
  },
  getDirectoryFilter: () => directoryFilter,
  setDirectoryFilter(value: string): void {
    if (directoryFilter === value) return;
    directoryFilter = value;
    notifyListeners();
  },
  getSearchFocusVersion: () => searchFocusVersion,
  focusSearch(): void {
    searchFocusVersion += 1;
    notifyListeners();
  },
  getScrollPosition(peerKey: string): number {
    return scrollPositions.get(peerKey) ?? 0;
  },
  setScrollPosition(peerKey: string, position: number): void {
    scrollPositions.set(peerKey, Math.max(0, position));
  },
  getMessageTarget: () => messageTarget,
  openMessageResult(target: WeChatMessageTarget): void {
    messageTarget = target;
    selectedPeer = peerToSelection(
      {
        key: target.peerKey,
        title: target.title ?? target.peerKey,
        kind: target.kind ?? "agent",
      },
      target.serverId,
    );
    writeStoredPeer(selectedPeer);
    notifyListeners();
  },
  clearMessageTarget(): void {
    if (!messageTarget) return;
    messageTarget = null;
    notifyListeners();
  },
  openApproval(approvalId: string): void {
    selectedApprovalId = approvalId;
    notifyListeners();
  },
  closeApproval(): void {
    if (!selectedApprovalId) return;
    selectedApprovalId = null;
    notifyListeners();
  },
  getConversationFilter: () => conversationFilter,
  setConversationFilter(next: WeChatConversationFilter): void {
    if (conversationFilter === next) return;
    conversationFilter = next;
    notifyListeners();
  },
  isPeerMuted(peerKey: string): boolean {
    return mutedPeers.has(peerKey);
  },
  togglePeerMuted(
    peerKey: string,
    client?: { chats: { setChatMuted: (key: string, muted: boolean) => Promise<void> } },
  ): void {
    const next = !mutedPeers.has(peerKey);
    if (next) mutedPeers.add(peerKey);
    else mutedPeers.delete(peerKey);
    writeStoredMutedPeers(mutedPeers);
    notifyListeners();
    void client?.chats.setChatMuted(peerKey, next).catch(() => undefined);
  },
};

export function useSidebarSearch(): string {
  return useSyncExternalStore(subscribe, () => sidebarSearch);
}

export function useDirectoryOpen(): boolean {
  return useSyncExternalStore(subscribe, () => directoryOpen);
}

export function useDirectoryFilter(): string {
  return useSyncExternalStore(subscribe, () => directoryFilter);
}

export function useSearchFocusVersion(): number {
  return useSyncExternalStore(subscribe, () => searchFocusVersion);
}

export function useMessageTarget(): WeChatMessageTarget | null {
  return useSyncExternalStore(subscribe, () => messageTarget);
}

export function useConversationFilter(): WeChatConversationFilter {
  return useSyncExternalStore(subscribe, () => conversationFilter);
}

export function useTopLevelMode(): AppTopLevelMode {
  return useSyncExternalStore(subscribe, () => mode);
}

/** 启动路由判定用（非响应式读取） */
export function getStoredTopLevelMode(): AppTopLevelMode {
  return mode;
}
