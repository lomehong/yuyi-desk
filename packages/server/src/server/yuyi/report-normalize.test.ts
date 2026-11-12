import { describe, expect, test } from "vitest";
import {
  injectionBackoff,
  normalizeInjectionExhausted,
  normalizeRunStartTimeout,
  normalizeTurnOutcome,
} from "./report-normalize.js";

describe("normalizeTurnOutcome", () => {
  test("maps replied to a ready report carrying the reply text", () => {
    const report = normalizeTurnOutcome({ outcome: "replied", replyText: "已修复登录超时" });
    expect(report).toEqual({ kind: "ready", text: "已修复登录超时" });
  });

  test("defaults the ready text to empty when replyText is absent", () => {
    const report = normalizeTurnOutcome({ outcome: "replied" });
    expect(report).toEqual({ kind: "ready", text: "" });
  });

  test("maps completed-without-reply to a ready report with empty text", () => {
    const report = normalizeTurnOutcome({ outcome: "completed-without-reply" });
    expect(report).toEqual({ kind: "ready", text: "" });
  });

  test("maps waiting-permission to a waiting report carrying the question", () => {
    const question = "是否允许执行 npm install？";
    const report = normalizeTurnOutcome({
      outcome: "waiting-permission",
      permissionQuestion: question,
    });
    expect(report).toEqual({ kind: "waiting", text: question, question });
  });

  test("defaults the waiting text to empty when the question is absent", () => {
    const report = normalizeTurnOutcome({ outcome: "waiting-permission" });
    expect(report).toEqual({ kind: "waiting", text: "" });
    expect(report.question).toBeUndefined();
  });

  test("maps failed to a failed report with the run-failed cause", () => {
    const report = normalizeTurnOutcome({ outcome: "failed" });
    expect(report).toEqual({ kind: "failed", text: "", cause: "run-failed" });
  });
});

describe("normalizeRunStartTimeout", () => {
  test("reports a failed hold caused by run-start-timeout", () => {
    expect(normalizeRunStartTimeout()).toEqual({
      kind: "failed",
      text: "",
      cause: "run-start-timeout",
    });
  });
});

describe("normalizeInjectionExhausted", () => {
  test("reports a failed hold caused by delivery after retries exhaust", () => {
    expect(normalizeInjectionExhausted()).toEqual({ kind: "failed", text: "", cause: "delivery" });
  });
});

describe("injectionBackoff", () => {
  test("retries attempt 1 after 2000ms", () => {
    expect(injectionBackoff(1)).toEqual({ retry: true, delayMs: 2000 });
  });

  test("retries attempt 2 after 4000ms", () => {
    expect(injectionBackoff(2)).toEqual({ retry: true, delayMs: 4000 });
  });

  test("retries attempt 3 after 8000ms", () => {
    expect(injectionBackoff(3)).toEqual({ retry: true, delayMs: 8000 });
  });

  test("refuses retry once attempts exceed three", () => {
    expect(injectionBackoff(4)).toEqual({ retry: false });
    expect(injectionBackoff(10)).toEqual({ retry: false });
  });

  test("refuses retry before the first attempt", () => {
    expect(injectionBackoff(0)).toEqual({ retry: false });
  });

  test("caps every retry delay at the 60s ceiling", () => {
    for (const attempt of [1, 2, 3]) {
      const decision = injectionBackoff(attempt);
      expect(decision.retry && decision.delayMs <= 60000).toBe(true);
    }
  });
});
