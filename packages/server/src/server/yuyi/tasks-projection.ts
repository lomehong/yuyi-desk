import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type ProjectionEffectKind = "deliver" | "sse" | "notify" | "release";

export interface ProjectionEffect {
  kind: ProjectionEffectKind;
  key: string;
  payload?: unknown;
}

export interface PendingEffect extends ProjectionEffect {
  seq: number;
}

export interface ProjectionRow {
  taskId: string;
  seq: number;
  threadKey?: string;
  title?: string;
  groupKey?: string;
  mandate?: {
    strength: string;
    scope: string;
    basis: string;
    routerReason?: string;
    originTriggerId?: string;
  };
  stage: string;
  stageHistory?: Array<{ from: string; to: string; cause?: string; at: number }>;
  parentTaskId?: string;
  assignments?: Array<{
    workerId: string;
    replyTo: string;
    state: string;
    startedAt?: number;
    endedAt?: number;
    outcome?: string;
  }>;
  reports?: Array<{ workerId: string; kind: string; text: string; at: number }>;
  pendingQuestion?: {
    cause: string;
    question: string;
    options?: Array<{ label: string; action: string }>;
    askedAt: number;
    expiresAt?: number;
    answeredAt?: number;
  };
  effectMarks: Record<ProjectionEffectKind, number>;
  pendingEffects?: PendingEffect[];
  createdAt: number;
  endedAt?: number;
  closedAt?: number;
  closedReason?: string;
  stalledAt?: number;
  lastTurnAt?: number;
  /** v3 G27：Owner 最近一条追问时间（ownerMessageSinceReport 的真实数据源） */
  lastOwnerMessageAt?: number;
  approvalRef?: { approvalId: string; state: string };
}

export type ProjectionPatch = Partial<ProjectionRow> | ((row: ProjectionRow) => ProjectionRow);

interface JournalLine {
  seq: number;
  at: number;
  taskId: string;
  row: ProjectionRow;
}

interface Snapshot {
  watermark: number;
  rows: ProjectionRow[];
}

/**
 * 工单投影 Store（v3 §5.1a）：投影持久化主体，可从 core 任务记录清空重建。
 * jsonl 每行单调 seq；快照 250ms debounce tmp+rename；加载=快照+回放 seq>水位；
 * 单写者串行队列；副作用意图随行的 pendingEffects 落盘，markEffectDone 推进水位。
 */
