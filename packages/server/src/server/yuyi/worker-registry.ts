// v3 WorkerRegistry（§5.1b 信任分级 + §4.3 @单指名匹配）：local/confirmed 可匹配，candidate 仅展示。
import type { YuyiAgentMapping } from "./config.js";

export interface WorkerEntry {
  id: string;
  kind: string;
  display: string;
  capabilities?: string[];
  online?: boolean;
  trust: "local" | "confirmed" | "candidate";
}

export interface LocalWorkerInput {
  id: string;
  kind: string;
  display: string;
  capabilities?: string[];
}

function cloneEntry(entry: WorkerEntry): WorkerEntry {
  return { ...entry, capabilities: entry.capabilities ? [...entry.capabilities] : undefined };
}

// config.yuyi.agents 无 kind 字段：取 match.provider glob 的 "/" 前缀（"*"/缺省 → "agent"）。
function kindFromProvider(provider: string | undefined): string {
  if (!provider) {
    return "agent";
  }
  const prefix = provider.split("/")[0];
  return prefix && prefix !== "*" ? prefix : "agent";
}

export class WorkerRegistry {
  private readonly entries = new Map<string, WorkerEntry>();

  addLocal(entry: LocalWorkerInput): void {
    this.assertIdFree(entry.id);
    this.assertDisplayFree(entry.display);
    this.entries.set(entry.id, {
      id: entry.id,
      kind: entry.kind,
      display: entry.display,
      capabilities: entry.capabilities ? [...entry.capabilities] : undefined,
      trust: "local",
    });
  }

  // 远端自报不可信：不做 display 唯一性校验（不得挤占可信名），仅展示、不参与匹配。
  addRemoteCandidate(id: string, kind: string, selfReportedDisplay: string): void {
    this.assertIdFree(id);
    this.entries.set(id, { id, kind, display: selfReportedDisplay, trust: "candidate" });
  }

  confirmCandidate(id: string): void {
    const entry = this.requireEntry(id);
    if (entry.trust !== "candidate") {
      throw new Error(`worker is not a candidate: ${id}`);
    }
    this.assertDisplayFree(entry.display);
    entry.trust = "confirmed";
  }

  setOnline(id: string, online: boolean): void {
    this.requireEntry(id).online = online;
  }

  get(id: string): WorkerEntry | undefined {
    const entry = this.entries.get(id);
    return entry ? cloneEntry(entry) : undefined;
  }

  list(): WorkerEntry[] {
    return [...this.entries.values()].map(cloneEntry);
  }

  matchable(): WorkerEntry[] {
    return [...this.entries.values()]
      .filter((entry) => entry.trust !== "candidate")
      .map(cloneEntry);
  }

  // §4.3：大小写不敏感；精确 display 优先，其次唯一前缀；非前缀子串不命中（词边界）。
  resolveMention(name: string): WorkerEntry | undefined {
    const needle = name.trim().toLowerCase();
    if (needle === "") {
      return undefined;
    }
    const candidates = this.matchable();
    const exact = candidates.find((entry) => entry.display.toLowerCase() === needle);
    if (exact) {
      return exact;
    }
    const prefixes = candidates.filter((entry) => entry.display.toLowerCase().startsWith(needle));
    return prefixes.length === 1 ? prefixes[0] : undefined;
  }

  private requireEntry(id: string): WorkerEntry {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`unknown worker id: ${id}`);
    }
    return entry;
  }

  private assertIdFree(id: string): void {
    if (this.entries.has(id)) {
      throw new Error(`worker id already registered: ${id}`);
    }
  }

  // display 唯一性只在可信层（local+confirmed）内校验，大小写不敏感（与 @匹配语义一致）。
  private assertDisplayFree(display: string): void {
    const needle = display.toLowerCase();
    const clash = [...this.entries.values()].some(
      (entry) => entry.trust !== "candidate" && entry.display.toLowerCase() === needle,
    );
    if (clash) {
      throw new Error(`display already registered: ${display}`);
    }
  }
}

// 适配 config.yuyi.agents（YuyiAgentMapping[]）：agentId→id、name→display、provider 前缀→kind；token 不入册。
export function registryFromConfig(agents: YuyiAgentMapping[]): WorkerRegistry {
  const registry = new WorkerRegistry();
  for (const mapping of agents) {
    registry.addLocal({
      id: mapping.agentId,
      kind: kindFromProvider(mapping.match?.provider),
      display: mapping.name,
    });
  }
  return registry;
}
