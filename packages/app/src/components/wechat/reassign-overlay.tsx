import { useEffect, useState, type ReactElement } from "react";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import { useHosts } from "@/runtime/host-runtime";
import { createYuyiClient, type YuyiWorkerEntry } from "@/yuyi/api";

/** v3 §6.4：改派弹层（Worker 选择 + 沉淀规则勾选 + Esc 关闭） */
export function ReassignOverlay({
  taskId,
  serverId,
  onClose,
  onReassign,
}: {
  taskId: string;
  serverId: string;
  onClose: () => void;
  onReassign: (workerId: string, saveRule: boolean) => Promise<void>;
}): ReactElement {
  const hosts = useHosts();
  const host = hosts.find((item) => item.serverId === serverId) ?? hosts[0];
  const [workers, setWorkers] = useState<YuyiWorkerEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // v3 G18（§4.3）：沉淀规则勾选（此前仅注释预留）
  const [saveRule, setSaveRule] = useState(false);
  // v3 §6.7 Esc 树：改派弹层优先于搜索/blur
  useKeyboardActionHandler({
    handlerId: `wechat-reassign-${taskId}`,
    actions: ["wechat.escape"],
    enabled: true,
    priority: 200,
    handle: (action) => {
      if (action.id === "wechat.escape") {
        onClose();
        return true;
      }
      return false;
    },
  });
  useEffect(() => {
    if (!host) return;
    const client = createYuyiClient(host);
    void client.workers
      .fetchWorkers()
      .then((entries) => setWorkers(entries.filter((entry) => entry.trust !== "candidate")))
      .catch((err) => setError(String(err)));
  }, [host]);
  return (
    <View style={styles.backdrop}>
      <View style={styles.sheet}>
        <Text style={styles.title}>改派工单 {taskId}</Text>
        {error && <Text style={styles.error}>{error}</Text>}
        <ScrollView style={styles.list}>
          {workers.map((worker) => (
            <PressHighlight
              key={worker.id}
              style={styles.row}
              accessibilityLabel={worker.display}
              onPress={() => {
                if (busy) return;
                setBusy(true);
                void onReassign(worker.id, saveRule).catch((err) => {
                  setError(String(err));
                  setBusy(false);
                });
              }}
            >
              <Text style={styles.rowText}>
                {worker.display} {worker.online === false ? "（离线）" : ""}
              </Text>
            </PressHighlight>
          ))}
        </ScrollView>
        {/* v3 G18：沉淀规则勾选（§4.3 改派确认时沉淀，预填候选键由服务端 tokenizeTitle 承担） */}
        <PressHighlight
          style={styles.saveRule}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: saveRule }}
          onPress={() => setSaveRule((value) => !value)}
        >
          <Text style={styles.saveRuleText}>{saveRule ? "☑" : "☐"} 同时保存为路由规则</Text>
        </PressHighlight>
        <PressHighlight style={styles.cancel} accessibilityLabel="取消" onPress={onClose}>
          <Text style={styles.cancelText}>取消</Text>
        </PressHighlight>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(0,0,0,0.4)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 100,
  },
  sheet: {
    width: 320,
    maxHeight: 420,
    backgroundColor: theme.colors.background,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: theme.colors.border,
    padding: 16,
    gap: 10,
  },
  title: { color: theme.colors.foreground, fontSize: 16, fontWeight: "600" },
  error: { color: theme.colors.foregroundMuted, fontSize: 12 },
  list: { maxHeight: 280 },
  row: {
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: theme.colors.surface1,
    marginBottom: 6,
  },
  rowText: { color: theme.colors.foreground, fontSize: 14 },
  cancel: { alignSelf: "flex-end", padding: 8 },
  cancelText: { color: theme.colors.foregroundMuted, fontSize: 14 },
  saveRule: { flexDirection: "row", alignItems: "center", paddingVertical: 4 },
  saveRuleText: { color: theme.colors.foregroundMuted, fontSize: 13 },
}));
