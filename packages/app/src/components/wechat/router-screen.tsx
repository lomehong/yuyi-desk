import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { ScrollView, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import { useHosts } from "@/runtime/host-runtime";
import { createYuyiClient, type YuyiChatMessage, type YuyiProjectionRow } from "@/yuyi/api";
import { useWeChatData } from "@/stores/wechat-data-store";
import { useWeChatTasks } from "@/stores/wechat-task-store";
import { answerTaskOptimistic } from "@/stores/wechat-task-store";
import { draftStore } from "@/stores/wechat-draft-store";
import { selectionKey } from "@/stores/wechat-mode-store";
import { useTopLevelMode } from "@/stores/wechat-mode-store";
import { AgentAvatar } from "./agent-avatar";
import { splitUnreadMessages } from "./chat-navigation";
import { buildRouterCards, type RouterCard } from "./router-screen-model";
import { StageBadge, stageToneBar, stageToneDot } from "./stage-badge";
import { stageBadgeTone } from "./wechat-model";

interface CursorTarget {
  key: string;
  activate: () => void;
}

export function RouterScreen({
  serverId,
  onSelectTask,
}: {
  serverId: string;
  onSelectTask: (taskId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const hosts = useHosts();
  const host = hosts.find((item) => item.serverId === serverId) ?? hosts[0];
  const client = useMemo(() => (host ? createYuyiClient(host) : null), [host]);
  const mode = useTopLevelMode();
  const { conversations, peers, status, eventRevision } = useWeChatData(serverId);
  const { rows } = useWeChatTasks(serverId);
  const [messages, setMessages] = useState<YuyiChatMessage[]>([]);
  // v3 §6.0：草稿键统一走 selectionKey（此前硬编码 "router"）
  const routerKey = selectionKey({ kind: "router" });
  const [text, setText] = useState(() => draftStore.get(routerKey));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cursorKey, setCursorKey] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const answerInputs = useRef(new Map<string, EditingTextInputHandle>());
  const unreadAtOpen = useRef(
    conversations.find((conversation) => conversation.peer.key === "router")?.unread ?? 0,
  );
  const cards = useMemo(() => buildRouterCards(rows), [rows]);
  const workers = useMemo(() => {
    const ids = new Set<string>();
    for (const binding of status?.bindings ?? []) {
      if (binding.agentId) ids.add(binding.agentId);
    }
    for (const peer of peers ?? []) {
      if (peer.agentId) ids.add(peer.agentId);
    }
    return [...ids];
  }, [peers, status]);
  const { read, unread } = useMemo(
    () => splitUnreadMessages(messages, unreadAtOpen.current),
    [messages],
  );

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    void client.chats
      .fetchChatHistory("router")
      .then((result) => {
        if (!cancelled) setMessages(result.messages);
      })
      .catch(() => undefined);
    void client.chats.markChatRead("router").catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, eventRevision]);

  const changeText = useCallback(
    (next: string) => {
      setText(next);
      draftStore.set(routerKey, next);
    },
    [routerKey],
  );

  const send = useCallback(async () => {
    const trimmed = text.trim();
    if (!trimmed || !client || sending) return;
    setSending(true);
    setError(null);
    try {
      const ack = await client.chats.sendChat("router", trimmed);
      if (ack.ok) {
        setText("");
        draftStore.clear(routerKey);
      } else {
        setError(ack.detail ?? "send failed");
      }
    } catch (sendError) {
      setError(String(sendError));
    } finally {
      setSending(false);
    }
  }, [client, routerKey, sending, text]);

  const answer = useCallback(
    (taskId: string, input: { answer: string; action?: string }) => {
      if (!client) return Promise.resolve({ ok: false, error: "no http origin" });
      return answerTaskOptimistic(client, host?.serverId ?? "", taskId, input);
    },
    [client, host?.serverId],
  );

  const toggleGroup = useCallback((groupKey: string) => {
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }, []);

  const targets = useMemo<CursorTarget[]>(() => {
    const list: CursorTarget[] = [];
    for (const card of cards) {
      if (card.type === "question") {
        const options = card.row.pendingQuestion?.options ?? [];
        if (card.row.pendingQuestion?.cause === "router-clarify" && options.length > 0) {
          options.forEach((option, index) => {
            list.push({
              key: `option:${card.row.taskId}:${index}`,
              activate: () => {
                void answer(card.row.taskId, { answer: option.label, action: option.action });
              },
            });
          });
        } else {
          const taskId = card.row.taskId;
          list.push({
            key: `answer:${taskId}`,
            activate: () => answerInputs.current.get(taskId)?.focus(),
          });
        }
      } else if (card.type === "group") {
        list.push({ key: `group:${card.groupKey}`, activate: () => toggleGroup(card.groupKey) });
      } else {
        const taskId = card.row.taskId;
        list.push({ key: `dispatch:${taskId}`, activate: () => onSelectTask(taskId) });
      }
    }
    return list;
  }, [answer, cards, onSelectTask, toggleGroup]);

  const moveCursor = useCallback(
    (delta: 1 | -1) => {
      if (targets.length === 0) return false;
      setCursorKey((current) => {
        const index = targets.findIndex((target) => target.key === current);
        if (index < 0) return delta > 0 ? targets[0]!.key : targets[targets.length - 1]!.key;
        return targets[(index + delta + targets.length) % targets.length]!.key;
      });
      return true;
    },
    [targets],
  );

  useKeyboardActionHandler({
    handlerId: "router-screen",
    actions: ["wechat.question.next", "wechat.question.prev", "wechat.conv.open"],
    enabled: mode === "wechat",
    priority: 150,
    handle: (action) => {
      if (action.id === "wechat.question.next") return moveCursor(1);
      if (action.id === "wechat.question.prev") return moveCursor(-1);
      if (action.id === "wechat.conv.open") {
        const target = targets.find((item) => item.key === cursorKey);
        if (!target) return false;
        target.activate();
        return true;
      }
      return false;
    },
  });

  const registerAnswerInput = useCallback(
    (taskId: string, handle: EditingTextInputHandle | null) => {
      if (handle) answerInputs.current.set(taskId, handle);
      else answerInputs.current.delete(taskId);
    },
    [],
  );

  const renderMessage = useCallback(
    (message: YuyiChatMessage) => {
      if (message.kind === "system") {
        const row = message.taskId
          ? rows.find((item) => item.taskId === message.taskId)
          : undefined;
        const tone = row ? stageBadgeTone(row.stage) : "surface";
        return (
          <View key={message.id} style={styles.reportLine}>
            <View style={[styles.reportDot, stageToneDot[tone]]} />
            <Text style={styles.reportText} numberOfLines={1}>
              {message.text}
            </Text>
            {message.taskId ? (
              <ReportViewButton taskId={message.taskId} onSelectTask={onSelectTask} />
            ) : null}
          </View>
        );
      }
      return (
        <View
          key={message.id}
          style={[styles.bubble, message.dir === "out" ? styles.bubbleOut : styles.bubbleIn]}
        >
          <Text style={styles.bubbleText}>{message.text}</Text>
        </View>
      );
    },
    [onSelectTask, rows],
  );

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <AgentAvatar kind="owner" size={28} />
        <Text style={styles.headerTitle}>{t("wechat.router")}</Text>
      </View>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
        {messages.length === 0 && cards.length === 0 ? (
          <Text style={styles.empty}>{t("wechat.routerEmpty")}</Text>
        ) : null}
        {read.map(renderMessage)}
        {unread.length > 0 ? (
          <View style={styles.unreadDivider}>
            <View style={styles.unreadLine} />
            <Text style={styles.unreadLabel}>{t("wechat.unreadDivider")}</Text>
            <View style={styles.unreadLine} />
          </View>
        ) : null}
        {unread.map(renderMessage)}
        {cards.map((card) => (
          <RouterCardView
            key={card.type === "group" ? `group:${card.groupKey}` : card.row.taskId}
            card={card}
            cursorKey={cursorKey}
            expanded={card.type === "group" && expandedGroups.has(card.groupKey)}
            workers={workers}
            onAnswer={answer}
            onSelectTask={onSelectTask}
            onToggleGroup={toggleGroup}
            registerAnswerInput={registerAnswerInput}
          />
        ))}
      </ScrollView>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <View style={styles.composer}>
        <EditingTextInput
          style={styles.input}
          initialValue={text}
          onChangeText={changeText}
          placeholder={t("wechat.routerPlaceholder")}
          accessibilityLabel={t("wechat.routerPlaceholder")}
          onSubmitEditing={send}
        />
        <PressHighlight
          style={[styles.sendButton, (!text.trim() || sending) && styles.sendDisabled]}
          onPress={send}
          disabled={!text.trim() || sending}
          accessibilityRole="button"
          accessibilityLabel={t("wechat.sendFollowUp")}
        >
          <Text style={styles.sendText}>
            {sending ? t("agentChat.msg.sending") : t("wechat.sendFollowUp")}
          </Text>
        </PressHighlight>
      </View>
    </View>
  );
}

