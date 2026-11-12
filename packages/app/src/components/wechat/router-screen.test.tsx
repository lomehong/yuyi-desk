/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { YuyiProjectionRow } from "@/yuyi/api";
import { i18n } from "@/i18n/i18next";
import { RouterScreen } from "./router-screen";

const state = vi.hoisted(() => ({
  rows: [] as YuyiProjectionRow[],
  messages: [] as Array<{
    id: string;
    at: number;
    dir: "in" | "out";
    text: string;
    kind?: "system";
    taskId?: string;
  }>,
  sendChat: vi.fn(async () => ({ ok: true })),
  answerTask: vi.fn(async () => ({ ok: true })),
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => [
    { serverId: "host-1", connections: [{ type: "directTcp", endpoint: "localhost:6767" }] },
  ],
}));
vi.mock("@/yuyi/api", () => ({
  createYuyiClient: () => ({
    chats: {
      fetchChatHistory: async () => ({ peerKey: "router", messages: state.messages }),
      markChatRead: async () => undefined,
      sendChat: state.sendChat,
    },
  }),
}));
vi.mock("@/stores/wechat-data-store", () => ({
  useWeChatData: () => ({
    conversations: [
      { peer: { key: "router", title: "总管", kind: "task" }, lastAt: 1, lastText: "", unread: 0 },
    ],
    peers: [],
    status: null,
    eventRevision: 0,
  }),
}));
vi.mock("@/stores/wechat-task-store", () => ({
  useWeChatTasks: () => ({
    rows: state.rows,
    badges: null,
    loaded: true,
    error: null,
    refresh: vi.fn(),
  }),
  answerTaskOptimistic: state.answerTask,
}));
vi.mock("@/hooks/use-keyboard-action-handler", () => ({
  useKeyboardActionHandler: () => undefined,
}));
vi.mock("./agent-avatar", () => ({
  AgentAvatar: () => React.createElement("span"),
}));
vi.mock("@/components/ui/press-highlight", () => ({
  PressHighlight: ({
    children,
    onPress,
    accessibilityLabel,
    disabled,
  }: {
    children: React.ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) =>
    React.createElement(
      "button",
      { type: "button", onClick: onPress, "aria-label": accessibilityLabel, disabled },
      children,
    ),
}));
vi.mock("@/components/ui/text-input", () => ({
  EditingTextInput: React.forwardRef(
    (
      {
        initialValue,
        onChangeText,
        placeholder,
        accessibilityLabel,
      }: {
        initialValue?: string;
        onChangeText?: (value: string) => void;
        placeholder?: string;
        accessibilityLabel?: string;
      },
      ref: React.Ref<{ focus: () => void }>,
    ) => {
      React.useImperativeHandle(ref, () => ({ focus: () => undefined }));
      return React.createElement("input", {
        defaultValue: initialValue,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
          onChangeText?.(event.target.value),
        placeholder,
        "aria-label": accessibilityLabel ?? placeholder,
      });
    },
  ),
}));

function row(taskId: string, extra: Partial<YuyiProjectionRow> = {}): YuyiProjectionRow {
  return {
    taskId,
    seq: 1,
    stage: "working",
    createdAt: 1,
    threadKey: "router",
    title: `标题-${taskId}`,
    ...extra,
  };
}

describe("RouterScreen", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    state.rows = [];
    state.messages = [];
    state.sendChat.mockClear();
    state.answerTask.mockClear();
  });
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage("en");
  });

  it("renders dispatch cards and single-line report summaries with a view jump", async () => {
    state.rows = [
      row("t_1", {
        mandate: {
          strength: "explicit",
          scope: "修复登录",
          basis: "dispatch",
          routerReason: "登录相关规则命中",
        },
      }),
    ];
    state.messages = [
      { id: "m1", at: 1, dir: "out", text: "修复登录超时" },
      {
        id: "m2",
        at: 2,
        dir: "in",
        kind: "system",
        text: "t_1 就绪：登录超时已修复",
        taskId: "t_1",
      },
    ];
    const selectTask = vi.fn();
    render(<RouterScreen serverId="host-1" onSelectTask={selectTask} />);

    expect(await screen.findByText("修复登录超时")).toBeTruthy();
    expect(screen.getByText("标题-t_1")).toBeTruthy();
    expect(screen.getByText("登录相关规则命中")).toBeTruthy();
    expect(screen.getByText("t_1 就绪：登录超时已修复")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "查看" })[0]!);
    expect(selectTask).toHaveBeenCalledWith("t_1");
  });

  it("answers router-clarify option clicks through answerTask with the option action", async () => {
    state.rows = [
      row("t_clarify", {
        stage: "person/answer",
        pendingQuestion: {
          cause: "router-clarify",
          question: "交给谁处理？",
          askedAt: 1,
          options: [
            { label: "opencode", action: "dispatch:opencode" },
            { label: "取消", action: "cancel" },
          ],
        },
      }),
    ];
    render(<RouterScreen serverId="host-1" onSelectTask={vi.fn()} />);

    expect(await screen.findByText("交给谁处理？")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "opencode" }));
    expect(state.answerTask).toHaveBeenCalledWith(expect.anything(), "host-1", "t_clarify", {
      answer: "opencode",
      action: "dispatch:opencode",
    });
  });

  it("answers worker-question cards with free text", async () => {
    state.rows = [
      row("t_question", {
        stage: "person/answer",
        pendingQuestion: { cause: "worker-question", question: "用哪个数据库？", askedAt: 1 },
      }),
    ];
    render(<RouterScreen serverId="host-1" onSelectTask={vi.fn()} />);

    expect(await screen.findByText("用哪个数据库？")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("回答后执行者继续…"), {
      target: { value: "用 SQLite" },
    });
    fireEvent.click(screen.getByRole("button", { name: "回答" }));
    expect(state.answerTask).toHaveBeenCalledWith(expect.anything(), "host-1", "t_question", {
      answer: "用 SQLite",
    });
  });

  it("sends owner instructions to the router thread", async () => {
    render(<RouterScreen serverId="host-1" onSelectTask={vi.fn()} />);
    fireEvent.change(await screen.findByPlaceholderText("对总管下指令…"), {
      target: { value: "调研两库差异" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await vi.waitFor(() => {
      expect(state.sendChat).toHaveBeenCalledWith("router", "调研两库差异");
    });
  });
});
