import type { YuyiChatEntry, YuyiChatMessage, YuyiPeersEntry, YuyiStatus } from "@/yuyi/api";
import type { WeChatSelectedPeer } from "@/stores/wechat-mode-store";
import { canonicalPeerKey } from "./wechat-model";

export function splitUnreadMessages(
  messages: YuyiChatMessage[],
  unread: number,
): { read: YuyiChatMessage[]; unread: YuyiChatMessage[] } {
  const count = Math.max(0, Math.min(messages.length, Math.floor(unread)));
  return {
    read: messages.slice(0, messages.length - count),
    unread: messages.slice(messages.length - count),
  };
}

export function nextConversationKey(
  rows: YuyiChatEntry[],
  currentKey: string | null,
  delta: 1 | -1,
): string | null {
  const keys = rows.filter((row) => row.peer.kind !== "observe").map((row) => row.peer.key);
  if (keys.length === 0) return null;
  const current = keys.indexOf(currentKey ?? "");
  if (current < 0) return delta > 0 ? keys[0]! : keys[keys.length - 1]!;
  return keys[(current + delta + keys.length) % keys.length]!;
}

/** v3 §6.0 守卫按 kind 分派：router 恒真；task 以投影存在性判定；peer 沿用会话/目录查找 */
export function isPeerStillAvailable(
  peer: WeChatSelectedPeer,
  conversations: YuyiChatEntry[],
  peers: YuyiPeersEntry[] | null,
  status: YuyiStatus | null,
  tasks: ReadonlyArray<{ taskId: string }> = [],
): boolean {
  if (peer.kind === "router") return true;
  if (peer.kind === "task") return tasks.some((row) => row.taskId === peer.taskId);
  if (conversations.some((conversation) => conversation.peer.key === peer.key)) return true;
  for (const entry of peers ?? []) {
    for (const session of entry.sessions) {
      if (canonicalPeerKey(entry.agentId, session.name) === peer.key) return true;
    }
  }
  return (status?.bindings ?? []).some(
    (binding) => canonicalPeerKey(binding.agentId, binding.name) === peer.key,
  );
}
