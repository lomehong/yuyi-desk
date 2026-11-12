// v3 规则库（§4.3）：first-match-wins（文件序）；沉淀静态校验（未知 workerId 拒绝/无键拒绝/同键重叠告警）；hits 防污染。
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WorkerRegistry } from "./worker-registry.js";

export interface RuleMatchSpec {
  keywords: string[];
  pathPrefix?: string;
}

export interface RouterRule {
  name: string;
  match: RuleMatchSpec;
  workerId: string;
  enabled: boolean;
  source: "manual" | "sediment";
  createdAt: string;
  hits: number;
}

export interface SedimentInput {
  title: string;
  workerId: string;
  registry: WorkerRegistry;
  name?: string;
  keywords?: string[];
  pathPrefix?: string;
}

export interface RuleOverlapWarning {
  ruleName: string;
  keyword: string;
}

export type SedimentResult =
  | { ok: true; rule: RouterRule; warnings: RuleOverlapWarning[] }
  | { ok: false; reason: "unknown_worker" | "empty_keywords" };

export interface RuleStoreOptions {
  dir: string;
  now?: () => number;
}

interface RuleHealth {
  streak: number;
  openHit: boolean;
}

// 预填候选键：title 确定性分词（Unicode 字母/数字段，≥2 字符，小写去重）；Owner 可改可删。
export function tokenizeTitle(title: string): string[] {
  const tokens = title
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 2)
    .map((token) => token.toLowerCase());
  return [...new Set(tokens)];
}

function cloneRule(rule: RouterRule): RouterRule {
  return { ...rule, match: { ...rule.match, keywords: [...rule.match.keywords] } };
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/");
}

function isENOENT(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function validateRule(item: unknown, index: number): RouterRule {
  const fail = (): never => {
    throw new Error(`invalid rule at index ${index}`);
  };
  if (typeof item !== "object" || item === null) return fail();
  const record = item as Record<string, unknown>;
  const match = record.match;
  if (typeof match !== "object" || match === null) return fail();
  const matchRecord = match as Record<string, unknown>;
  const keywords = matchRecord.keywords;
  if (
    typeof record.name !== "string" ||
    record.name === "" ||
    !Array.isArray(keywords) ||
    !keywords.every((keyword: unknown) => typeof keyword === "string") ||
    (matchRecord.pathPrefix !== undefined && typeof matchRecord.pathPrefix !== "string") ||
    typeof record.workerId !== "string" ||
    typeof record.enabled !== "boolean" ||
    (record.source !== "manual" && record.source !== "sediment") ||
    typeof record.createdAt !== "string" ||
    typeof record.hits !== "number" ||
    record.hits < 0
  ) {
    return fail();
  }
  return {
    name: record.name,
    match: {
      keywords: [...(keywords as string[])],
      ...(matchRecord.pathPrefix !== undefined
        ? { pathPrefix: matchRecord.pathPrefix as string }
        : {}),
    },
    workerId: record.workerId,
    enabled: record.enabled,
    source: record.source,
    createdAt: record.createdAt,
    hits: record.hits,
  };
}

export class RuleStore {
  private readonly filePath: string;
  private readonly dir: string;
  private readonly now: () => number;
  private readonly health = new Map<string, RuleHealth>();
  private rulesList: RouterRule[] = [];

  constructor(options: RuleStoreOptions) {
    this.dir = options.dir;
    this.filePath = join(options.dir, "router-rules.json");
    this.now = options.now ?? Date.now;
  }

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (!isENOENT(error)) throw error;
      this.rulesList = [];
      this.health.clear();
      return;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("invalid router-rules.json: expected an array");
    this.rulesList = parsed.map((item: unknown, index: number) => validateRule(item, index));
    this.health.clear();
  }

  async save(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.rulesList, null, 2)}\n`, "utf8");
    await rename(tmp, this.filePath);
  }

  rules(): RouterRule[] {
    return this.rulesList.map(cloneRule);
  }

  add(rule: RouterRule): void {
    if (this.rulesList.some((existing) => existing.name === rule.name)) {
      throw new Error(`duplicate rule name: ${rule.name}`);
    }
    this.rulesList.push(cloneRule(rule));
  }

  setEnabled(name: string, enabled: boolean): void {
    this.requireRule(name).enabled = enabled;
  }

  // keywords 任一命中（大小写不敏感子串）且 pathPrefix（若有）为 cwd 前缀；分隔符归一化兼容 Windows。
  match(message: string, cwd: string): RouterRule | undefined {
    const haystack = message.toLowerCase();
    const normalizedCwd = normalizePath(cwd);
    for (const rule of this.rulesList) {
      if (!rule.enabled) continue;
      const keywordHit = rule.match.keywords.some((keyword) => {
        const needle = keyword.trim().toLowerCase();
        return needle !== "" && haystack.includes(needle);
      });
      if (!keywordHit) continue;
      if (
        rule.match.pathPrefix !== undefined &&
        !normalizedCwd.startsWith(normalizePath(rule.match.pathPrefix))
      ) {
        continue;
      }
      return cloneRule(rule);
    }
    return undefined;
  }

  sediment(input: SedimentInput): SedimentResult {
    if (!input.registry.matchable().some((entry) => entry.id === input.workerId)) {
      return { ok: false, reason: "unknown_worker" };
    }
    const candidates = input.keywords ?? tokenizeTitle(input.title);
    const keywords = [
      ...new Set(candidates.map((keyword) => keyword.trim()).filter((keyword) => keyword !== "")),
    ];
    if (keywords.length === 0) return { ok: false, reason: "empty_keywords" };
    const warnings: RuleOverlapWarning[] = [];
    for (const existing of this.rulesList) {
      for (const keyword of keywords) {
        const overlaps = existing.match.keywords.some(
          (other) => other.trim().toLowerCase() === keyword.toLowerCase(),
        );
        if (overlaps) warnings.push({ ruleName: existing.name, keyword: keyword.toLowerCase() });
      }
    }
    const rule: RouterRule = {
      name: input.name ?? input.title,
      match: {
        keywords,
        ...(input.pathPrefix !== undefined ? { pathPrefix: input.pathPrefix } : {}),
      },
      workerId: input.workerId,
      enabled: true,
      source: "sediment",
      createdAt: new Date(this.now()).toISOString(),
      hits: 0,
    };
    this.add(rule);
    return { ok: true, rule: cloneRule(rule), warnings };
  }

  hit(rule: RouterRule): void {
    this.requireRule(rule.name).hits++;
    const health = this.requireHealth(rule.name);
    // 上一次命中未被改派即再次命中 → 连续计数中断。
    if (health.openHit) health.streak = 0;
    health.openHit = true;
  }

  recordReassign(rule: RouterRule): void {
    this.requireRule(rule.name);
    const health = this.requireHealth(rule.name);
    if (!health.openHit) return;
    health.openHit = false;
    health.streak++;
  }

  // 连续 3 次「命中即被改派」→ 建议停用；计数为运行时态（schema 不含该字段，重启清零）。
  suggestDisable(name: string): boolean {
    this.requireRule(name);
    return this.requireHealth(name).streak >= 3;
  }

  private requireRule(name: string): RouterRule {
    const rule = this.rulesList.find((existing) => existing.name === name);
    if (!rule) throw new Error(`unknown rule: ${name}`);
    return rule;
  }

  private requireHealth(name: string): RuleHealth {
    let health = this.health.get(name);
    if (!health) {
      health = { streak: 0, openHit: false };
      this.health.set(name, health);
    }
    return health;
  }
}
