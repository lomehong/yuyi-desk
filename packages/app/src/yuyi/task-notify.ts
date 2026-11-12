import type { YuyiTaskEvent } from "./chat-events";

/** v3 R5：仅 person/* 与 failed 触达桌面（注意力经济学）；正在查看的工单抑制 */
export function shouldNotifyTaskStage(stage: string): boolean {
  return stage.startsWith("person/") || stage === "failed";
}

interface TauriNotification {
  sendNotification?: (options: { title: string; body: string }) => Promise<void>;
}

/** v3 G30：复用抑制——同一工单 60s 内不重复通知（替代仅 viewing 布尔） */
const lastNotifyAt = new Map<string, number>();
const NOTIFY_SUPPRESS_MS = 60_000;

export function notifyTaskStage(event: YuyiTaskEvent, opts: { viewing: boolean }): void {
  if (!shouldNotifyTaskStage(event.stage) || opts.viewing) return;
  // YuyiTaskEvent 只有 taskId/stage/seq（无 at），抑制用当前时间
  const now = Date.now();
  const last = lastNotifyAt.get(event.taskId) ?? 0;
  if (now - last < NOTIFY_SUPPRESS_MS) return;
  lastNotifyAt.set(event.taskId, now);
  const title = "御驿工单";
  const body = `${event.taskId} · ${event.stage}`;
  const tauri = (globalThis as { __TAURI__?: { notification?: TauriNotification } }).__TAURI__;
  if (tauri?.notification?.sendNotification) {
    void tauri.notification.sendNotification({ title, body }).catch(() => undefined);
    return;
  }
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    const notification = new Notification(title, { body });
    void notification;
  }
}
