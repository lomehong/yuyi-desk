import { describe, expect, test } from "vitest";
import { YuyiConfigSchema } from "./config.js";
import type { WorkerEntry } from "./worker-registry.js";
import { WorkerRegistry, registryFromConfig } from "./worker-registry.js";

describe("WorkerRegistry local registration", () => {
  test("addLocal stores a trusted local entry", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({
      id: "opencode:devbox",
      kind: "opencode",
      display: "开发盒",
      capabilities: ["code"],
    });
    expect(registry.get("opencode:devbox")).toEqual({
      id: "opencode:devbox",
      kind: "opencode",
      display: "开发盒",
      capabilities: ["code"],
      trust: "local",
    });
  });

  test("addLocal rejects a duplicate display and keeps the registry unchanged", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "opencode" });
    expect(() => registry.addLocal({ id: "w2", kind: "omp", display: "opencode" })).toThrow(
      /display already registered/,
    );
    expect(registry.get("w2")).toBeUndefined();
    expect(registry.list()).toHaveLength(1);
  });

  test("display uniqueness is case-insensitive", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "OpenCode" });
    expect(() => registry.addLocal({ id: "w2", kind: "omp", display: "opencode" })).toThrow(
      /display already registered/,
    );
  });

  test("addLocal rejects a duplicate id", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "alpha" });
    expect(() => registry.addLocal({ id: "w1", kind: "omp", display: "beta" })).toThrow(
      /worker id already registered/,
    );
    expect(registry.get("w1")?.display).toBe("alpha");
  });

  test("an untrusted candidate display does not block local registration", () => {
    const registry = new WorkerRegistry();
    registry.addRemoteCandidate("peer-1", "opencode", "opencode");
    registry.addLocal({ id: "w1", kind: "opencode", display: "opencode" });
    expect(registry.get("w1")?.trust).toBe("local");
    expect(registry.resolveMention("opencode")?.id).toBe("w1");
  });
});

describe("WorkerRegistry trust tiers", () => {
  test("remote candidates are listed for display but never matchable", () => {
    const registry = new WorkerRegistry();
    registry.addRemoteCandidate("peer-1", "opencode", "远端自报名");
    expect(registry.get("peer-1")?.trust).toBe("candidate");
    expect(registry.list()).toHaveLength(1);
    expect(registry.matchable()).toEqual([]);
    expect(registry.resolveMention("远端自报名")).toBeUndefined();
  });

  test("confirmCandidate promotes to confirmed and becomes matchable", () => {
    const registry = new WorkerRegistry();
    registry.addRemoteCandidate("peer-1", "opencode", "devbox");
    registry.confirmCandidate("peer-1");
    expect(registry.get("peer-1")?.trust).toBe("confirmed");
    expect(registry.matchable().map((entry) => entry.id)).toEqual(["peer-1"]);
    expect(registry.resolveMention("devbox")?.id).toBe("peer-1");
  });

  test("confirmCandidate rejects a display colliding with a local worker", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "devbox" });
    registry.addRemoteCandidate("peer-1", "opencode", "DEVBOX");
    expect(() => registry.confirmCandidate("peer-1")).toThrow(/display already registered/);
    expect(registry.get("peer-1")?.trust).toBe("candidate");
  });

  test("confirmCandidate rejects a display colliding with another confirmed worker", () => {
    const registry = new WorkerRegistry();
    registry.addRemoteCandidate("peer-1", "opencode", "devbox");
    registry.addRemoteCandidate("peer-2", "omp", "devbox");
    registry.confirmCandidate("peer-1");
    expect(() => registry.confirmCandidate("peer-2")).toThrow(/display already registered/);
    expect(registry.get("peer-2")?.trust).toBe("candidate");
  });

  test("confirmCandidate throws for an unknown id", () => {
    const registry = new WorkerRegistry();
    expect(() => registry.confirmCandidate("nope")).toThrow(/unknown worker id/);
  });

  test("confirmCandidate throws for a non-candidate entry", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "alpha" });
    expect(() => registry.confirmCandidate("w1")).toThrow(/worker is not a candidate/);
    expect(registry.get("w1")?.trust).toBe("local");
  });

  test("addRemoteCandidate rejects a duplicate id", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "alpha" });
    expect(() => registry.addRemoteCandidate("w1", "omp", "beta")).toThrow(
      /worker id already registered/,
    );
  });
});

describe("WorkerRegistry presence and snapshots", () => {
  test("online is absent by default and setOnline toggles it", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "alpha" });
    expect(registry.get("w1")?.online).toBeUndefined();
    registry.setOnline("w1", true);
    expect(registry.get("w1")?.online).toBe(true);
    registry.setOnline("w1", false);
    expect(registry.get("w1")?.online).toBe(false);
  });

  test("setOnline throws for an unknown id", () => {
    const registry = new WorkerRegistry();
    expect(() => registry.setOnline("nope", true)).toThrow(/unknown worker id/);
  });

  test("list keeps insertion order including candidates; matchable excludes them", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "alpha" });
    registry.addRemoteCandidate("peer-1", "omp", "beta");
    registry.addLocal({ id: "w2", kind: "omp", display: "gamma" });
    expect(registry.list().map((entry) => entry.id)).toEqual(["w1", "peer-1", "w2"]);
    expect(registry.matchable().map((entry) => entry.id)).toEqual(["w1", "w2"]);
  });

  test("get returns undefined for an unknown id", () => {
    const registry = new WorkerRegistry();
    expect(registry.get("nope")).toBeUndefined();
  });

  test("returned entries are snapshots that cannot corrupt the registry", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "alpha", capabilities: ["code"] });
    const entry = registry.get("w1")!;
    entry.display = "hacked";
    entry.trust = "candidate";
    entry.capabilities?.push("injected");
    const listed: WorkerEntry[] = registry.list();
    listed[0]!.display = "hacked-again";
    expect(registry.get("w1")?.display).toBe("alpha");
    expect(registry.get("w1")?.trust).toBe("local");
    expect(registry.get("w1")?.capabilities).toEqual(["code"]);
  });
});

