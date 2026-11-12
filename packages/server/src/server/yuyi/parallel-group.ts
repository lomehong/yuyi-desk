import type { TicketStage } from "./task-stage.js";

const PRIORITY: TicketStage[] = [
  "person/answer",
  "person/review",
  "failed",
  "person/blocked",
  "queued",
  "working",
  "idle",
  "closed",
];

/** 父壳阶段 = 子票按 §3.2 优先级序聚合（纯投影分组，不写 core） */
export function aggregateParentStage(children: Array<{ stage: string }>): string {
  if (children.length === 0) return "idle";
  for (const stage of PRIORITY) {
    if (children.some((child) => child.stage === stage)) return stage;
  }
  return "working";
}

/** 汇总触发单点定义（§4.4）：全部离开 working/queued 且无 person/*；failed 子票由自身行置顶承担注意力 */
export function shouldEmitSummary(children: Array<{ stage: string }>): boolean {
  if (children.length === 0) return false;
  return children.every(
    (child) =>
      child.stage !== "working" && child.stage !== "queued" && !child.stage.startsWith("person/"),
  );
}
