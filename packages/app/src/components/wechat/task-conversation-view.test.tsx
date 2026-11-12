/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskConversationView } from "./task-conversation-view";
import { i18n } from "@/i18n/i18next";
import type { YuyiProjectionRow } from "@/yuyi/api";

vi.mock("@/components/ui/press-highlight", () => ({
  PressHighlight: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children: React.ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) =>
    React.createElement(
      "button",
      { type: "button", onClick: onPress, "aria-label": accessibilityLabel },
      children,
    ),
}));
vi.mock("@/components/ui/text-input", () => ({
  EditingTextInput: ({
    initialValue,
    onChangeText,
    placeholder,
    accessibilityLabel,
  }: {
    initialValue?: string;
    onChangeText?: (value: string) => void;
    placeholder?: string;
    accessibilityLabel?: string;
  }) =>
    React.createElement("input", {
      defaultValue: initialValue,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChangeText?.(event.target.value),
      placeholder,
      "aria-label": accessibilityLabel ?? placeholder,
    }),
}));
vi.mock("./result-card", () => ({
  ResultCard: ({ message }: { message: { text: string } }) =>
    React.createElement("div", null, message.text),
}));
vi.mock("./task-segment-list", () => ({
  TaskSegmentList: () => null,
}));
vi.mock("./agent-avatar", () => ({
  AgentAvatar: () => React.createElement("span", null, "avatar"),
}));
vi.mock("./stage-badge", () => ({
  StageBadge: ({ stage }: { stage: string }) => React.createElement("span", null, stage),
}));

function row(over: Partial<YuyiProjectionRow> = {}): YuyiProjectionRow {
  return {
    taskId: "t1",
    seq: 1,
    stage: "working",
    createdAt: 1,
    title: "修复登录",
    assignments: [{ workerId: "agent-a", replyTo: "m0", state: "running" }],
    ...over,
  };
}

function setup(
  overrides: {
    row?: YuyiProjectionRow | null;
    onAnswer?: (input: { answer: string; action?: string }) => Promise<unknown>;
    onFollowup?: (text: string) => Promise<unknown>;
    onReassign?: () => void;
    onCloseTask?: () => Promise<unknown>;
  } = {},
) {
  const props = {
    rootTaskId: "t1",
    title: "修复登录",
    row: overrides.row === undefined ? row() : overrides.row,
    task: undefined,
    messages: [],
    onAnswer:
      overrides.onAnswer ??
      vi.fn(async (_input: { answer: string; action?: string }) => ({ ok: true })),
    onFollowup: overrides.onFollowup ?? vi.fn(async (_text: string) => ({ ok: true })),
    onReassign: overrides.onReassign ?? vi.fn(),
    onCloseTask: overrides.onCloseTask ?? vi.fn(async () => ({ ok: true })),
    onOpenMember: vi.fn(),
  };
  render(<TaskConversationView {...props} />);
  return props;
}

describe("TaskConversationView (v3)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage("en");
  });

  it("sends a scope follow-up through the pipeline composer", () => {
    const props = setup();
    fireEvent.change(screen.getByPlaceholderText("追问该工单…"), {
      target: { value: "用 vitest" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(props.onFollowup).toHaveBeenCalledWith("用 vitest");
  });

  it("answers a worker question instead of sending a follow-up", () => {
    const props = setup({
      row: row({
        stage: "person/answer",
        pendingQuestion: { cause: "worker-question", question: "允许改 hub?", askedAt: 1 },
      }),
    });
    expect(screen.getByText("允许改 hub?")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("回答后执行者继续…"), {
      target: { value: "允许" },
    });
    fireEvent.click(screen.getByRole("button", { name: "回答" }));
    expect(props.onAnswer).toHaveBeenCalledWith({ answer: "允许" });
    expect(props.onFollowup).not.toHaveBeenCalled();
  });

  it("renders router-clarify options and answers with the chosen action", () => {
    const props = setup({
      row: row({
        stage: "person/answer",
        pendingQuestion: {
          cause: "router-clarify",
          question: "派给谁?",
          askedAt: 1,
          options: [{ label: "开发盒", action: "dispatch:w-dev" }],
        },
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "开发盒" }));
    expect(props.onAnswer).toHaveBeenCalledWith({ answer: "开发盒", action: "dispatch:w-dev" });
  });

  it("hides the composer and lifecycle actions for a closed ticket", () => {
    setup({ row: row({ stage: "closed", closedAt: 2 }) });
    expect(screen.queryByPlaceholderText("追问该工单…")).toBeNull();
    expect(screen.queryByRole("button", { name: "改派" })).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭工单" })).toBeNull();
  });

  it("exposes reassign and close actions on an open ticket", () => {
    const props = setup();
    fireEvent.click(screen.getByRole("button", { name: "改派" }));
    expect(props.onReassign).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭工单" }));
    expect(props.onCloseTask).toHaveBeenCalled();
  });
});
