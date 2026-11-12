import type { YuyiApproval, YuyiChatMessage, YuyiTurnProjection } from "@/yuyi/api";

/** chat 侧事件（判别联合 chat 分支：必须携带 peerKey） */
export interface YuyiChatEvent {
  kind:
    | "append"
    | "read"
    | "ack-update"
    | "peers-changed"
    | "turn-changed"
    | "conversation-changed"
    | "approval-changed";
  peerKey: string;
  message?: YuyiChatMessage;
  turn?: YuyiTurnProjection;
  approval?: YuyiApproval;
}

/** task 侧事件（v3 §5.3：无 peerKey，seq 游标补投，只刷 task store） */
export interface YuyiTaskEvent {
  kind: "task";
  taskId: string;
  stage: string;
  seq: number;
}

export type YuyiStreamEvent = YuyiChatEvent | YuyiTaskEvent;

const CHAT_EVENT_KINDS: ReadonlySet<string> = new Set([
  "append",
  "read",
  "ack-update",
  "peers-changed",
  "turn-changed",
  "conversation-changed",
  "approval-changed",
]);

/** 白名单守卫：chat 分支要求 peerKey；task 分支要求 taskId/stage/seq，不要求 peerKey */
export function parseChatStreamEvent(parsed: Partial<YuyiStreamEvent>): YuyiStreamEvent | null {
  if (parsed.kind === "task") {
    if (
      typeof parsed.taskId === "string" &&
      typeof parsed.stage === "string" &&
      typeof parsed.seq === "number" &&
      Number.isFinite(parsed.seq)
    ) {
      return { kind: "task", taskId: parsed.taskId, stage: parsed.stage, seq: parsed.seq };
    }
    return null;
  }
  if (
    typeof parsed.kind === "string" &&
    CHAT_EVENT_KINDS.has(parsed.kind) &&
    "peerKey" in parsed &&
    typeof parsed.peerKey === "string"
  ) {
    return parsed as YuyiChatEvent;
  }
  return null;
}

export async function streamChatEvents({
  origin,
  bearer,
  onEvent,
  onTaskEvent,
  signal,
  fetchImpl = fetch,
}: {
  origin: string;
  bearer: string | null;
  /** chat 分支回调（append/read/ack-update/peers/turn/conversation/approval） */
  onEvent: (event: YuyiChatEvent) => void;
  /** task 分支回调（按 kind 分流；缺省时 task 事件被丢弃，不进 chat 侧） */
  onTaskEvent?: (event: YuyiTaskEvent) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const response = await fetchImpl(new URL("/api/yuyi/chat/events", origin), {
    headers: {
      Accept: "text/event-stream",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    signal,
  });
  if (response.status !== 200) throw new Error(`chat events HTTP ${response.status}`);
  if (!response.body) throw new Error("chat events response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const consume = (chunk: string) => {
    buffer = (buffer + chunk).replace(/\r\n/g, "\n");
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) {
        const event = parseChatStreamEvent(JSON.parse(data) as Partial<YuyiStreamEvent>);
        if (event?.kind === "task") onTaskEvent?.(event);
        else if (event) onEvent(event);
      }
      boundary = buffer.indexOf("\n\n");
    }
  };
  try {
    // 读取循环：signal 是外部传入的只读参数，中止/流结束由 body 内 break 承担
    for (;;) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      if (value) consume(decoder.decode(value, { stream: true }));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
