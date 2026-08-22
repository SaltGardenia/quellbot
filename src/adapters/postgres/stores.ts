/**
 * Postgres-backed RunStore and GatewayTokenStore. Same invariants as the
 * in-memory adapters, now durable and safe across instances:
 *   - delivery-GUID dedup via a primary-key insert,
 *   - one active run per (repo, issue) via a partial unique index,
 *   - state-machine-guarded transitions inside a transaction,
 *   - atomic budget debit / call accounting in a single UPDATE.
 * Backed by the `postgres` driver against any Postgres (local, Supabase, ...).
 */
import type postgres from 'postgres';
import type {
  Alert,
  AlertStore,
  Activity,
  ActivityStore,
  ActivityKind,
  AlertType,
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
import { generateToken, sha256 } from '../../shared/crypto.ts';

type Sql = ReturnType<typeof postgres>;

/* eslint-disable @typescript-eslint/no-explicit-any */
function mapRun(r: any): RunRecord {
  return {
    id: r.id,
    installationId: BigInt(r.installation_id),
    repoId: BigInt(r.repo_id),
    issueNumber: r.issue_number,
    triggerEventId: r.trigger_event_id,
    status: r.status,
    subPhase: r.sub_phase,
    baseBranch: r.base_branch,
    baseSha: r.base_sha,
    branchName: r.branch_name,
    headSha: r.head_sha,
    prNumber: r.pr_number,
    progressCommentId: r.progress_comment_id ? Number(r.progress_comment_id) : null,
    model: r.model,
    budgetCents: r.budget_cents,
    costCents: r.cost_cents,
    timeoutS: r.timeout_s,
    policyVerdict: r.policy_verdict,
    report: r.report,
    errorCode: r.error_code,
    abortReason: r.abort_reason,
    supersededBy: r.superseded_by,
    createdAt: new Date(r.created_at),
    finishedAt: r.finished_at ? new Date(r.finished_at) : null,
  };
}

const ACTIVE = ['queued', 'preparing', 'running', 'policy_check', 'publishing'];

export class PgRunStore implements RunStore {
  constructor(private readonly sql: Sql) {}

  async claimDelivery(deliveryGuid: string): Promise<boolean> {
    const rows = await this.sql`
      insert into trigger_deliveries (delivery_guid) values (${deliveryGuid})
      on conflict do nothing returning delivery_guid`;
    return rows.length > 0;
  }

  async recordTriggerEvent(ev: NewTriggerEvent): Promise<{ id: string }> {
    const rows = await this.sql`
      insert into trigger_events
        (delivery_guid, repo_id, issue_number, source, actor_id, actor_login, actor_permission, guidance, verdict, refusal_detail, run_id)
      values
        (${ev.deliveryGuid}, ${String(ev.repoId)}, ${ev.issueNumber}, ${ev.source}, ${String(ev.actorId)}, ${ev.actorLogin},
         ${ev.actorPermission ?? null}, ${ev.guidance ?? null}, ${ev.verdict}, ${ev.refusalDetail ?? null}, ${ev.runId ?? null})
      returning id`;
    return { id: String(rows[0]!['id']) };
  }

  async insertRunIfNoActive(run: NewRun): Promise<InsertRunResult> {
    try {
      const rows = await this.sql`
        insert into runs (installation_id, repo_id, issue_number, trigger_event_id, base_branch, model, budget_cents, timeout_s)
        values (${String(run.installationId)}, ${String(run.repoId)}, ${run.issueNumber}, ${run.triggerEventId}, ${run.baseBranch}, ${run.model}, ${run.budgetCents}, ${run.timeoutS})
        returning *`;
      return { kind: 'created', run: mapRun(rows[0]) };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        const active = await this.sql`
          select id from runs where repo_id = ${String(run.repoId)} and issue_number = ${run.issueNumber}
          and status in ${this.sql(ACTIVE)} limit 1`;
        if (active[0]) return { kind: 'coalesced', activeRunId: String(active[0]['id']) };
      }
      throw err;
    }
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const rows = await this.sql`select * from runs where id = ${runId}`;
    return rows[0] ? mapRun(rows[0]) : null;
  }

  async setProgressComment(runId: string, commentId: number): Promise<void> {
    await this.sql`update runs set progress_comment_id = ${commentId} where id = ${runId}`;
  }

  async addCost(runId: string, costCents: number): Promise<void> {
    await this.sql`update runs set cost_cents = cost_cents + ${costCents} where id = ${runId}`;
  }

  async setBaseSha(runId: string, baseSha: string): Promise<void> {
    await this.sql`update runs set base_sha = ${baseSha} where id = ${runId}`;
  }

  async transitionRun(runId: string, to: RunStatus, patch: Partial<RunRecord> = {}, detail: Record<string, unknown> = {}): Promise<RunRecord> {
    return this.sql.begin(async (tx) => {
      const cur = await tx`select status from runs where id = ${runId} for update`;
      if (!cur[0]) throw new Error(`run ${runId} not found`);
      const from = cur[0]['status'] as RunStatus;
      assertTransition(from, to);
      const cols: Record<string, unknown> = { status: to };
      if (patch.subPhase !== undefined) cols['sub_phase'] = patch.subPhase;
      if (patch.baseSha !== undefined) cols['base_sha'] = patch.baseSha;
      if (patch.branchName !== undefined) cols['branch_name'] = patch.branchName;
      if (patch.headSha !== undefined) cols['head_sha'] = patch.headSha;
      if (patch.prNumber !== undefined) cols['pr_number'] = patch.prNumber;
      if (patch.progressCommentId !== undefined) cols['progress_comment_id'] = patch.progressCommentId;
      if (patch.policyVerdict !== undefined) cols['policy_verdict'] = this.sql.json(patch.policyVerdict as never);
      if (patch.report !== undefined) cols['report'] = this.sql.json(patch.report as never);
      if (patch.errorCode !== undefined) cols['error_code'] = patch.errorCode;
      if (!isActive(to)) cols['finished_at'] = new Date();
      const rows = await tx`update runs set ${tx(cols)} where id = ${runId} returning *`;
      await tx`insert into run_events (run_id, kind, detail) values (${runId}, 'state_change', ${tx.json({ from, to, ...detail } as never)})`;
      return mapRun(rows[0]);
    });
  }

  async monthlySpend(installationId: bigint, month: string): Promise<number> {
    const { start, end } = monthRangeUtc(month);
    const rows = await this.sql`
      select coalesce(sum(cost_cents), 0)::int as total from runs
      where installation_id = ${String(installationId)} and finished_at is not null
      and finished_at >= ${start} and finished_at < ${end}`;
    return Number(rows[0]?.['total'] ?? 0);
  }

  async appendEvent(runId: string, kind: string, detail: Record<string, unknown>): Promise<void> {
    await this.sql`insert into run_events (run_id, kind, detail) values (${runId}, ${kind}, ${this.sql.json(detail as never)})`;
  }

  async bumpCounter(name: CounterName): Promise<void> {
    await this.sql`
      insert into counters (day, name, value) values (current_date, ${name}, 1)
      on conflict (day, name) do update set value = counters.value + 1`;
  }

  async recordAbort(runId: string, reason: string): Promise<void> {
    await this.sql`update runs set abort_reason = ${reason} where id = ${runId}`;
  }

  async listRuns(limit = 100): Promise<RunRecord[]> {
    const rows = await this.sql`select * from runs order by created_at desc limit ${limit}`;
    return rows.map(mapRun);
  }

  async counterSnapshot(): Promise<Record<string, number>> {
    const rows = await this.sql`select name, sum(value)::int as value from counters group by name`;
    return Object.fromEntries(rows.map((r: any) => [r.name, r.value]));
  }

  async listRunEvents(runId: string, limit = 50): Promise<Array<{ ts: Date; kind: string; detail: Record<string, unknown> }>> {
    const rows = await this.sql`select ts, kind, detail from run_events where run_id = ${runId} order by ts asc limit ${limit}`;
    return rows.map((r: any) => ({ ts: new Date(r.ts), kind: r.kind as string, detail: (r.detail ?? {}) as Record<string, unknown> }));
  }

  async rememberRepoName(repoId: bigint, fullName: string): Promise<void> {
    await this.sql`
      insert into repo_names (repo_id, full_name) values (${String(repoId)}, ${fullName})
      on conflict (repo_id) do update set full_name = excluded.full_name`;
  }

  async repoNameMap(): Promise<Record<string, string>> {
    const rows = await this.sql`select repo_id, full_name from repo_names`;
    return Object.fromEntries(rows.map((r: any) => [String(r.repo_id), r.full_name as string]));
  }
}

