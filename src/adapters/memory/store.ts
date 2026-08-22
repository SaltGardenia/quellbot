/**
 * In-memory implementations of RunStore and GatewayTokenStore. These are real,
 * correct adapters (used by tests and by `dev` mode before Postgres is wired),
 * and they encode the same invariants the Postgres adapter must enforce:
 * delivery-GUID dedup, one active run per (repo, issue), state-machine-guarded
 * transitions, and an atomic budget debit.
 */
import type {
  Alert,
  AlertStore,
  AlertType,
  Activity,
  ActivityStore,
  GatewayTokenStore,
  InsertRunResult,
  NewRun,
  NewTriggerEvent,
  RunRecord,
  RunStore,
} from '../../ports/index.ts';
import type { CounterName, RunStatus } from '../../domain/types.ts';
import { isActive } from '../../domain/types.ts';
import { assertTransition } from '../../domain/state-machine.ts';
import { applyDebit } from '../../domain/budget.ts';
import { sha256Hex, generateToken } from '../../shared/crypto.ts';
import type { Clock } from '../../ports/index.ts';

interface RunEvent {
  ts: Date;
  kind: string;
  detail: Record<string, unknown>;
}

export class MemoryRunStore implements RunStore {
  private seq = 0;
  private readonly claimedDeliveries = new Set<string>();
  private readonly triggerEvents = new Map<string, NewTriggerEvent>();
  private readonly runs = new Map<string, RunRecord>();
  private readonly activeKey = new Map<string, string>(); // `${repoId}:${issue}` -> runId
  private readonly events = new Map<string, RunEvent[]>();
  private readonly repoNames = new Map<string, string>();
  readonly counters = new Map<CounterName, number>();

  constructor(private readonly clock: Clock) {}

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  async claimDelivery(deliveryGuid: string): Promise<boolean> {
    if (this.claimedDeliveries.has(deliveryGuid)) return false;
    this.claimedDeliveries.add(deliveryGuid);
    return true;
  }

  async recordTriggerEvent(ev: NewTriggerEvent): Promise<{ id: string }> {
    const id = this.id('te');
    this.triggerEvents.set(id, ev);
    return { id };
  }

  async insertRunIfNoActive(run: NewRun): Promise<InsertRunResult> {
    const key = `${run.repoId}:${run.issueNumber}`;
    const active = this.activeKey.get(key);
    if (active) return { kind: 'coalesced', activeRunId: active };
    const id = this.id('run');
    const record: RunRecord = {
      id,
      installationId: run.installationId,
      repoId: run.repoId,
      issueNumber: run.issueNumber,
      triggerEventId: run.triggerEventId,
      status: 'queued',
      subPhase: null,
      baseBranch: run.baseBranch,
      baseSha: null,
      branchName: null,
      headSha: null,
      prNumber: null,
      progressCommentId: null,
      model: run.model,
      budgetCents: run.budgetCents,
      costCents: 0,
      timeoutS: run.timeoutS,
      policyVerdict: null,
      report: null,
      errorCode: null,
      abortReason: null,
      supersededBy: null,
      createdAt: this.clock.now(),
      finishedAt: null,
    };
    this.runs.set(id, record);
    this.activeKey.set(key, id);
    this.events.set(id, []);
    return { kind: 'created', run: structuredClone(record) };
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const r = this.runs.get(runId);
    return r ? structuredClone(r) : null;
  }

  async setProgressComment(runId: string, commentId: number): Promise<void> {
    const r = this.mustGet(runId);
    r.progressCommentId = commentId;
  }

  async addCost(runId: string, costCents: number): Promise<void> {
    const r = this.mustGet(runId);
    r.costCents += costCents;
  }

  async setBaseSha(runId: string, baseSha: string): Promise<void> {
    const r = this.mustGet(runId);
    r.baseSha = baseSha;
  }

  async transitionRun(
    runId: string,
    to: RunStatus,
    patch: Partial<RunRecord> = {},
    detail: Record<string, unknown> = {},
  ): Promise<RunRecord> {
    const r = this.mustGet(runId);
    assertTransition(r.status, to);
    const from = r.status;
    Object.assign(r, patch, { status: to });
    if (!isActive(to)) {
      r.finishedAt = this.clock.now();
      this.activeKey.delete(`${r.repoId}:${r.issueNumber}`);
    }
    this.events.get(runId)!.push({ ts: this.clock.now(), kind: 'state_change', detail: { from, to, ...detail } });
    return structuredClone(r);
  }

  async monthlySpend(installationId: bigint, month: string): Promise<number> {
    let total = 0;
    for (const r of this.runs.values()) {
      if (r.installationId !== installationId || !r.finishedAt) continue;
      const key = `${r.finishedAt.getUTCFullYear()}-${String(r.finishedAt.getUTCMonth() + 1).padStart(2, '0')}`;
      if (key === month) total += r.costCents;
    }
    return total;
  }

  async appendEvent(runId: string, kind: string, detail: Record<string, unknown>): Promise<void> {
    this.events.get(runId)?.push({ ts: this.clock.now(), kind, detail });
  }

  async bumpCounter(name: CounterName): Promise<void> {
    this.counters.set(name, (this.counters.get(name) ?? 0) + 1);
  }

  async recordAbort(runId: string, reason: string): Promise<void> {
    const r = this.runs.get(runId);
    if (r) r.abortReason = reason;
  }

  async listRuns(limit = 100): Promise<RunRecord[]> {
    return [...this.runs.values()]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }

  async counterSnapshot(): Promise<Record<string, number>> {
    return Object.fromEntries(this.counters);
  }

