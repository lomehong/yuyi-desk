import { useMemo, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { YuyiChatEntry, YuyiPeersEntry, YuyiStatus } from "@/yuyi/api";
import { DirectoryOverlay } from "./directory-overlay";
import { buildDirectoryGroups, type DirectoryEntry } from "./wechat-model";

export function ForwardSheet({
  visible,
  conversations,
  peers,
  status,
  onSelect,
  onClose,
}: {
  visible: boolean;
  conversations: YuyiChatEntry[];
  peers: YuyiPeersEntry[] | null;
  status: YuyiStatus | null;
  onSelect: (entry: DirectoryEntry) => void;
  onClose: () => void;
}): ReactElement {
  const [filter, setFilter] = useState("");
  const { t } = useTranslation();
  const groups = useMemo(() => {
    const base = buildDirectoryGroups(
      peers,
      status,
      conversations.filter((entry) => entry.peer.kind !== "observe"),
    );
    // v3 §6.5①：转发目标表加「总管」置顶（重新派单入口）
    const routerEntry: DirectoryEntry = {
      id: "router",
      key: "router",
      title: t("wechat.router"),
      subtitle: t("wechat.routerPlaceholder"),
      kind: "owner",
      isLocal: true,
      continued: false,
      disabled: false,
    };
    return base.map((group) =>
      group.id === "local" ? { ...group, entries: [routerEntry, ...group.entries] } : group,
    );
  }, [conversations, peers, status, t]);
  return (
    <DirectoryOverlay
      visible={visible}
      groups={groups}
      filter={filter}
      onFilterChange={setFilter}
      onPick={onSelect}
      onClose={onClose}
      titleKey="wechat.forwardTitle"
    />
  );
}
