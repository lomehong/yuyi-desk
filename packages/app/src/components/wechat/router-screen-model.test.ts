import { describe, expect, it } from "vitest";
import type { YuyiProjectionRow, YuyiTaskStage } from "@/yuyi/api";
import {
  aggregateGroupStage,
  buildRouterCards,
  hasUnansweredQuestion,
} from "./router-screen-model";

function row(
  taskId: string,
  stage: YuyiTaskStage,
  extra: Partial<YuyiProjectionRow> = {},
): YuyiProjectionRow {
  return { taskId, stage, seq: 1, createdAt: 1, threadKey: "router", ...extra };
}

describe("aggregateGroupStage", () => {
  it("surfaces person/* and failed above execution stages using stage words", () => {
    expect(
      aggregateGroupStage([row("a", "working"), row("b", "person/answer"), row("c", "failed")]),
    ).toBe("person/answer");
    expect(aggregateGroupStage([row("a", "working"), row("b", "person/review")])).toBe(
      "person/review",
    );
    expect(aggregateGroupStage([row("a", "idle"), row("b", "failed")])).toBe("failed");
    expect(aggregateGroupStage([row("a", "working"), row("b", "person/blocked")])).toBe(
      "person/blocked",
    );
    expect(aggregateGroupStage([row("a", "idle"), row("b", "closed")])).toBe("idle");
    expect(aggregateGroupStage([row("a", "idle"), row("b", "queued")])).toBe("working");
  });
});

describe("buildRouterCards", () => {
  it("keeps direct tickets and closed tickets out of the router screen", () => {
    const cards = buildRouterCards([
      row("t_direct", "working", { threadKey: "agent-1:one" }),
      row("t_closed", "closed"),
      row("t_router", "working"),
    ]);
    expect(cards.map((card) => (card.type === "group" ? card.groupKey : card.row.taskId))).toEqual([
      "t_router",
    ]);
  });

  it("renders unanswered questions first and groups sibling tickets by groupKey", () => {
    const cards = buildRouterCards([
      row("t_dispatch", "working", { createdAt: 50 }),
      row("t_q", "person/answer", {
        createdAt: 10,
        pendingQuestion: { cause: "router-clarify", question: "选谁？", askedAt: 1 },
      }),
      row("t_g1", "working", { groupKey: "grp", createdAt: 20 }),
      row("t_g2", "idle", { groupKey: "grp", createdAt: 30 }),
      row("t_solo", "idle", { groupKey: "solo" }),
    ]);
    expect(cards[0]?.type).toBe("question");
    const group = cards.find((card) => card.type === "group");
    expect(group?.type === "group" && group.groupKey).toBe("grp");
    expect(group?.type === "group" && group.stage).toBe("working");
    expect(cards.some((card) => card.type !== "group" && card.row.taskId === "t_solo")).toBe(true);
  });

  it("detects unanswered questions only", () => {
    expect(
      hasUnansweredQuestion(
        row("t", "person/answer", {
          pendingQuestion: { cause: "worker-question", question: "?", askedAt: 1 },
        }),
      ),
    ).toBe(true);
    expect(
      hasUnansweredQuestion(
        row("t", "idle", {
          pendingQuestion: { cause: "worker-question", question: "?", askedAt: 1, answeredAt: 2 },
        }),
      ),
    ).toBe(false);
    expect(hasUnansweredQuestion(row("t", "idle"))).toBe(false);
  });
});
