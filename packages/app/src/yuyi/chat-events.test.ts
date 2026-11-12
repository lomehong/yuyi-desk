import { describe, expect, it } from "vitest";
import { parseChatStreamEvent, streamChatEvents } from "./chat-events";

function stream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function response(body: ReadableStream<Uint8Array> | null, status = 200): Response {
  return { status, body } as Response;
}

describe("streamChatEvents", () => {
  it("parses multiple events across chunk boundaries with bearer authentication", async () => {
    const encoder = new TextEncoder();
    const events: unknown[] = [];
    let seenAuthorization = "";
    await streamChatEvents({
      origin: "http://localhost",
      bearer: "secret",
      onEvent: (event) => events.push(event),
      fetchImpl: async (_input, init) => {
        seenAuthorization = String(
          init?.headers && (init.headers as Record<string, string>).Authorization,
        );
        const body = stream([
          encoder.encode('event: append\ndata: {"kind":"append","peerKey":"agent:'),
          encoder.encode('one"}\n\nevent: read\ndata: {"kind":"read","peerKey":"agent:two"}\n\n'),
        ]);
        return response(body);
      },
    });

    expect(events).toEqual([
      { kind: "append", peerKey: "agent:one" },
      { kind: "read", peerKey: "agent:two" },
    ]);
    expect(seenAuthorization).toBe("Bearer secret");
  });

  it("rejects a non-200 response so the caller can retain polling and retry", async () => {
    await expect(
      streamChatEvents({
        origin: "http://localhost",
        bearer: null,
        onEvent: () => undefined,
        fetchImpl: async () => response(null, 503),
      }),
    ).rejects.toThrow("503");
  });

  it("passes abort signal to fetch and closes the reader without emitting a final partial event", async () => {
    const controller = new AbortController();
    const events: unknown[] = [];
    let seenSignal: AbortSignal | undefined;
    await streamChatEvents({
      origin: "http://localhost",
      bearer: null,
      signal: controller.signal,
      onEvent: (event) => events.push(event),
      fetchImpl: async (_input, init) => {
        seenSignal = init?.signal ?? undefined;
        controller.abort();
        return response(stream([new TextEncoder().encode('data: {"kind":"read"}\n')]));
      },
    });

    expect(seenSignal).toBe(controller.signal);
    expect(events).toEqual([]);
  });
});

describe("task event whitelist (v3 §5.3)", () => {
  it("accepts task events without peerKey and requires taskId/stage/seq", () => {
    expect(parseChatStreamEvent({ kind: "task", taskId: "t_1", stage: "working", seq: 3 })).toEqual(
      {
        kind: "task",
        taskId: "t_1",
        stage: "working",
        seq: 3,
      },
    );
    expect(parseChatStreamEvent({ kind: "task", taskId: "t_1", stage: "working" })).toBeNull();
    expect(parseChatStreamEvent({ kind: "task", taskId: "t_1", seq: 3 })).toBeNull();
    expect(parseChatStreamEvent({ kind: "task", stage: "idle", seq: 1 })).toBeNull();
    expect(
      parseChatStreamEvent({ kind: "task", taskId: "t", stage: "idle", seq: Number.NaN }),
    ).toBeNull();
  });

  it("still requires peerKey on chat kinds and rejects unknown kinds", () => {
    expect(parseChatStreamEvent({ kind: "append", peerKey: "a:b" })).toEqual({
      kind: "append",
      peerKey: "a:b",
    });
    expect(parseChatStreamEvent({ kind: "append" })).toBeNull();
    expect(
      parseChatStreamEvent({ kind: "progress", peerKey: "a:b" } as unknown as Parameters<
        typeof parseChatStreamEvent
      >[0]),
    ).toBeNull();
    expect(
      parseChatStreamEvent({ kind: "task", peerKey: "a:b" } as unknown as Parameters<
        typeof parseChatStreamEvent
      >[0]),
    ).toBeNull();
  });

  it("routes task frames to onTaskEvent only, never to the chat callback", async () => {
    const encoder = new TextEncoder();
    const chatEvents: unknown[] = [];
    const taskEvents: unknown[] = [];
    await streamChatEvents({
      origin: "http://localhost",
      bearer: null,
      onEvent: (event) => chatEvents.push(event),
      onTaskEvent: (event) => taskEvents.push(event),
      fetchImpl: async () =>
        response(
          stream([
            encoder.encode(
              'event: task\ndata: {"kind":"task","taskId":"t_1","stage":"person/answer","seq":7}\n\n' +
                'event: append\ndata: {"kind":"append","peerKey":"router"}\n\n' +
                'data: {"kind":"task","taskId":"t_bad"}\n\n',
            ),
          ]),
        ),
    });

    expect(taskEvents).toEqual([{ kind: "task", taskId: "t_1", stage: "person/answer", seq: 7 }]);
    expect(chatEvents).toEqual([{ kind: "append", peerKey: "router" }]);
  });

  it("drops task frames when no task callback is registered", async () => {
    const chatEvents: unknown[] = [];
    await streamChatEvents({
      origin: "http://localhost",
      bearer: null,
      onEvent: (event) => chatEvents.push(event),
      fetchImpl: async () =>
        response(
          stream([
            new TextEncoder().encode(
              'data: {"kind":"task","taskId":"t","stage":"idle","seq":1}\n\n',
            ),
          ]),
        ),
    });
    expect(chatEvents).toEqual([]);
  });
});