function ReportViewButton({
  taskId,
  onSelectTask,
}: {
  taskId: string;
  onSelectTask: (taskId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onSelectTask(taskId), [onSelectTask, taskId]);
  return (
    <PressHighlight onPress={handlePress} accessibilityRole="button">
      <Text style={styles.reportView}>{t("wechat.view")}</Text>
    </PressHighlight>
  );
}

function RouterCardView({
  card,
  cursorKey,
  expanded,
  workers,
  onAnswer,
  onSelectTask,
  onToggleGroup,
  registerAnswerInput,
}: {
  card: RouterCard;
  cursorKey: string | null;
  expanded: boolean;
  workers: string[];
  onAnswer: (taskId: string, input: { answer: string; action?: string }) => Promise<unknown>;
  onSelectTask: (taskId: string) => void;
  onToggleGroup: (groupKey: string) => void;
  registerAnswerInput: (taskId: string, handle: EditingTextInputHandle | null) => void;
}): ReactElement {
  const stage = card.type === "group" ? card.stage : card.row.stage;
  const tone = stageBadgeTone(stage);
  return (
    <View style={[styles.card, stageToneBar[tone]]}>
      {card.type === "question" ? (
        <QuestionCardBody
          row={card.row}
          cursorKey={cursorKey}
          workers={workers}
          onAnswer={onAnswer}
          registerAnswerInput={registerAnswerInput}
        />
      ) : card.type === "group" ? (
        <GroupCardBody
          card={card}
          expanded={expanded}
          highlighted={cursorKey === `group:${card.groupKey}`}
          onSelectTask={onSelectTask}
          onToggleGroup={onToggleGroup}
        />
      ) : (
        <DispatchCardBody
          row={card.row}
          highlighted={cursorKey === `dispatch:${card.row.taskId}`}
          onSelectTask={onSelectTask}
        />
      )}
    </View>
  );
}

function DispatchCardBody({
  row,
  highlighted,
  onSelectTask,
}: {
  row: YuyiProjectionRow;
  highlighted: boolean;
  onSelectTask: (taskId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onSelectTask(row.taskId), [onSelectTask, row.taskId]);
  const worker =
    row.assignments?.find((assignment) => assignment.state !== "ended")?.workerId ??
    row.assignments?.[0]?.workerId;
  return (
    <View style={[styles.cardBody, highlighted && styles.cardHighlighted]}>
      <View style={styles.cardTop}>
        <Text style={styles.cardKind}>{t("wechat.dispatchCard")}</Text>
        <StageBadge stage={row.stage} />
      </View>
      <Text style={styles.cardTitle} numberOfLines={1}>
        {row.title ?? row.taskId}
      </Text>
      {row.mandate?.routerReason ? (
        <Text style={styles.cardReason} numberOfLines={2}>
          {row.mandate.routerReason}
        </Text>
      ) : null}
      <View style={styles.cardFooter}>
        {worker ? <Text style={styles.cardWorker}>{worker}</Text> : null}
        <PressHighlight onPress={handlePress} accessibilityRole="button">
          <Text style={styles.reportView}>{t("wechat.view")}</Text>
        </PressHighlight>
      </View>
    </View>
  );
}

function GroupCardBody({
  card,
  expanded,
  highlighted,
  onSelectTask,
  onToggleGroup,
}: {
  card: Extract<RouterCard, { type: "group" }>;
  expanded: boolean;
  highlighted: boolean;
  onSelectTask: (taskId: string) => void;
  onToggleGroup: (groupKey: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const handleToggle = useCallback(
    () => onToggleGroup(card.groupKey),
    [card.groupKey, onToggleGroup],
  );
  return (
    <View style={[styles.cardBody, highlighted && styles.cardHighlighted]}>
      <PressHighlight onPress={handleToggle} accessibilityRole="button">
        <View style={styles.cardTop}>
          <Text style={styles.cardKind}>
            {t("wechat.groupCard")} · {t("wechat.groupWorkers", { count: card.rows.length })}
          </Text>
          <StageBadge stage={card.stage} />
        </View>
      </PressHighlight>
      {expanded
        ? card.rows.map((row) => (
            <GroupChildRow key={row.taskId} row={row} onSelectTask={onSelectTask} />
          ))
        : null}
    </View>
  );
}

function GroupChildRow({
  row,
  onSelectTask,
}: {
  row: YuyiProjectionRow;
  onSelectTask: (taskId: string) => void;
}): ReactElement {
  const handlePress = useCallback(() => onSelectTask(row.taskId), [onSelectTask, row.taskId]);
  return (
    <PressHighlight onPress={handlePress} accessibilityRole="button" style={styles.groupChild}>
      <StageBadge stage={row.stage} />
      <Text style={styles.groupChildTitle} numberOfLines={1}>
        {row.title ?? row.taskId}
      </Text>
    </PressHighlight>
  );
}

function QuestionCardBody({
  row,
  cursorKey,
  workers,
  onAnswer,
  registerAnswerInput,
}: {
  row: YuyiProjectionRow;
  cursorKey: string | null;
  workers: string[];
  onAnswer: (taskId: string, input: { answer: string; action?: string }) => Promise<unknown>;
  registerAnswerInput: (taskId: string, handle: EditingTextInputHandle | null) => void;
}): ReactElement {
  const { t } = useTranslation();
  const question = row.pendingQuestion;
  const [answerText, setAnswerText] = useState("");
  const [manual, setManual] = useState(false);
  const inputRef = useRef<EditingTextInputHandle | null>(null);
  const setInputRef = useCallback(
    (handle: EditingTextInputHandle | null) => {
      inputRef.current = handle;
      registerAnswerInput(row.taskId, handle);
    },
    [registerAnswerInput, row.taskId],
  );
  const submitText = useCallback(() => {
    const trimmed = answerText.trim();
    if (!trimmed) return;
    // clarify 拒绝纯文本回答（须 dispatch:<workerId>）：文本先匹配 Worker，命中即派单；未命中展开手动按钮
    if (question?.cause === "router-clarify") {
      const lowered = trimmed.toLowerCase();
      const hits = workers.filter(
        (id) => id.toLowerCase() === lowered || id.toLowerCase().startsWith(lowered),
      );
      setAnswerText("");
      if (hits.length === 1) {
        void onAnswer(row.taskId, { answer: hits[0]!, action: `dispatch:${hits[0]}` });
        return;
      }
      setManual(true);
      return;
    }
    void onAnswer(row.taskId, { answer: trimmed });
    setAnswerText("");
  }, [answerText, onAnswer, row.taskId, question?.cause, workers]);
  const toggleManual = useCallback(() => setManual((value) => !value), []);
  if (!question || question.answeredAt) return <View />;
  const clarify = question.cause === "router-clarify";
  const options = question.options ?? [];
  return (
    <View style={styles.cardBody}>
      <View style={styles.cardTop}>
        <Text style={styles.cardKind}>{t("wechat.questionCard")}</Text>
        <StageBadge stage={row.stage} />
      </View>
      <Text style={styles.cardTitle}>{question.question}</Text>
      {clarify && options.length > 0 ? (
        <View style={styles.options}>
          {options.map((option, index) => (
            <ClarifyOption
              key={option.action}
              taskId={row.taskId}
              label={option.label}
              action={option.action}
              highlighted={cursorKey === `option:${row.taskId}:${index}`}
              onAnswer={onAnswer}
            />
          ))}
          <PressHighlight onPress={toggleManual} accessibilityRole="button">
            <Text style={styles.reportView}>{t("wechat.clarifyManual")}</Text>
          </PressHighlight>
          {manual ? (
            <View style={styles.options}>
              {workers.map((workerId) => (
                <ManualWorkerOption
                  key={workerId}
                  taskId={row.taskId}
                  workerId={workerId}
                  onAnswer={onAnswer}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : (
        <View style={styles.answerRow}>
          <EditingTextInput
            ref={setInputRef}
            style={styles.answerInput}
            initialValue={answerText}
            onChangeText={setAnswerText}
            placeholder={t("wechat.answerPlaceholder")}
            accessibilityLabel={t("wechat.answerPlaceholder")}
            onSubmitEditing={submitText}
          />
          <PressHighlight
            onPress={submitText}
            disabled={!answerText.trim()}
            accessibilityRole="button"
            accessibilityLabel={t("wechat.sendAnswer")}
            style={[styles.sendButton, !answerText.trim() && styles.sendDisabled]}
          >
            <Text style={styles.sendText}>{t("wechat.sendAnswer")}</Text>
          </PressHighlight>
        </View>
      )}
    </View>
  );
}

function ClarifyOption({
  taskId,
  label,
  action,
  highlighted,
  onAnswer,
}: {
  taskId: string;
  label: string;
  action: string;
  highlighted: boolean;
  onAnswer: (taskId: string, input: { answer: string; action?: string }) => Promise<unknown>;
}): ReactElement {
  const handlePress = useCallback(() => {
    void onAnswer(taskId, { answer: label, action });
  }, [action, label, onAnswer, taskId]);
  return (
    <PressHighlight
      onPress={handlePress}
      accessibilityRole="button"
      style={[styles.option, highlighted && styles.optionHighlighted]}
    >
      <Text style={styles.optionText}>{label}</Text>
    </PressHighlight>
  );
}

function ManualWorkerOption({
  taskId,
  workerId,
  onAnswer,
}: {
  taskId: string;
  workerId: string;
  onAnswer: (taskId: string, input: { answer: string; action?: string }) => Promise<unknown>;
}): ReactElement {
  const handlePress = useCallback(() => {
    void onAnswer(taskId, { answer: workerId, action: `dispatch:${workerId}` });
  }, [onAnswer, taskId, workerId]);
  return (
    <PressHighlight onPress={handlePress} accessibilityRole="button" style={styles.option}>
      <Text style={styles.optionText}>{workerId}</Text>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.background },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  headerTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  scroll: { flex: 1 },
  content: { padding: theme.spacing[4], gap: theme.spacing[3] },
  empty: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  bubble: {
    maxWidth: "80%",
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[3],
  },
  bubbleOut: { alignSelf: "flex-end", backgroundColor: theme.colors.surface3 },
  bubbleIn: { alignSelf: "flex-start", backgroundColor: theme.colors.surface1 },
  bubbleText: { color: theme.colors.foreground, fontSize: theme.fontSize.content, lineHeight: 22 },
  reportLine: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  reportDot: { width: 8, height: 8, borderRadius: theme.borderRadius.full, flexShrink: 0 },
  reportText: { flex: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  reportView: { color: theme.colors.accentBright, fontSize: theme.fontSize.sm },
  unreadDivider: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  unreadLine: { flex: 1, height: 1, backgroundColor: theme.colors.border },
  unreadLabel: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.code },
  card: {
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderLeftWidth: 3,
    borderRadius: theme.borderRadius.md,
  },
  cardBody: { padding: theme.spacing[3], gap: theme.spacing[2] },
  cardHighlighted: { backgroundColor: theme.colors.surfaceSidebarSelected },
  cardTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  cardKind: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.code },
  cardTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  cardReason: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  cardFooter: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  cardWorker: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  groupChild: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  groupChildTitle: { flex: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  options: { gap: theme.spacing[2] },
  option: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  optionHighlighted: {
    borderColor: theme.colors.accentBright,
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  optionText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  answerRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  answerInput: {
    flex: 1,
    backgroundColor: theme.colors.surface3,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  composer: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
  },
  input: {
    flex: 1,
    backgroundColor: theme.colors.surface3,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
  },
  sendButton: {
    backgroundColor: theme.colors.accent,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
  },
  sendDisabled: { opacity: theme.opacity[50] },
  sendText: {
    color: theme.colors.accentForeground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  error: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[3],
  },
}));
