import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { ScrollView, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { EditingTextInput } from "@/components/ui/text-input";
import type { YuyiChatMessage, YuyiProjectionRow, YuyiTaskIndex } from "@/yuyi/api";
import { draftStore } from "@/stores/wechat-draft-store";
import { selectionKey } from "@/stores/wechat-mode-store";
import { AgentAvatar } from "./agent-avatar";
import { splitUnreadMessages } from "./chat-navigation";
import { ResultCard } from "./result-card";
import { StageBadge } from "./stage-badge";
import { TaskSegmentList } from "./task-segment-list";
import { taskRowWorkers } from "./wechat-model";

/** v3 §6.4 任务会话：投影详情为数据源；回答绑 answerTask，追问走 chat/send（规则 2b 直达该票） */
export function TaskConversationView({
  rootTaskId,
  title,
  row,
  task,
  messages,
  participantIntent,
  unread = 0,
  actionError = null,
  onAnswer,
  onFollowup,
  onReassign,
  onCloseTask,
  onOpenMember,
}: {
  rootTaskId: string;
  title: string;
  row: YuyiProjectionRow | null;
  task: YuyiTaskIndex | undefined;
  messages: YuyiChatMessage[];
  participantIntent?: string[];
  unread?: number;
  actionError?: string | null;
  onAnswer: (input: { answer: string; action?: string }) => Promise<unknown>;
  onFollowup: (text: string) => Promise<unknown>;
  onReassign: () => void;
  onCloseTask: () => Promise<unknown>;
  onOpenMember: (agentId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  // v3 §6.0：草稿键统一走 selectionKey（此前硬编码 task:<id>）
  const draftKey = selectionKey({ kind: "task", taskId: rootTaskId });
  const [draft, setDraft] = useState(() => draftStore.get(draftKey));
  const [sending, setSending] = useState(false);
  const [segmentsVisible, setSegmentsVisible] = useState(false);
  const unreadAtOpen = useRef(unread);
  const closed = row?.stage === "closed";
  const question =
    row?.pendingQuestion && !row.pendingQuestion.answeredAt ? row.pendingQuestion : null;
  const processing = row?.stage === "working" || row?.stage === "queued";
  const workers = row ? taskRowWorkers(row) : (participantIntent ?? []);
  const { read, unread: unreadMessages } = useMemo(
    () => splitUnreadMessages(messages, unreadAtOpen.current),
    [messages],
  );
  const reports = useMemo(
    () =>
      (row?.reports ?? [])
        .filter((report) => report.kind !== "progress")
        .map(
          (report, index): YuyiChatMessage => ({
            id: `report:${rootTaskId}:${index}`,
            at: report.at,
            dir: "in",
            text: report.text,
            from: { name: report.workerId },
          }),
        ),
    [rootTaskId, row?.reports],
  );
  const openSegments = useCallback(() => setSegmentsVisible(true), []);
  const closeSegments = useCallback(() => setSegmentsVisible(false), []);
  const changeDraft = useCallback(
    (next: string) => {
      setDraft(next);
      draftStore.set(draftKey, next);
    },
    [draftKey],
  );
  const submit = useCallback(async () => {
    const text = draft.trim();
    if (!text || closed || sending) return;
    setSending(true);
    try {
      if (question) await onAnswer({ answer: text });
      else await onFollowup(text);
      setDraft("");
      draftStore.clear(draftKey);
    } finally {
      setSending(false);
    }
  }, [draft, closed, sending, question, onAnswer, onFollowup, draftKey]);
  const closeTicket = useCallback(() => {
    void onCloseTask();
  }, [onCloseTask]);
  const openTaskSegment = useCallback(
    (root: string) => {
      const target = messages.find((message) => message.taskId === root);
      if (target) {
        document
          .getElementById(`wechat-message-${target.id}`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    },
    [messages],
  );
  const renderMessage = useCallback(
    (message: YuyiChatMessage) => (
      <View key={message.id} nativeID={`wechat-message-${message.id}`}>
        {message.dir === "in" && message.kind !== "system" ? (
          <ResultCard message={message} messages={messages} />
        ) : (
          <View style={[styles.bubble, message.dir === "out" && styles.bubbleOut]}>
            <Text style={styles.bubbleText}>{message.text}</Text>
          </View>
        )}
      </View>
    ),
    [messages],
  );
  const disabled = closed || sending || !draft.trim();
  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <AgentAvatar kind="task" size={28} />
        <View style={styles.headerText}>
          <Text style={styles.title} numberOfLines={1}>
            {row?.title ?? title}
          </Text>
          <Text style={styles.subtitle}>
            {rootTaskId}
            {row?.stalledAt ? ` · ${t("wechat.stalled")}` : ""}
          </Text>
        </View>
        {row ? <StageBadge stage={row.stage} /> : null}
        {!closed && (
          <PressHighlight
            accessibilityLabel={t("wechat.reassign")}
            onPress={onReassign}
            accessibilityRole="button"
          >
            <Text style={styles.headerAction}>{t("wechat.reassign")}</Text>
          </PressHighlight>
        )}
        {!closed && (
          <PressHighlight
            accessibilityLabel={t("wechat.closeTask")}
            onPress={closeTicket}
            accessibilityRole="button"
          >
            <Text style={styles.headerAction}>{t("wechat.closeTask")}</Text>
          </PressHighlight>
        )}
        <PressHighlight
          accessibilityLabel={t("wechat.viewTaskSegments")}
          onPress={openSegments}
          accessibilityRole="button"
        >
          <Text style={styles.segmentLink}>{t("wechat.viewTaskSegments")}</Text>
        </PressHighlight>
      </View>
      <View style={styles.members}>
        {workers.map((workerId) => (
          <MemberChip key={workerId} agentId={workerId} onOpenMember={onOpenMember} />
        ))}
      </View>
      <ScrollView style={styles.messageScroll} contentContainerStyle={styles.messages}>
        {read.map(renderMessage)}
        {unreadMessages.length > 0 ? (
          <View style={styles.unreadDivider}>
            <View style={styles.unreadLine} />
            <Text style={styles.unreadLabel}>{t("wechat.unreadDivider")}</Text>
            <View style={styles.unreadLine} />
          </View>
        ) : null}
        {unreadMessages.map(renderMessage)}
        {reports.map((report) => (
          <View key={report.id}>
            <ResultCard message={report} messages={reports} />
          </View>
        ))}
        {processing ? <Text style={styles.processing}>{t("wechat.taskProcessing")}</Text> : null}
      </ScrollView>
      {question ? (
        <View style={styles.questionCard}>
          <Text style={styles.questionText}>{question.question}</Text>
          {question.cause === "router-clarify" && question.options?.length ? (
            <View style={styles.questionOptions}>
              {question.options.map((option) => (
                <ClarifyOption
                  key={option.action}
                  label={option.label}
                  action={option.action}
                  onAnswer={onAnswer}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
      {actionError ? (
        <Text style={styles.error}>{t("wechat.actionFailed", { error: actionError })}</Text>
      ) : null}
      <View style={styles.composer}>
        {closed ? (
          <Text style={styles.closedHint}>{t("wechat.taskClosedHint")}</Text>
        ) : (
          <>
            <EditingTextInput
              style={styles.input}
              initialValue={draft}
              onChangeText={changeDraft}
              placeholder={
                question ? t("wechat.answerPlaceholder") : t("wechat.followUpPlaceholder")
              }
              accessibilityLabel={
                question ? t("wechat.answerPlaceholder") : t("wechat.followUpPlaceholder")
              }
              onSubmitEditing={submit}
            />
            <PressHighlight
              style={[styles.sendButton, disabled && styles.sendDisabled]}
              accessibilityLabel={question ? t("wechat.sendAnswer") : t("wechat.sendFollowUp")}
              accessibilityRole="button"
              disabled={disabled}
              onPress={submit}
            >
              <Text style={styles.sendText}>
                {sending
                  ? t("agentChat.msg.sending")
                  : question
                    ? t("wechat.sendAnswer")
                    : t("wechat.sendFollowUp")}
              </Text>
            </PressHighlight>
          </>
        )}
      </View>
      <TaskSegmentList
        visible={segmentsVisible}
        task={task}
        messages={messages}
        onClose={closeSegments}
        onOpenTaskSegment={openTaskSegment}
      />
    </View>
  );
}

function ClarifyOption({
  label,
  action,
  onAnswer,
}: {
  label: string;
  action: string;
  onAnswer: (input: { answer: string; action?: string }) => Promise<unknown>;
}): ReactElement {
  const handlePress = useCallback(() => {
    void onAnswer({ answer: label, action });
  }, [action, label, onAnswer]);
  return (
    <PressHighlight
      style={styles.questionOption}
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={handlePress}
    >
      <Text style={styles.questionOptionText}>{label}</Text>
    </PressHighlight>
  );
}

function MemberChip({
  agentId,
  onOpenMember,
}: {
  agentId: string;
  onOpenMember: (agentId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onOpenMember(agentId), [agentId, onOpenMember]);
  return (
    <PressHighlight
      accessibilityLabel={t("wechat.taskMember", { id: agentId })}
      onPress={handlePress}
      style={styles.memberChip}
      accessibilityRole="button"
    >
      <Text style={styles.memberText}>{agentId}</Text>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.background },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    padding: theme.spacing[3],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  headerText: { flex: 1, minWidth: 0 },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  subtitle: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.code, marginTop: 2 },
  segmentLink: { color: theme.colors.accentBright, fontSize: theme.fontSize.sm },
  headerAction: { color: theme.colors.accentBright, fontSize: theme.fontSize.sm },
  members: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  memberChip: {
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.full,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
  memberText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  messageScroll: { flex: 1 },
  messages: { padding: theme.spacing[4], gap: theme.spacing[3] },
  bubble: {
    alignSelf: "flex-start",
    maxWidth: "80%",
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[3],
  },
  bubbleOut: { alignSelf: "flex-end", backgroundColor: theme.colors.surface3 },
  bubbleText: { color: theme.colors.foreground, fontSize: theme.fontSize.content, lineHeight: 22 },
  unreadDivider: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  unreadLine: { flex: 1, height: 1, backgroundColor: theme.colors.border },
  unreadLabel: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.code },
  processing: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  questionCard: {
    marginHorizontal: theme.spacing[3],
    marginBottom: theme.spacing[2],
    padding: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderLeftWidth: 3,
    borderLeftColor: theme.colors.statusWarning,
    borderRadius: theme.borderRadius.md,
  },
  questionText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  questionOptions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    marginTop: theme.spacing[2],
  },
  questionOption: {
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
  questionOptionText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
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
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface3,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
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
  closedHint: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  error: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[1],
  },
}));
