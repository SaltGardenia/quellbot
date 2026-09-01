/**
 * What the Pulse tiles say.
 *
 * A delta beside a number is a claim about that number. These pin the two
 * places where the tile and its delta could quietly measure different things:
 * a rate compared against counts, and a total of two ledgers compared against
 * one of them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { viewAdminPulse } from '../src/server/admin-views.ts';
import type { AdminPulse } from '../src/domain/admin.ts';
import type { AdminPlans } from '../src/server/admin-data.ts';
import { fillDays } from '../src/domain/admin.ts';

const NOW = new Date('2026-09-01T12:00:00Z');

function pulse(over: {
  runs?: Partial<AdminPulse['runs']>;
  activity?: Partial<AdminPulse['activity']>;
  signups?: Partial<AdminPulse['signups']>;
} = {}): AdminPulse {
  return {
    signups: { total: 0, deleted: 0, window: 0, prevWindow: 0, daily: fillDays([], 30, NOW), ...over.signups },
    runs: {
      window: 0, prevWindow: 0, failedWindow: 0, failedPrevWindow: 0, prsWindow: 0, costCentsWindow: 0,
      daily: fillDays([], 30, NOW), failedDaily: fillDays([], 30, NOW), ...over.runs,
    },
    activity: { window: 0, prevWindow: 0, costCentsWindow: 0, ...over.activity },
    activeAccounts: 0,
    recentSignups: [],
    recentFailures: [],
    errorBuckets: [],
  };
}

const PLANS: AdminPlans = {
  byPlan: {}, pro: 0, free: 0, mrrCents: 0, needsAttention: 0, cancelling: 0, renewingSoon: 0,
};

/** The delta chip that follows a tile's value, if it has one. */
function deltaAfter(html: string, value: string): string | null {
  const i = html.indexOf(`<span class="statnum">${value}</span>`);
  if (i < 0) return null;
  const m = /^<span class="delta [^"]*">([^<]*)<\/span>/.exec(html.slice(i + `<span class="statnum">${value}</span>`.length));
  return m ? m[1]! : null;
}

test('pulse: a steady failure rate on doubled volume is not a doubling', () => {
  // 10 of 100, then 20 of 200. Same health. Comparing the counts would call it
  // +100% and send the operator looking for a regression that is not there.
  const html = viewAdminPulse(
    pulse({ runs: { window: 200, prevWindow: 100, failedWindow: 20, failedPrevWindow: 10 } }),
    PLANS,
    30,
  );
  assert.match(html, /<span class="statnum">10%<\/span>/);
  assert.equal(deltaAfter(html, '10%'), null, 'the rate did not move, so there is no delta');
});

test('pulse: a rate that really worsened says so', () => {
  const html = viewAdminPulse(
    pulse({ runs: { window: 100, prevWindow: 100, failedWindow: 20, failedPrevWindow: 10 } }),
    PLANS,
    30,
  );
  assert.match(html, /<span class="statnum">20%<\/span>/);
  assert.equal(deltaAfter(html, '20%'), '+100%');
  // More failures is bad news, so the chip must not read as healthy.
  assert.match(html, /<span class="delta bad">\+100%<\/span>/);
});

test('pulse: Work counts both ledgers, and so does its delta', () => {
  // Fix runs flat, review/triage/reply doubled. The value moves from 30 to 40,
  // so the delta has to move with it rather than reporting the runs alone.
  const html = viewAdminPulse(
    pulse({ runs: { window: 20, prevWindow: 20 }, activity: { window: 20, prevWindow: 10 } }),
    PLANS,
    30,
  );
  assert.match(html, /<span class="statnum">40<\/span>/);
  assert.equal(deltaAfter(html, '40'), '+33%');
});

test('pulse: a first window with nothing before it shows the change, not an infinite one', () => {
  const html = viewAdminPulse(pulse({ signups: { window: 5, prevWindow: 0, total: 5 } }), PLANS, 30);
  assert.equal(deltaAfter(html, '5'), '+5');
});

test('pulse: an empty deployment renders without dividing by zero', () => {
  const html = viewAdminPulse(pulse(), PLANS, 30);
  assert.match(html, /<span class="statnum">0%<\/span>/);
  assert.doesNotMatch(html, /NaN|Infinity/);
});

test('pulse: another tenant\'s repository name cannot inject markup', () => {
  const p = pulse();
  const hostile = {
    id: 'r1', installationId: 1n, repo: '<img src=x onerror=alert(1)>/evil', issueNumber: 1,
    status: 'policy_blocked', subPhase: null, model: 'claude-sonnet-5', costCents: 0,
    prNumber: null, prState: null, errorCode: '<script>alert(2)</script>',
    createdAt: NOW, finishedAt: NOW,
  };
  const html = viewAdminPulse({ ...p, recentFailures: [hostile] }, PLANS, 30);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>alert\(2\)/);
  assert.match(html, /&lt;img src=x/);
});

test('pulse: a rate with no previous window says how many points, not just a number', () => {
  const html = viewAdminPulse(
    pulse({ runs: { window: 20, prevWindow: 0, failedWindow: 3, failedPrevWindow: 0 } }),
    PLANS,
    30,
  );
  // "+15" beside "15%" could be fifteen points or fifteen runs.
  assert.equal(deltaAfter(html, '15%'), '+15 pts');
});

test('pulse: both lists are bounded scrollers rather than cards that grow forever', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({
    login: `user-${i}`, createdAt: NOW, invitedBy: 'oauth',
  }));
  const html = viewAdminPulse({ ...pulse(), recentSignups: many }, PLANS, 30);
  assert.equal((html.match(/class="admscroll"/g) ?? []).length, 2, 'signups and failures both');
  assert.equal((html.match(/@user-/g) ?? []).length, 20);
});

test('pulse: failures sit under the chart that explains them, not across the page', () => {
  const html = viewAdminPulse(pulse(), PLANS, 30);
  const grid = html.indexOf('<div class="grid2">');
  const failures = html.indexOf('Recent failures');
  const gridEnd = html.indexOf('<p class="dim xs mt12">');
  assert.ok(grid < failures && failures < gridEnd, 'inside the two-column grid, not after it');
});
