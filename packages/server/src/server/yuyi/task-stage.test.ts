import { describe, expect, test } from "vitest";
import { A2A_TASK_STATES } from "@qianji/protocol";
import type { A2ATaskState } from "@qianji/protocol";
import { canTransition, deriveStage, stageToCoreWrite } from "./task-stage.js";
import type { StageFacts, TicketStage } from "./task-stage.js";

const ALL_STAGES: TicketStage[] = [
  "person/answer",
  "person/review",
  "failed",
  "person/blocked",
  "queued",
  "idle",
  "working",
  "closed",
];

const TERMINAL_STATES: A2ATaskState[] = ["completed", "failed", "canceled", "rejected"];

function baseFacts(overrides: Partial<StageFacts> = {}): StageFacts {
  return {
    closed: false,
    approvalPending: false,
    approvalExpired: false,
    deliveryRetriesExhausted: false,
    ownerMessageSinceReport: false,
    allWorkersOffline: false,
    dispatched: false,
    hasFreeSlot: true,
    assignmentEnded: false,
    ...overrides,
  };
}

describe("deriveStage", () => {
  test("closed ticket exports closed even with a pending question", () => {
    const facts = baseFacts({ closed: true, pendingQuestion: {} });
    expect(deriveStage(facts, 1000)).toBe("closed");
  });

  test("unanswered unexpired pending question exports person/answer", () => {
    const facts = baseFacts({ pendingQuestion: { expiresAt: 2000 } });
    expect(deriveStage(facts, 1000)).toBe("person/answer");
  });

  test("pending question without expiry exports person/answer", () => {
    const facts = baseFacts({ pendingQuestion: {} });
    expect(deriveStage(facts, 1000)).toBe("person/answer");
  });

  test("pending approval exports person/review", () => {
    const facts = baseFacts({ approvalPending: true });
    expect(deriveStage(facts, 1000)).toBe("person/review");
  });

  test("latest report failed exports failed", () => {
    const facts = baseFacts({ latestReport: "failed" });
    expect(deriveStage(facts, 1000)).toBe("failed");
  });

  test("delivery retries exhausted exports failed", () => {
    const facts = baseFacts({ deliveryRetriesExhausted: true });
    expect(deriveStage(facts, 1000)).toBe("failed");
  });

  test("expired approval exports failed", () => {
    const facts = baseFacts({ approvalExpired: true });
    expect(deriveStage(facts, 1000)).toBe("failed");
  });

  test("all workers offline exports person/blocked", () => {
    const facts = baseFacts({ allWorkersOffline: true });
    expect(deriveStage(facts, 1000)).toBe("person/blocked");
  });

  test("dispatched without free slot exports queued", () => {
    const facts = baseFacts({ dispatched: true, hasFreeSlot: false });
    expect(deriveStage(facts, 1000)).toBe("queued");
  });

  test("ended assignment exports idle", () => {
    const facts = baseFacts({ assignmentEnded: true, latestReport: "ready" });
    expect(deriveStage(facts, 1000)).toBe("idle");
  });

  test("active assignment falls back to working", () => {
    const facts = baseFacts({ dispatched: true, latestReport: "waiting" });
    expect(deriveStage(facts, 1000)).toBe("working");
  });

  test("question wins over approval when both present", () => {
    const facts = baseFacts({ pendingQuestion: {}, approvalPending: true });
    expect(deriveStage(facts, 1000)).toBe("person/answer");
  });

  test("question wins over failed report", () => {
    const facts = baseFacts({ pendingQuestion: {}, latestReport: "failed" });
    expect(deriveStage(facts, 1000)).toBe("person/answer");
  });

  test("approval wins over failed report", () => {
    const facts = baseFacts({ approvalPending: true, latestReport: "failed" });
    expect(deriveStage(facts, 1000)).toBe("person/review");
  });

  test("failed wins over all workers offline", () => {
    const facts = baseFacts({ latestReport: "failed", allWorkersOffline: true });
    expect(deriveStage(facts, 1000)).toBe("failed");
  });

  test("blocked wins over queued", () => {
    const facts = baseFacts({ allWorkersOffline: true, dispatched: true, hasFreeSlot: false });
    expect(deriveStage(facts, 1000)).toBe("person/blocked");
  });

  test("expired question does not hit answer and settles to idle", () => {
    const facts = baseFacts({ pendingQuestion: { expiresAt: 1000 }, assignmentEnded: true });
    expect(deriveStage(facts, 1000)).toBe("idle");
  });

  test("question expiring after now still hits answer", () => {
    const facts = baseFacts({ pendingQuestion: { expiresAt: 1001 } });
    expect(deriveStage(facts, 1000)).toBe("person/answer");
  });

  test("answered question does not hit answer", () => {
    const facts = baseFacts({
      pendingQuestion: { answeredAt: 500, expiresAt: 2000 },
      assignmentEnded: true,
    });
    expect(deriveStage(facts, 1000)).toBe("idle");
  });

  test("owner message since report releases failed hold back to working", () => {
    const facts = baseFacts({ latestReport: "failed", ownerMessageSinceReport: true });
    expect(deriveStage(facts, 1000)).toBe("working");
  });

  test("owner message releases approval-expired hold and falls through to idle", () => {
    const facts = baseFacts({
      approvalExpired: true,
      ownerMessageSinceReport: true,
      assignmentEnded: true,
    });
    expect(deriveStage(facts, 1000)).toBe("idle");
  });

  test("no free slot without dispatch does not export queued", () => {
    const facts = baseFacts({ dispatched: false, hasFreeSlot: false });
    expect(deriveStage(facts, 1000)).toBe("working");
  });
});

