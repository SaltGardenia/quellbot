/**
 * Billing: the Dodo webhook signature check and the plan gate.
 *
 * The signature tests matter most. This is hand-rolled against the Standard
 * Webhooks spec instead of using Dodo's SDK, so the tests pin the three details
 * that make hand-rolled versions silently wrong, and prove a forged delivery
 * cannot grant anyone a plan.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyDodoWebhook, dodoConfigFromEnv, dodoBaseUrl, cancelSubscription, WEBHOOK_TOLERANCE_SEC, type DodoConfig } from '../src/shared/dodo.ts';
import { checkPlanGate, planForStatus, statusEntitlesPro, planNeedsAttention, subscriptionIsBillable } from '../src/tenant/plan.ts';

const KEY_BYTES = Buffer.from('a-32-byte-webhook-signing-secret');
const WEBHOOK_KEY = `whsec_${KEY_BYTES.toString('base64')}`;
const BODY = JSON.stringify({ type: 'subscription.active', data: { subscription_id: 'sub_1' } });

/** Sign a delivery exactly the way Dodo does. */
function sign(body: string, id: string, ts: number, key = KEY_BYTES): string {
  return `v1,${createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64')}`;
}

function nowSec(ms: number) { return Math.floor(ms / 1000); }
const NOW_MS = 1_770_000_000_000;

test('dodo webhook: a correctly signed delivery is accepted', () => {
  const ts = nowSec(NOW_MS);
  const headers = { id: 'evt_1', timestamp: String(ts), signature: sign(BODY, 'evt_1', ts) };
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, headers, NOW_MS), true);
});

test('dodo webhook: signing the body alone is rejected (the signed content is id.timestamp.body)', () => {
  const ts = nowSec(NOW_MS);
  const bodyOnly = `v1,${createHmac('sha256', KEY_BYTES).update(BODY).digest('base64')}`;
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_1', timestamp: String(ts), signature: bodyOnly }, NOW_MS), false);
});

test('dodo webhook: the HMAC key is the decoded secret, not the printable whsec_ string', () => {
  const ts = nowSec(NOW_MS);
  // Signing with the literal string produces a stable, wrong signature: the bug
  // is only visible against a real delivery, never against your own fixtures.
  const wrongKey = sign(BODY, 'evt_1', ts, Buffer.from(WEBHOOK_KEY, 'utf8'));
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_1', timestamp: String(ts), signature: wrongKey }, NOW_MS), false);
});

test('dodo webhook: during a secret rotation, any of the offered signatures may match', () => {
  const ts = nowSec(NOW_MS);
  const oldKey = Buffer.from('the-previous-signing-secret-here');
  const both = `${sign(BODY, 'evt_1', ts, oldKey)} ${sign(BODY, 'evt_1', ts)}`;
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_1', timestamp: String(ts), signature: both }, NOW_MS), true);
  // ...but only if one of them is genuinely ours.
  const neither = `${sign(BODY, 'evt_1', ts, oldKey)} v1,notasignature`;
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_1', timestamp: String(ts), signature: neither }, NOW_MS), false);
});

test('dodo webhook: a captured delivery cannot be replayed once it is stale', () => {
  const old = nowSec(NOW_MS) - WEBHOOK_TOLERANCE_SEC - 60;
  const headers = { id: 'evt_1', timestamp: String(old), signature: sign(BODY, 'evt_1', old) };
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, headers, NOW_MS), false, 'stale');
  // A far-future timestamp is equally suspect.
  const future = nowSec(NOW_MS) + WEBHOOK_TOLERANCE_SEC + 60;
  assert.equal(
    verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_1', timestamp: String(future), signature: sign(BODY, 'evt_1', future) }, NOW_MS),
    false, 'future',
  );
});