export class PgGatewayTokenStore implements GatewayTokenStore {
  constructor(private readonly sql: Sql) {}

  async mint(runId: string, budgetCents: number, expiresAt: Date): Promise<{ token: string }> {
    const token = generateToken();
    await this.sql`
      insert into gateway_tokens (token_hash, run_id, budget_cents, expires_at)
      values (${sha256(token)}, ${runId}, ${budgetCents}, ${expiresAt})`;
    return { token };
  }

  async lookup(tokenHash: Uint8Array) {
    const rows = await this.sql`select * from gateway_tokens where token_hash = ${Buffer.from(tokenHash)}`;
    const r = rows[0];
    if (!r) return null;
    return {
      runId: r['run_id'] as string,
      budgetCents: r['budget_cents'] as number,
      spentCents: r['spent_cents'] as number,
      callCount: r['call_count'] as number,
      revoked: r['revoked'] as boolean,
      expiresAt: new Date(r['expires_at'] as string),
    };
  }

  async record(tokenHash: Uint8Array, costCents: number) {
    const rows = await this.sql`
      update gateway_tokens set spent_cents = spent_cents + ${costCents}, call_count = call_count + 1
      where token_hash = ${Buffer.from(tokenHash)} and not revoked and expires_at > now()
      returning spent_cents, call_count, budget_cents`;
    const r = rows[0];
    return r ? { spentCents: r['spent_cents'] as number, callCount: r['call_count'] as number, budgetCents: r['budget_cents'] as number } : null;
  }