export class TasksProjectionStore {
  private readonly rows = new Map<string, ProjectionRow>();
  private readonly dir: string;
  private readonly jsonlPath: string;
  private readonly snapshotPath: string;
  private readonly now: () => number;
  private readonly snapshotDebounceMs: number;
  private readonly onCorruptLine: (line: string) => void;
  private seqCounter = 0;
  private tail: Promise<void> = Promise.resolve();
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: {
    dir: string;
    now?: () => number;
    snapshotDebounceMs?: number;
    onCorruptLine?: (line: string) => void;
  }) {
    this.dir = opts.dir;
    this.jsonlPath = join(opts.dir, "tasks-projection.jsonl");
    this.snapshotPath = join(opts.dir, "tasks-projection.json");
    this.now = opts.now ?? Date.now;
    this.snapshotDebounceMs = opts.snapshotDebounceMs ?? 250;
    this.onCorruptLine = opts.onCorruptLine ?? (() => {});
  }

  get lastSeq(): number {
    return this.seqCounter;
  }

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    let watermark = 0;
    try {
      const snapshot = JSON.parse(await readFile(this.snapshotPath, "utf8")) as Snapshot;
      for (const row of snapshot.rows) this.rows.set(row.taskId, row);
      watermark = snapshot.watermark;
      this.seqCounter = watermark;
    } catch {
      // 快照缺失/损坏：从 jsonl 全量回放
    }
    let content: string;
    try {
      content = await readFile(this.jsonlPath, "utf8");
    } catch {
      return;
    }
    for (const line of content.split("\n")) {
      if (line.trim() === "") continue;
      let parsed: JournalLine;
      try {
        parsed = JSON.parse(line) as JournalLine;
      } catch {
        this.onCorruptLine(line);
        continue;
      }
      if (parsed.seq <= watermark) continue;
      this.rows.set(parsed.taskId, parsed.row);
      this.seqCounter = Math.max(this.seqCounter, parsed.seq);
    }
  }

  get(taskId: string): ProjectionRow | undefined {
    return this.rows.get(taskId);
  }

  list(filter: { since?: number } = {}): ProjectionRow[] {
    const since = filter.since ?? 0;
    return [...this.rows.values()].filter((row) => row.seq > since).sort((a, b) => a.seq - b.seq);
  }

  update(
    taskId: string,
    patch: ProjectionPatch,
    opts: { effects?: ProjectionEffect[] } = {},
  ): Promise<ProjectionRow> {
    return this.enqueue(async () => {
      const current = this.rows.get(taskId);
      const base: ProjectionRow = current ?? {
        taskId,
        seq: 0,
        stage: "working",
        effectMarks: { deliver: 0, sse: 0, notify: 0, release: 0 },
        createdAt: this.now(),
      };
      const merged = typeof patch === "function" ? patch(base) : { ...base, ...patch };
      const seq = ++this.seqCounter;
      const row: ProjectionRow = { ...merged, taskId, seq };
      if (opts.effects?.length) {
        row.pendingEffects = [
          ...(row.pendingEffects ?? []),
          ...opts.effects.map((effect) => ({ ...effect, seq })),
        ];
      }
      this.rows.set(taskId, row);
      await this.appendLine({ seq, at: this.now(), taskId, row });
      this.scheduleSnapshot();
      return row;
    });
  }

  markEffectDone(taskId: string, kind: ProjectionEffectKind, seq: number): Promise<void> {
    return this.enqueue(async () => {
      const row = this.rows.get(taskId);
      if (!row) return;
      const next: ProjectionRow = {
        ...row,
        effectMarks: { ...row.effectMarks, [kind]: Math.max(row.effectMarks[kind], seq) },
        pendingEffects: (row.pendingEffects ?? []).filter(
          (effect) => !(effect.kind === kind && effect.seq <= seq),
        ),
      };
      this.rows.set(taskId, next);
      // 水位行复用当前 seq（回放 last-wins，不推进全局游标）
      await this.appendLine({ seq: row.seq, at: this.now(), taskId, row: next });
      this.scheduleSnapshot();
    });
  }

  pendingEffects(): Array<PendingEffect & { taskId: string }> {
    return [...this.rows.values()].flatMap((row) =>
      (row.pendingEffects ?? []).map((effect) => ({ ...effect, taskId: row.taskId })),
    );
  }

  async flushSnapshot(): Promise<void> {
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    return this.enqueue(async () => {
      const snapshot: Snapshot = { watermark: this.seqCounter, rows: [...this.rows.values()] };
      const tmp = `${this.snapshotPath}.tmp`;
      await writeFile(tmp, JSON.stringify(snapshot), "utf8");
      await rename(tmp, this.snapshotPath);
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async appendLine(line: JournalLine): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(this.jsonlPath, `${JSON.stringify(line)}\n`, "utf8");
  }

  private scheduleSnapshot(): void {
    // debounce≤0 = 禁用自动快照（测试/手动模式）；jsonl 仍是持久真相，快照只是加速缓存
    if (this.snapshotDebounceMs <= 0 || this.snapshotTimer) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      // 关闭/清理期目录可能已移除：快照失败不丢数据（jsonl 回放兜底），不做未handled拒绝
      void this.flushSnapshot().catch(() => {});
    }, this.snapshotDebounceMs);
    this.snapshotTimer.unref?.();
  }
}