test('dodo webhook: tampering with the body, the id, or the signature is rejected', () => {
  const ts = nowSec(NOW_MS);
  const sig = sign(BODY, 'evt_1', ts);
  const tampered = JSON.stringify({ type: 'subscription.active', data: { subscription_id: 'sub_ATTACKER' } });
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, tampered, { id: 'evt_1', timestamp: String(ts), signature: sig }, NOW_MS), false);
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_OTHER', timestamp: String(ts), signature: sig }, NOW_MS), false);
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_1', timestamp: String(ts), signature: 'v1,' + 'A'.repeat(44) }, NOW_MS), false);
});

test('dodo webhook: missing or malformed headers are rejected, never treated as unsigned-but-fine', () => {
  const ts = String(nowSec(NOW_MS));
  const sig = sign(BODY, 'evt_1', Number(ts));
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: undefined, timestamp: ts, signature: sig }, NOW_MS), false);
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_1', timestamp: undefined, signature: sig }, NOW_MS), false);
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_1', timestamp: ts, signature: undefined }, NOW_MS), false);
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_1', timestamp: 'not-a-number', signature: sig }, NOW_MS), false);
  // An unversioned signature must not be accepted just because the bytes match.
  const bare = sign(BODY, 'evt_1', Number(ts)).slice('v1,'.length);
  assert.equal(verifyDodoWebhook(WEBHOOK_KEY, BODY, { id: 'evt_1', timestamp: ts, signature: bare }, NOW_MS), false);
});

test('dodo config: absent unless fully configured, and live mode is opt-in', () => {
  assert.equal(dodoConfigFromEnv({}), null);
  // A partial configuration must not half-enable billing: selling only one
  // period would render a pricing page with a dead button.
  assert.equal(dodoConfigFromEnv({ DODO_PAYMENTS_API_KEY: 'k' }), null);
  assert.equal(dodoConfigFromEnv({ DODO_PAYMENTS_API_KEY: 'k', DODO_PAYMENTS_WEBHOOK_KEY: 'w' }), null);
  assert.equal(dodoConfigFromEnv({ DODO_PAYMENTS_API_KEY: 'k', DODO_PAYMENTS_WEBHOOK_KEY: 'w', DODO_PRO_PRODUCT_ID: 'pdt_1' }), null);

  const full = { DODO_PAYMENTS_API_KEY: 'k', DODO_PAYMENTS_WEBHOOK_KEY: 'w', DODO_PRO_PRODUCT_ID: 'pdt_1', DODO_PRO_YEARLY_PRODUCT_ID: 'pdt_2' };
  // Unset or misspelled must mean TEST: Dodo's own SDK defaults to live, which
  // would charge real cards on a typo.
  assert.equal(dodoConfigFromEnv(full)?.env, 'test_mode');
  assert.equal(dodoConfigFromEnv({ ...full, DODO_PAYMENTS_ENVIRONMENT: 'live' })?.env, 'test_mode');
  assert.equal(dodoConfigFromEnv({ ...full, DODO_PAYMENTS_ENVIRONMENT: 'live_mode' })?.env, 'live_mode');
  assert.equal(dodoBaseUrl('live_mode'), 'https://live.dodopayments.com');
  assert.equal(dodoBaseUrl('test_mode'), 'https://test.dodopayments.com');
});

// --- the gate ---

const BASE = { billingEnabled: true, repoIsPrivate: true, subscriptionStatus: undefined, isAdmin: false };

test('plan gate: public repositories are free for everyone, forever', () => {
  assert.equal(checkPlanGate({ ...BASE, repoIsPrivate: false }).allowed, true);
  assert.equal(checkPlanGate({ ...BASE, repoIsPrivate: false, subscriptionStatus: 'expired' }).allowed, true);
});

test('plan gate: a private repository needs an active plan', () => {
  const blocked = checkPlanGate(BASE);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.allowed === false && blocked.reason, 'private_repo_needs_plan');
  assert.equal(checkPlanGate({ ...BASE, subscriptionStatus: 'active' }).allowed, true);
});

test('plan gate: an instance with no billing configured gates nothing', () => {
  assert.equal(checkPlanGate({ ...BASE, billingEnabled: false }).allowed, true);
});