describe("WorkerRegistry resolveMention", () => {
  test("exact display match is case-insensitive and trims whitespace", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "OpenCode" });
    expect(registry.resolveMention("opencode")?.id).toBe("w1");
    expect(registry.resolveMention("OPENCODE")?.id).toBe("w1");
    expect(registry.resolveMention(" OpenCode ")?.id).toBe("w1");
  });

  test("exact display wins over a longer display sharing the prefix", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "opencode" });
    registry.addLocal({ id: "w2", kind: "opencode", display: "opencode:devbox" });
    expect(registry.resolveMention("opencode")?.id).toBe("w1");
    expect(registry.resolveMention("opencode:devbox")?.id).toBe("w2");
  });

  test("a unique prefix hits a colon-form display", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "opencode:devbox" });
    expect(registry.resolveMention("opencode")?.id).toBe("w1");
  });

  test("prefix matching is case-insensitive", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "OpenCode:DevBox" });
    expect(registry.resolveMention("OPENCODE")?.id).toBe("w1");
  });

  test("an ambiguous prefix resolves to undefined", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "opencode:devbox" });
    registry.addLocal({ id: "w2", kind: "opencode", display: "opencode:prod" });
    expect(registry.resolveMention("opencode")).toBeUndefined();
  });

  test("prefix ambiguity is case-insensitive", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "OpenCode:devbox" });
    registry.addLocal({ id: "w2", kind: "opencode", display: "opencode:prod" });
    expect(registry.resolveMention("opencode")).toBeUndefined();
  });

  test("a non-prefix substring never hits (word boundary)", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "myopencodex" });
    expect(registry.resolveMention("opencode")).toBeUndefined();
    expect(registry.resolveMention("codex")).toBeUndefined();
  });

  test("an empty or blank mention resolves to undefined", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "alpha" });
    expect(registry.resolveMention("")).toBeUndefined();
    expect(registry.resolveMention("   ")).toBeUndefined();
  });

  test("an unknown mention resolves to undefined", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "alpha" });
    expect(registry.resolveMention("beta")).toBeUndefined();
  });

  test("offline workers still resolve (offline never reroutes)", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "alpha" });
    registry.setOnline("w1", false);
    expect(registry.resolveMention("alpha")?.id).toBe("w1");
  });

  test("a candidate exact display never resolves", () => {
    const registry = new WorkerRegistry();
    registry.addRemoteCandidate("peer-1", "opencode", "ghost");
    expect(registry.resolveMention("ghost")).toBeUndefined();
  });

  test("a candidate prefix twin does not create ambiguity for a local worker", () => {
    const registry = new WorkerRegistry();
    registry.addLocal({ id: "w1", kind: "opencode", display: "opencode:devbox" });
    registry.addRemoteCandidate("peer-1", "opencode", "opencode:prod");
    expect(registry.resolveMention("opencode")?.id).toBe("w1");
  });
});

describe("registryFromConfig", () => {
  test("maps config.yuyi.agents to trusted local entries without leaking tokens", () => {
    const config = YuyiConfigSchema.parse({
      hub: "ws://hub.example:8080",
      agents: [
        {
          name: "开发盒",
          agentId: "agent-uuid-1",
          token: "secret",
          match: { provider: "opencode/*" },
        },
        { name: "omp", agentId: "agent-uuid-2" },
      ],
    });
    const registry = registryFromConfig(config.agents);
    expect(registry.get("agent-uuid-1")).toEqual({
      id: "agent-uuid-1",
      kind: "opencode",
      display: "开发盒",
      trust: "local",
    });
    expect(registry.get("agent-uuid-1")).not.toHaveProperty("token");
    expect(registry.get("agent-uuid-2")?.kind).toBe("agent");
    expect(registry.matchable()).toHaveLength(2);
    expect(registry.resolveMention("开发盒")?.id).toBe("agent-uuid-1");
  });

  test("kind derives from the provider glob prefix", () => {
    const config = YuyiConfigSchema.parse({
      hub: "ws://hub.example:8080",
      agents: [
        { name: "a", agentId: "id-1", match: { provider: "claude/*" } },
        { name: "b", agentId: "id-2", match: { provider: "opencode/some-model" } },
        { name: "c", agentId: "id-3", match: { provider: "*" } },
        { name: "d", agentId: "id-4", match: { title: "some title" } },
      ],
    });
    const registry = registryFromConfig(config.agents);
    expect(registry.get("id-1")?.kind).toBe("claude");
    expect(registry.get("id-2")?.kind).toBe("opencode");
    expect(registry.get("id-3")?.kind).toBe("agent");
    expect(registry.get("id-4")?.kind).toBe("agent");
  });

  test("duplicate display names in config are rejected", () => {
    const config = YuyiConfigSchema.parse({
      hub: "ws://hub.example:8080",
      agents: [
        { name: "same", agentId: "id-1" },
        { name: "SAME", agentId: "id-2" },
      ],
    });
    expect(() => registryFromConfig(config.agents)).toThrow(/display already registered/);
  });

  test("an empty agents list yields an empty registry", () => {
    const registry = registryFromConfig([]);
    expect(registry.list()).toEqual([]);
    expect(registry.matchable()).toEqual([]);
  });
});
