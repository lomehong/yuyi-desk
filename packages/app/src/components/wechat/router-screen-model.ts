import type { YuyiProjectionRow, YuyiTaskStage } from "@/yuyi/api";
import { taskRowTime, taskStageRank } from "./wechat-model";

export type RouterCard =
  | { type: "question"; row: YuyiProjectionRow }
  | { type: "dispatch"; row: YuyiProjectionRow }
  | { type: "group"; groupKey: string; rows: YuyiProjectionRow[]; stage: YuyiTaskStage };

export function hasUnansweredQuestion(row: YuyiProjectionRow): boolean {
  return Boolean(row.pendingQuestion && !row.pendingQuestion.answeredAt);
}

/** v3 §4.4 父壳阶段聚合（统一阶段词，person/* surfaced） */
export function aggregateGroupStage(rows: readonly YuyiProjectionRow[]): YuyiTaskStage {
  if (rows.some((row) => row.stage === "person/answer")) return "person/answer";
  if (rows.some((row) => row.stage === "person/review")) return "person/review";
  if (rows.some((row) => row.stage === "failed")) return "failed";
  if (rows.some((row) => row.stage === "person/blocked")) return "person/blocked";
  if (rows.every((row) => row.stage === "idle" || row.stage === "closed")) return "idle";
  return "working";
}

function singleCard(row: YuyiProjectionRow): RouterCard {
  return hasUnansweredQuestion(row) ? { type: "question", row } : { type: "dispatch", row };
}

function cardRank(card: RouterCard): number {
  if (card.type === "question") return 0;
  if (card.type === "group") return taskStageRank(card.stage) === 0 ? 1 : 2;
  return taskStageRank(card.row.stage) === 0 ? 1 : 2;
}

function cardTime(card: RouterCard): number {
  if (card.type === "group") return Math.max(...card.rows.map(taskRowTime));
  return taskRowTime(card.row);
}

/** Router 会话调度卡族：仅 Router 派单票（Direct 票不进 Router 会话，§6.1 规则 1） */
export function buildRouterCards(rows: readonly YuyiProjectionRow[]): RouterCard[] {
  const routerRows = rows.filter((row) => row.threadKey === "router" && row.stage !== "closed");
  const groups = new Map<string, YuyiProjectionRow[]>();
  const cards: RouterCard[] = [];
  for (const row of routerRows) {
    if (!row.groupKey) {
      cards.push(singleCard(row));
      continue;
    }
    const siblings = groups.get(row.groupKey) ?? [];
    siblings.push(row);
    groups.set(row.groupKey, siblings);
  }
  for (const [groupKey, groupRows] of groups) {
    if (groupRows.length >= 2) {
      cards.push({
        type: "group",
        groupKey,
        rows: groupRows,
        stage: aggregateGroupStage(groupRows),
      });
    } else {
      cards.push(...groupRows.map(singleCard));
    }
  }
  return cards.sort(
    (left, right) => cardRank(left) - cardRank(right) || cardTime(right) - cardTime(left),
  );
}