test('plan gate: the deployment operators are not customers of themselves', () => {
  assert.equal(checkPlanGate({ ...BASE, isAdmin: true }).allowed, true);
});

test('plan: a failed renewal keeps working through the retry window, an ended one does not', () => {
  // on_hold is dunning: Dodo retries for weeks and the customer can fix their
  // card, so cutting them off on the first failed charge would be wrong.
  assert.equal(statusEntitlesPro('on_hold'), true);
  // cancelled means "will not renew"; the period they already paid for is still
  // theirs. Dodo moves it to expired when it actually ends.
  assert.equal(statusEntitlesPro('cancelled'), true);
  assert.equal(statusEntitlesPro('expired'), false);
  assert.equal(statusEntitlesPro('failed'), false);
  // pending is a checkout still in flight: nothing has been charged yet.
  assert.equal(statusEntitlesPro('pending'), false);
  assert.equal(statusEntitlesPro(undefined), false);
});

test('plan: the plan name and the attention flag follow the subscription state', () => {
  assert.equal(planForStatus('active'), 'pro');
  assert.equal(planForStatus(undefined), 'free');
  assert.equal(planForStatus('expired'), 'free');
  // Still entitled, but the user needs to do something about it.
  assert.equal(planNeedsAttention('on_hold'), true);
  assert.equal(planNeedsAttention('active'), false);
});

test('billing period is bookkeeping, never a gate: yearly and monthly entitle identically', () => {
  // The pricing philosophy in one assertion: there is exactly one paid
  // entitlement. What differs between the two products is when the card is
  // charged, and nothing in the gate may ever read the period.
  for (const status of ['active', 'on_hold', 'cancelled']) {
    assert.equal(checkPlanGate({ ...BASE, subscriptionStatus: status }).allowed, true, status);
  }
  assert.equal(statusEntitlesPro('active'), true);
});

const CFG: DodoConfig = {
  apiKey: 'k', webhookKey: WEBHOOK_KEY, proProductId: 'p_m', proYearlyProductId: 'p_y', env: 'test_mode',
};

/** A fetch stub that records the call and replies with a scripted response. */
function stubFetch(status: number, payload: unknown) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const impl = (async (url: string, init: { method?: string; body?: string }) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) };
  }) as unknown as typeof fetch;
  return { calls, impl };
}

test('cancel: quellbot schedules the cancellation instead of ending a period the customer paid for', async () => {
  const f = stubFetch(200, { cancel_at_next_billing_date: true, status: 'active' });
  await cancelSubscription(CFG, 'sub_A/B', { fetchImpl: f.impl });

  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.equal(call!.method, 'PATCH', 'the subscription is patched, not posted to');
  assert.equal(call!.url, `${dodoBaseUrl('test_mode')}/subscriptions/sub_A%2FB`, 'the id is escaped into the path');
  // Setting the status outright would cut off access that was already bought.
  assert.deepEqual(call!.body, { cancel_at_next_billing_date: true });
});

test('cancel: a 200 that did not actually schedule anything is a failure, not a success', async () => {
  const quiet = stubFetch(200, { cancel_at_next_billing_date: false, status: 'active' });
  await assert.rejects(cancelSubscription(CFG, 'sub_1', { fetchImpl: quiet.impl }), /did not schedule/);

  const empty = stubFetch(200, {});
  await assert.rejects(cancelSubscription(CFG, 'sub_1', { fetchImpl: empty.impl }));

  const down = stubFetch(500, { message: 'boom' });
  await assert.rejects(cancelSubscription(CFG, 'sub_1', { fetchImpl: down.impl }), /500/);
});

test('plan: only a subscription that can still be charged needs cancelling', () => {
  for (const s of ['active', 'on_hold', 'pending']) assert.equal(subscriptionIsBillable(s), true, s);
  // `cancelled` already stops at the period end; the rest are terminal.
  for (const s of ['cancelled', 'expired', 'failed', undefined]) assert.equal(subscriptionIsBillable(s), false, String(s));
});