  async listRunEvents(runId: string, limit = 50): Promise<Array<{ ts: Date; kind: string; detail: Record<string, unknown> }>> {
    return (this.events.get(runId) ?? []).slice(-limit).map((e) => ({ ts: e.ts, kind: e.kind, detail: e.detail }));
  }
  async rememberRepoName(repoId: bigint, fullName: string): Promise<void> {
    this.repoNames.set(String(repoId), fullName);
  }
  async repoNameMap(): Promise<Record<string, string>> {
    return Object.fromEntries(this.repoNames);
  }

  /** Test/introspection helper. */
  eventsFor(runId: string): readonly RunEvent[] {
    return this.events.get(runId) ?? [];
  }

  private mustGet(runId: string): RunRecord {
    const r = this.runs.get(runId);
    if (!r) throw new Error(`run ${runId} not found`);
    return r;
  }
}

interface TokenRow {
  runId: string;
  budgetCents: number;
  spentCents: number;
  callCount: number;
  revoked: boolean;
  expiresAt: Date;
}

export class MemoryGatewayTokenStore implements GatewayTokenStore {
  private readonly byHash = new Map<string, TokenRow>();

  constructor(private readonly clock: Clock) {}

  async mint(runId: string, budgetCents: number, expiresAt: Date): Promise<{ token: string }> {
    const token = generateToken();
    this.byHash.set(sha256Hex(token), { runId, budgetCents, spentCents: 0, callCount: 0, revoked: false, expiresAt });
    return { token };
  }

  async lookup(tokenHash: Uint8Array): Promise<TokenRow | null> {
    const row = this.byHash.get(Buffer.from(tokenHash).toString('hex'));
    return row ? { ...row } : null;
  }

  async record(
    tokenHash: Uint8Array,
    costCents: number,
  ): Promise<{ spentCents: number; callCount: number; budgetCents: number } | null> {
    const row = this.byHash.get(Buffer.from(tokenHash).toString('hex'));
    if (!row || row.revoked || row.expiresAt.getTime() < this.clock.now().getTime()) return null;
    row.spentCents += costCents;
    row.callCount += 1;
    return { spentCents: row.spentCents, callCount: row.callCount, budgetCents: row.budgetCents };
  }

  async debit(
    tokenHash: Uint8Array,
    costCents: number,
  ): Promise<{ ok: true; spentCents: number } | { ok: false; reason: 'budget' | 'revoked' | 'missing' | 'expired' }> {
    const hex = Buffer.from(tokenHash).toString('hex');
    const row = this.byHash.get(hex);
    if (!row) return { ok: false, reason: 'missing' };
    if (row.expiresAt.getTime() < this.clock.now().getTime()) return { ok: false, reason: 'expired' };
    const result = applyDebit(row, costCents);
    if (!result.ok) return { ok: false, reason: result.reason };
    row.spentCents = result.spentCents; // atomic in the Postgres adapter (single UPDATE)
    return { ok: true, spentCents: result.spentCents };
  }

  async revoke(runId: string): Promise<void> {
    for (const row of this.byHash.values()) {
      if (row.runId === runId) row.revoked = true;
    }
  }
}

/** A trivial real-time clock; tests inject a fixed one instead. */
export class MemoryAlertStore implements AlertStore {
  private seq = 0;
  private readonly rows: Alert[] = [];
  constructor(private readonly clock: Clock) {}

  async raise(a: { account: string; type: AlertType; message: string; repo?: string; runId?: string }): Promise<Alert> {
    const alert: Alert = {
      id: String(++this.seq),
      account: a.account.toLowerCase(),
      type: a.type,
      message: a.message,
      ...(a.repo ? { repo: a.repo } : {}),
      ...(a.runId ? { runId: a.runId } : {}),
      createdAt: this.clock.now(),
    };
    this.rows.push(alert);
    return alert;
  }
  async list(account: string, limit = 100): Promise<Alert[]> {
    const key = account.toLowerCase();
    return this.rows.filter((r) => r.account === key).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit);
  }
  async unreadCount(account: string): Promise<number> {
    const key = account.toLowerCase();
    return this.rows.filter((r) => r.account === key && !r.readAt).length;
  }
  async dismiss(account: string, id: string): Promise<void> {
    const key = account.toLowerCase();
    const r = this.rows.find((x) => x.id === id && x.account === key); // account in the predicate = isolation
    if (r && !r.readAt) r.readAt = this.clock.now();
  }
  async lastEmailedAt(account: string, type: AlertType): Promise<Date | null> {
    const key = account.toLowerCase();
    const sent = this.rows.filter((r) => r.account === key && r.type === type && r.emailSentAt).sort((a, b) => b.emailSentAt!.getTime() - a.emailSentAt!.getTime());
    return sent[0]?.emailSentAt ?? null;
  }
  async markEmailed(id: string): Promise<void> {
    const r = this.rows.find((x) => x.id === id);
    if (r) r.emailSentAt = this.clock.now();
  }
}

export class MemoryActivityStore implements ActivityStore {
  private seq = 0;
  private readonly rows: Activity[] = [];
  constructor(private readonly clock: Clock) {}
  async record(a: Omit<Activity, 'id' | 'createdAt'>): Promise<void> {
    this.rows.push({ ...a, account: a.account.toLowerCase(), id: 'a' + ++this.seq, createdAt: this.clock.now() });
  }
  async list(account: string, limit = 100): Promise<Activity[]> {
    const key = account.toLowerCase();
    return this.rows.filter((r) => r.account === key).sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime()).slice(0, limit);
  }
  async monthlySpend(account: string, month: string): Promise<number> {
    const key = account.toLowerCase();
    let total = 0;
    for (const r of this.rows) {
      if (r.account !== key) continue;
      const m = `${r.createdAt.getUTCFullYear()}-${String(r.createdAt.getUTCMonth() + 1).padStart(2, '0')}`;
      if (m === month) total += r.costCents;
    }
    return total;
  }
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}
