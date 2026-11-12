import { describe, expect, it, vi, afterEach } from "vitest";
import { notifyTaskStage, shouldNotifyTaskStage } from "./task-notify";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("shouldNotifyTaskStage", () => {
  it("notifies only person stages and failed", () => {
    expect(shouldNotifyTaskStage("person/answer")).toBe(true);
    expect(shouldNotifyTaskStage("person/review")).toBe(true);
    expect(shouldNotifyTaskStage("person/blocked")).toBe(true);
    expect(shouldNotifyTaskStage("failed")).toBe(true);
    expect(shouldNotifyTaskStage("working")).toBe(false);
    expect(shouldNotifyTaskStage("queued")).toBe(false);
    expect(shouldNotifyTaskStage("idle")).toBe(false);
    expect(shouldNotifyTaskStage("closed")).toBe(false);
  });
});

describe("notifyTaskStage", () => {
  it("suppresses notifications while viewing the ticket", () => {
    const send = vi.fn(async () => undefined);
    vi.stubGlobal("__TAURI__", { notification: { sendNotification: send } });
    notifyTaskStage({ kind: "task", taskId: "t1", stage: "failed", seq: 1 }, { viewing: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("sends through the Tauri bridge for actionable stages", () => {
    const send = vi.fn(async () => undefined);
    vi.stubGlobal("__TAURI__", { notification: { sendNotification: send } });
    notifyTaskStage(
      { kind: "task", taskId: "t1", stage: "person/answer", seq: 1 },
      { viewing: false },
    );
    expect(send).toHaveBeenCalledWith({ title: "御驿工单", body: "t1 · person/answer" });
  });

  it("stays silent for healthy working stages", () => {
    const send = vi.fn(async () => undefined);
    vi.stubGlobal("__TAURI__", { notification: { sendNotification: send } });
    notifyTaskStage({ kind: "task", taskId: "t1", stage: "working", seq: 1 }, { viewing: false });
    expect(send).not.toHaveBeenCalled();
  });
});
