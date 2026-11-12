import type { TurnOutcome } from "@qianji/protocol";

export type ReportKind = "ready" | "waiting" | "failed";

export interface NormalizedReport {
  kind: ReportKind;
  text: string;
  cause?: string;
  question?: string;
}

export function normalizeTurnOutcome(input: {
  outcome: TurnOutcome;
  replyText?: string;
  permissionQuestion?: string;
}): NormalizedReport {
  switch (input.outcome) {
    case "replied":
      return { kind: "ready", text: input.replyText ?? "" };
    case "completed-without-reply":
      return { kind: "ready", text: "" };
    case "waiting-permission":
      return {
        kind: "waiting",
        text: input.permissionQuestion ?? "",
        question: input.permissionQuestion,
      };
    case "failed":
      return { kind: "failed", text: "", cause: "run-failed" };
  }
}

export function normalizeRunStartTimeout(): NormalizedReport {
  return { kind: "failed", text: "", cause: "run-start-timeout" };
}

export type InjectionRetry = { retry: true; delayMs: number } | { retry: false };

const BASE_DELAY_MS = 2000;
const MAX_DELAY_MS = 60000;
const MAX_RETRY_ATTEMPTS = 3;

export function injectionBackoff(attempt: number): InjectionRetry {
  if (attempt < 1 || attempt > MAX_RETRY_ATTEMPTS) {
    return { retry: false };
  }
  const delayMs = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
  return { retry: true, delayMs };
}

export function normalizeInjectionExhausted(): NormalizedReport {
  return { kind: "failed", text: "", cause: "delivery" };
}

/**
 * v3 G5（§2 原则 1 / R6 硬限）：按词数截断（派单理由 ≤30 词、对外摘要 ≤100 词）。
 * 此前只有 prompt 声明、无代码截断；中文无空格分词时整段算一词，符合「摘要应短」的意图。
 */
export function truncateWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return text;
  return `${words.slice(0, maxWords).join(" ")}…`;
}