  async debit(tokenHash: Uint8Array, costCents: number): Promise<{ ok: true; spentCents: number } | { ok: false; reason: 'budget' | 'revoked' | 'missing' | 'expired' }> {
    const rows = await this.sql`select * from gateway_tokens where token_hash = ${Buffer.from(tokenHash)}`;
    const r = rows[0];
    if (!r) return { ok: false, reason: 'missing' };
    if (new Date(r['expires_at'] as string).getTime() < Date.now()) return { ok: false, reason: 'expired' };
    const result = applyDebit(
      { budgetCents: r['budget_cents'] as number, spentCents: r['spent_cents'] as number, revoked: r['revoked'] as boolean },
      costCents,
    );
    if (!result.ok) return { ok: false, reason: result.reason };
    await this.sql`update gateway_tokens set spent_cents = ${result.spentCents} where token_hash = ${Buffer.from(tokenHash)}`;
    return { ok: true, spentCents: result.spentCents };
  }

  async revoke(runId: string): Promise<void> {
    await this.sql`update gateway_tokens set revoked = true where run_id = ${runId}`;
  }
}


export class PgAlertStore implements AlertStore {
  constructor(private readonly sql: Sql) {}

  async raise(a: { account: string; type: AlertType; message: string; repo?: string; runId?: string }): Promise<Alert> {
    const rows = await this.sql`
      insert into alerts (account, type, message, repo, run_id)
      values (${a.account.toLowerCase()}, ${a.type}, ${a.message}, ${a.repo ?? null}, ${a.runId ?? null})
      returning *`;
    return rowToAlert(rows[0]!);
  }
  async list(account: string, limit = 100): Promise<Alert[]> {
    const rows = await this.sql`select * from alerts where account = ${account.toLowerCase()} order by created_at desc limit ${limit}`;
    return rows.map(rowToAlert);
  }
  async unreadCount(account: string): Promise<number> {
    const rows = await this.sql`select count(*)::int as n from alerts where account = ${account.toLowerCase()} and read_at is null`;
    return rows[0]!['n'] as number;
  }
  async dismiss(account: string, id: string): Promise<void> {
    await this.sql`update alerts set read_at = now() where id = ${id} and account = ${account.toLowerCase()}`; // account in WHERE = isolation
  }
  async lastEmailedAt(account: string, type: AlertType): Promise<Date | null> {
    const rows = await this.sql`select email_sent_at from alerts where account = ${account.toLowerCase()} and type = ${type} and email_sent_at is not null order by email_sent_at desc limit 1`;
    return rows[0] ? new Date(rows[0]['email_sent_at'] as string) : null;
  }
  async markEmailed(id: string): Promise<void> {
    await this.sql`update alerts set email_sent_at = now() where id = ${id}`;
  }
}

