import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouterRule, SedimentInput } from "./router-rules.js";
import { WorkerRegistry } from "./worker-registry.js";

const { RuleStore, tokenizeTitle } = await import("./router-rules.js");

let dir: string;
let store: InstanceType<typeof RuleStore>;
const NOW = Date.parse("2026-11-11T00:00:00.000Z");

function makeRule(over: Partial<RouterRule> = {}): RouterRule {
  return {
    name: "login-bug",
    match: { keywords: ["登录", "login"] },
    workerId: "opencode:devbox",
    enabled: true,
    source: "manual",
    createdAt: "2026-11-01T00:00:00.000Z",
    hits: 0,
    ...over,
  };
}

function makeRegistry(): WorkerRegistry {
  const registry = new WorkerRegistry();
  registry.addLocal({ id: "opencode:devbox", kind: "opencode", display: "开发盒" });
  registry.addLocal({ id: "omp:prod", kind: "omp", display: "生产盒" });
  return registry;
}

function sedimentInput(over: Partial<SedimentInput> = {}): SedimentInput {
  return {
    title: "Fix login crash",
    workerId: "opencode:devbox",
    registry: makeRegistry(),
    ...over,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yuyi-rules-"));
  store = new RuleStore({ dir, now: () => NOW });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("RuleStore persistence", () => {
  test("load on a missing file yields an empty store; save+load round-trips file order", async () => {
    await store.load();
    expect(store.rules()).toEqual([]);
    store.add(makeRule({ name: "first" }));
    store.add(makeRule({ name: "second", workerId: "omp:prod" }));
    await store.save();
    expect(existsSync(join(dir, "router-rules.json"))).toBe(true);
    const fresh = new RuleStore({ dir });
    await fresh.load();
    expect(fresh.rules().map((rule) => rule.name)).toEqual(["first", "second"]);
    expect(fresh.rules()[1]).toEqual(makeRule({ name: "second", workerId: "omp:prod" }));
  });

  test("load rejects corrupt JSON explicitly", async () => {
    writeFileSync(join(dir, "router-rules.json"), "{ not json", "utf8");
    await expect(store.load()).rejects.toThrow();
  });

  test("load rejects a rule violating the schema", async () => {
    writeFileSync(
      join(dir, "router-rules.json"),
      JSON.stringify([{ name: "bad", match: { keywords: "login" } }]),
      "utf8",
    );
    await expect(store.load()).rejects.toThrow(/invalid rule/);
  });

  test("add rejects a duplicate rule name", () => {
    store.add(makeRule());
    expect(() => store.add(makeRule())).toThrow(/duplicate rule name/);
  });

  test("rules() returns snapshots that cannot corrupt the store", () => {
    store.add(makeRule());
    const snapshot = store.rules();
    snapshot[0]!.hits = 99;
    snapshot[0]!.match.keywords.push("injected");
    expect(store.rules()[0]!.hits).toBe(0);
    expect(store.rules()[0]!.match.keywords).toEqual(["登录", "login"]);
  });

  test("hits persist through save and load", async () => {
    store.add(makeRule());
    store.hit(store.rules()[0]!);
    store.hit(store.rules()[0]!);
    await store.save();
    const fresh = new RuleStore({ dir });
    await fresh.load();
    expect(fresh.rules()[0]!.hits).toBe(2);
    const raw = JSON.parse(readFileSync(join(dir, "router-rules.json"), "utf8")) as RouterRule[];
    expect(raw[0]!.hits).toBe(2);
  });
});

describe("RuleStore.match", () => {
  test("any keyword hits as a case-insensitive substring", () => {
    store.add(makeRule());
    expect(store.match("请修复 LOGIN 页面", "/repo")?.name).toBe("login-bug");
    expect(store.match("登录不了", "/repo")?.name).toBe("login-bug");
    expect(store.match("优化首页", "/repo")).toBeUndefined();
  });

  test("first-match-wins follows file order", () => {
    store.add(makeRule({ name: "first", workerId: "opencode:devbox" }));
    store.add(makeRule({ name: "second", workerId: "omp:prod" }));
    expect(store.match("login bug", "/repo")?.name).toBe("first");
  });

  test("disabled rules are skipped", () => {
    store.add(makeRule({ name: "off", enabled: false }));
    store.add(makeRule({ name: "on" }));
    expect(store.match("login", "/repo")?.name).toBe("on");
    store.setEnabled("on", false);
    expect(store.match("login", "/repo")).toBeUndefined();
  });

  test("pathPrefix must be a prefix of the session cwd", () => {
    store.add(makeRule({ match: { keywords: ["login"], pathPrefix: "/repo/packages/app" } }));
    expect(store.match("login", "/repo/packages/app/src")?.name).toBe("login-bug");
    expect(store.match("login", "/repo/packages/server")).toBeUndefined();
    expect(store.match("login", "/other/packages/app")).toBeUndefined();
  });

  test("pathPrefix comparison normalizes Windows separators", () => {
    store.add(makeRule({ match: { keywords: ["login"], pathPrefix: "F:/repo/packages/app" } }));
    expect(store.match("login", "F:\\repo\\packages\\app\\src")?.name).toBe("login-bug");
  });

  test("a rule without keywords never matches", () => {
    store.add(makeRule({ match: { keywords: [] } }));
    expect(store.match("anything", "/repo")).toBeUndefined();
  });
});

describe("tokenizeTitle", () => {
  test("splits deterministically, lowercases, dedupes and drops short tokens", () => {
    expect(tokenizeTitle("Fix login crash")).toEqual(["fix", "login", "crash"]);
    expect(tokenizeTitle("Login, LOGIN again!")).toEqual(["login", "again"]);
    expect(tokenizeTitle("修复登录 bug")).toEqual(["修复登录", "bug"]);
    expect(tokenizeTitle("a !? 了")).toEqual([]);
  });
});

describe("RuleStore.sediment", () => {
  test("prefills candidate keys from title tokens and stamps sediment metadata", () => {
    const result = store.sediment(sedimentInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rule).toEqual({
      name: "Fix login crash",
      match: { keywords: ["fix", "login", "crash"] },
      workerId: "opencode:devbox",
      enabled: true,
      source: "sediment",
      createdAt: "2026-11-11T00:00:00.000Z",
      hits: 0,
    });
    expect(result.warnings).toEqual([]);
    expect(store.rules()).toHaveLength(1);
  });

  test("owner-edited keywords and name override the prefill", () => {
    const result = store.sediment(
      sedimentInput({ name: "login-bug", keywords: ["登录", " Login "], pathPrefix: "/repo/app" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rule.name).toBe("login-bug");
    expect(result.rule.match).toEqual({ keywords: ["登录", "Login"], pathPrefix: "/repo/app" });
  });

  test("an unknown workerId is rejected against the registry", () => {
    const result = store.sediment(sedimentInput({ workerId: "ghost:worker" }));
    expect(result).toEqual({ ok: false, reason: "unknown_worker" });
    expect(store.rules()).toEqual([]);
  });

  test("a candidate-trust workerId is rejected (rules only target matchable workers)", () => {
    const registry = makeRegistry();
    registry.addRemoteCandidate("peer-1", "opencode", "远端盒");
    const result = store.sediment(sedimentInput({ workerId: "peer-1", registry }));
    expect(result).toEqual({ ok: false, reason: "unknown_worker" });
    expect(store.rules()).toEqual([]);
  });

  test("silent keyless sediment is forbidden", () => {
    expect(store.sediment(sedimentInput({ title: "a !?" }))).toEqual({
      ok: false,
      reason: "empty_keywords",
    });
    expect(store.sediment(sedimentInput({ keywords: ["  "] }))).toEqual({
      ok: false,
      reason: "empty_keywords",
    });
    expect(store.rules()).toEqual([]);
  });

  test("same-key overlap warns but still saves", () => {
    store.add(makeRule({ name: "existing", match: { keywords: ["LOGIN"] } }));
    const result = store.sediment(sedimentInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([{ ruleName: "existing", keyword: "login" }]);
    expect(store.rules().map((rule) => rule.name)).toEqual(["existing", "Fix login crash"]);
  });
});

describe("RuleStore anti-poisoning", () => {
  test("three consecutive hit-then-reassign cycles mark suggestDisable", () => {
    store.add(makeRule());
    const rule = store.rules()[0]!;
    for (let i = 0; i < 2; i++) {
      store.hit(rule);
      store.recordReassign(rule);
      expect(store.suggestDisable("login-bug")).toBe(false);
    }
    store.hit(rule);
    store.recordReassign(rule);
    expect(store.suggestDisable("login-bug")).toBe(true);
    expect(store.rules()[0]!.hits).toBe(3);
  });

  test("a hit without reassign breaks the streak", () => {
    store.add(makeRule());
    const rule = store.rules()[0]!;
    store.hit(rule);
    store.hit(rule);
    store.recordReassign(rule);
    store.hit(rule);
    store.recordReassign(rule);
    expect(store.suggestDisable("login-bug")).toBe(false);
    store.hit(rule);
    store.recordReassign(rule);
    expect(store.suggestDisable("login-bug")).toBe(true);
  });

  test("reassign without a preceding hit does not count", () => {
    store.add(makeRule());
    const rule = store.rules()[0]!;
    store.recordReassign(rule);
    store.recordReassign(rule);
    store.recordReassign(rule);
    expect(store.suggestDisable("login-bug")).toBe(false);
  });

  test("hit and recordReassign reject unknown rule names", () => {
    expect(() => store.hit(makeRule({ name: "ghost" }))).toThrow(/unknown rule/);
    expect(() => store.recordReassign(makeRule({ name: "ghost" }))).toThrow(/unknown rule/);
    expect(() => store.suggestDisable("ghost")).toThrow(/unknown rule/);
  });
});
