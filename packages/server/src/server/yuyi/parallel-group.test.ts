import { describe, expect, test } from "vitest";
import { aggregateParentStage, shouldEmitSummary } from "./parallel-group.js";

describe("aggregateParentStage", () => {
  test("surfaces person stages first (attention economics)", () => {
    expect(aggregateParentStage([{ stage: "working" }, { stage: "person/answer" }])).toBe(
      "person/answer",
    );
    expect(aggregateParentStage([{ stage: "failed" }, { stage: "person/review" }])).toBe(
      "person/review",
    );
  });

  test("failed tops over working/queued", () => {
    expect(aggregateParentStage([{ stage: "working" }, { stage: "failed" }])).toBe("failed");
    expect(aggregateParentStage([{ stage: "queued" }, { stage: "person/blocked" }])).toBe(
      "person/blocked",
    );
  });

  test("all idle or closed yields idle; otherwise working", () => {
    expect(aggregateParentStage([{ stage: "idle" }, { stage: "closed" }])).toBe("idle");
    expect(aggregateParentStage([{ stage: "idle" }, { stage: "working" }])).toBe("working");
    expect(aggregateParentStage([])).toBe("idle");
  });
});

describe("shouldEmitSummary", () => {
  test("emits only when all children left working/queued and none needs a person", () => {
    expect(shouldEmitSummary([{ stage: "idle" }, { stage: "idle" }])).toBe(true);
    expect(shouldEmitSummary([{ stage: "idle" }, { stage: "failed" }])).toBe(true);
    expect(shouldEmitSummary([{ stage: "working" }, { stage: "idle" }])).toBe(false);
    expect(shouldEmitSummary([{ stage: "queued" }, { stage: "idle" }])).toBe(false);
    expect(shouldEmitSummary([{ stage: "person/answer" }, { stage: "idle" }])).toBe(false);
    expect(shouldEmitSummary([])).toBe(false);
  });
});