export class PgActivityStore implements ActivityStore {
  constructor(private readonly sql: Sql) {}
  async record(a: Omit<Activity, 'id' | 'createdAt'>): Promise<void> {
    await this.sql`insert into activity (account, repo, kind, ref, pr_number, cost_cents, model, note, url)
      values (${a.account.toLowerCase()}, ${a.repo}, ${a.kind}, ${a.ref}, ${a.prNumber ?? null}, ${a.costCents}, ${a.model}, ${a.note}, ${a.url ?? null})`;
  }
  async list(account: string, limit = 100): Promise<Activity[]> {
    const rows = await this.sql`select * from activity where account = ${account.toLowerCase()} order by created_at desc limit ${limit}`;
    return rows.map(rowToActivity);
  }
  async monthlySpend(account: string, month: string): Promise<number> {
    const { start, end } = monthRangeUtc(month);
    const rows = await this.sql`
      select coalesce(sum(cost_cents), 0)::int as total from activity
      where account = ${account.toLowerCase()}
      and created_at >= ${start} and created_at < ${end}`;
    return Number(rows[0]?.['total'] ?? 0);
  }
}

/** UTC half-open [start, next-month) range for a 'YYYY-MM' key. Sargable (an
 * index on the timestamp column applies) and unambiguous across timestamp vs
 * timestamptz, unlike a to_char(... 'YYYY-MM') predicate rendered in session TZ.
 * Rejects a malformed key with a legible error rather than a RangeError deep in
 * `toISOString()` (and rules out the 2-digit-year legacy-Date surprise). */
export function monthRangeUtc(month: string): { start: string; end: string } {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) throw new Error(`monthRangeUtc: expected a 'YYYY-MM' key, got '${month}'`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  if (m < 1 || m > 12) throw new Error(`monthRangeUtc: month out of range in '${month}'`);
  return {
    start: new Date(Date.UTC(y, m - 1, 1)).toISOString(),
    end: new Date(Date.UTC(y, m, 1)).toISOString(),
  };
}

function rowToActivity(r: Record<string, unknown>): Activity {
  return {
    id: String(r['id']),
    account: r['account'] as string,
    repo: r['repo'] as string,
    kind: r['kind'] as ActivityKind,
    ref: r['ref'] as string,
    ...(r['pr_number'] != null ? { prNumber: r['pr_number'] as number } : {}),
    costCents: (r['cost_cents'] as number) ?? 0,
    model: r['model'] as string,
    note: r['note'] as string,
    ...(r['url'] ? { url: r['url'] as string } : {}),
    createdAt: new Date(r['created_at'] as string),
  };
}

function rowToAlert(r: Record<string, unknown>): Alert {
  return {
    id: String(r['id']),
    account: r['account'] as string,
    type: r['type'] as AlertType,
    message: r['message'] as string,
    ...(r['repo'] ? { repo: r['repo'] as string } : {}),
    ...(r['run_id'] ? { runId: r['run_id'] as string } : {}),
    createdAt: new Date(r['created_at'] as string),
    ...(r['read_at'] ? { readAt: new Date(r['read_at'] as string) } : {}),
    ...(r['email_sent_at'] ? { emailSentAt: new Date(r['email_sent_at'] as string) } : {}),
  };
}