describe("stageToCoreWrite", () => {
  test("working maps to working without phase", () => {
    expect(stageToCoreWrite("working")).toEqual({ status: "working" });
  });

  test("working during injection retry carries phase delivering", () => {
    expect(stageToCoreWrite("working", { delivering: true })).toEqual({
      status: "working",
      phase: "delivering",
    });
  });

  test("stalled working carries phase stalled", () => {
    expect(stageToCoreWrite("working", { stalled: true })).toEqual({
      status: "working",
      phase: "stalled",
    });
  });

  test("queued maps to working with phase queued", () => {
    expect(stageToCoreWrite("queued")).toEqual({ status: "working", phase: "queued" });
  });

  test("person/answer maps to input-required with phase answer", () => {
    expect(stageToCoreWrite("person/answer")).toEqual({
      status: "input-required",
      phase: "answer",
    });
  });

  test("person/review maps to auth-required without phase", () => {
    expect(stageToCoreWrite("person/review")).toEqual({ status: "auth-required" });
  });

  test("failed records cause in phase value", () => {
    expect(stageToCoreWrite("failed", { cause: "report" })).toEqual({
      status: "input-required",
      phase: "failed:report",
    });
  });

  test("failed without cause uses plain failed phase", () => {
    expect(stageToCoreWrite("failed")).toEqual({ status: "input-required", phase: "failed" });
  });

  test("person/blocked maps to input-required with phase blocked", () => {
    expect(stageToCoreWrite("person/blocked")).toEqual({
      status: "input-required",
      phase: "blocked",
    });
  });

  test("idle maps to input-required with phase idle", () => {
    expect(stageToCoreWrite("idle")).toEqual({ status: "input-required", phase: "idle" });
  });

  test("closed from idle maps to completed", () => {
    expect(stageToCoreWrite("closed", { fromStage: "idle" })).toEqual({ status: "completed" });
  });

  test("closed from active stage maps to canceled", () => {
    expect(stageToCoreWrite("closed", { fromStage: "working" })).toEqual({ status: "canceled" });
  });

  test("closed without fromStage maps to canceled", () => {
    expect(stageToCoreWrite("closed")).toEqual({ status: "canceled" });
  });

  test("every mapped status is a member of the A2A enum", () => {
    for (const stage of ALL_STAGES) {
      const write = stageToCoreWrite(stage);
      expect(A2A_TASK_STATES.includes(write.status)).toBe(true);
    }
  });

  test("live stages never write A2A terminal states", () => {
    for (const stage of ALL_STAGES) {
      if (stage === "closed") {
        continue;
      }
      const write = stageToCoreWrite(stage);
      expect(TERMINAL_STATES.includes(write.status)).toBe(false);
    }
  });
});

describe("canTransition", () => {
  test("closed is terminal and rejects every target including closed", () => {
    for (const to of ALL_STAGES) {
      expect(canTransition("closed", to)).toBe(false);
    }
  });

  test("every live stage can transition to closed", () => {
    for (const from of ALL_STAGES) {
      if (from === "closed") {
        continue;
      }
      expect(canTransition(from, "closed")).toBe(true);
    }
  });

  test("all live stages interconnect for retry, wake and unblock", () => {
    for (const from of ALL_STAGES) {
      for (const to of ALL_STAGES) {
        if (from === "closed" || to === "closed") {
          continue;
        }
        expect(canTransition(from, to)).toBe(true);
      }
    }
  });
});
