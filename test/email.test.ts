/**
 * Transactional email.
 *
 * The failure modes that matter are not "does it render": they are sending the
 * same lifecycle mail twice, sending to an address nobody verified, and letting
 * untrusted text into the HTML.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { welcomeEmail, firstResultEmail, alertEmail, proReceiptEmail, accountDeletedEmail, subscriptionCancelledEmail, feedbackEmail, toText, shell, p as para } from '../src/shared/email-render.ts';
import { createMailer } from '../src/shared/email.ts';
import { TenantStore } from '../src/tenant/store.ts';

test('lifecycle email is claimed exactly once, even under concurrent triggers', () => {
  const tenant = new TenantStore('k');
  tenant.ensureAccount('alice', 'oauth', { email: 'alice@example.com' });

  assert.equal(tenant.claimLifecycleEmail('alice', 'welcome'), true, 'first caller wins');
  assert.equal(tenant.claimLifecycleEmail('alice', 'welcome'), false, 'second caller must not also send');
  assert.equal(tenant.claimLifecycleEmail('alice', 'welcome'), false);

  // The two kinds are independent.
  assert.equal(tenant.claimLifecycleEmail('alice', 'firstResult'), true);
  assert.equal(tenant.claimLifecycleEmail('alice', 'firstResult'), false);

  // And they are per account.
  assert.equal(tenant.claimLifecycleEmail('bob', 'welcome'), true);
});

test('lifecycle claim records WHEN it was sent, not just that it was', () => {
  const tenant = new TenantStore('k');
  const at = new Date('2026-08-23T12:00:00Z');
  tenant.claimLifecycleEmail('alice', 'welcome', at);
  assert.equal(tenant.getAccount('alice')?.welcomeEmailAt?.toISOString(), at.toISOString());
});

test('every template carries a subject, a preheader, and a plain-text alternative', () => {
  const templates = [
    welcomeEmail({ login: 'alice', consoleUrl: 'https://c.example/app', docsUrl: 'https://d.example' }),
    firstResultEmail({ login: 'alice', what: 'Reviewed pull request #4', repo: 'acme/api', url: 'https://github.com/acme/api/pull/4', consoleUrl: 'https://c.example/app' }),
    alertEmail({ kind: 'credential_invalid', message: 'Your token expired.', consoleUrl: 'https://c.example/app' }),
    proReceiptEmail({ login: 'alice', plan: 'monthly', priceLabel: '$29/mo', renewsAt: '2026-09-27', consoleUrl: 'https://c.example/app', refundUrl: 'https://q.example/refunds' }),
    accountDeletedEmail({ login: 'alice', subscriptionCancelled: true, accessEndsOn: '2026-09-27', consoleUrl: 'https://c.example/app', privacyUrl: 'https://q.example/privacy' }),
    accountDeletedEmail({ login: 'alice', subscriptionCancelled: false, consoleUrl: 'https://c.example/app', privacyUrl: 'https://q.example/privacy' }),
    subscriptionCancelledEmail({ login: 'alice', accessEndsOn: '2026-09-27', consoleUrl: 'https://c.example/app/billing', refundUrl: 'https://q.example/refunds' }),
    subscriptionCancelledEmail({ login: 'alice', consoleUrl: 'https://c.example/app/billing', refundUrl: 'https://q.example/refunds' }),
    feedbackEmail({ categoryLabel: 'Bug report', message: 'the runs page is blank', login: 'alice', plan: 'pro', email: 'alice@example.com', page: '/app/runs', version: '1.2.3', imageCount: 2, promise: 'Someone will be in touch.', consoleUrl: 'https://c.example/app' }),
  ];
  for (const t of templates) {
    assert.ok(t.subject.length > 0 && t.subject.length < 90, `subject sane: ${t.subject}`);
    // The hidden preheader is what an inbox shows next to the subject. Without
    // it clients scrape the first body text, which is the word "quellbot".
    assert.match(t.html, /max-height:0;overflow:hidden/, `${t.subject} has a preheader`);
    const text = toText(t.html);
    assert.ok(text.length > 40, `${t.subject} produces a usable text part`);
    assert.ok(!text.includes('<'), 'text part carries no markup');
  }
});

test('templates escape untrusted values instead of interpolating them raw', () => {
  // repo names and alert messages all originate outside.
  const evil = '<script>alert(1)</script>';
  const r = firstResultEmail({ login: evil, what: evil, repo: evil, url: 'https://x.example', consoleUrl: 'https://c.example' });
  assert.ok(!r.html.includes('<script>'), 'no raw script tag survives into the body');
  assert.ok(r.html.includes('&lt;script&gt;'), 'it is escaped, not stripped');

  const a = alertEmail({ kind: 'budget_cap_reached', message: evil, consoleUrl: 'https://c.example' });
  assert.ok(!a.html.includes('<script>'));
});

test('a url with a quote cannot break out of the href attribute', () => {
  const out = shell({
    heading: 'x', preheader: 'x', body: para('x'),
    cta: { label: 'Go', url: 'https://x.example/"><script>alert(1)</script>' },
    footnote: 'x',
  });
  assert.ok(!out.includes('<script>'), 'the injected tag is escaped');
  assert.ok(out.includes('&quot;'), 'the quote is escaped rather than closing the attribute');
});

test('the alert template says what to DO, keyed on which credential failed', () => {
  const dead = alertEmail({ kind: 'credential_invalid', message: 'm', consoleUrl: 'https://c.example' });
  assert.match(dead.subject, /reconnect/i);
  assert.match(toText(dead.html), /paused/i);

  const cap = alertEmail({ kind: 'budget_cap_reached', message: 'm', consoleUrl: 'https://c.example' });
  assert.match(cap.subject, /budget/i);
  // The soft-cap caveat has to appear here too, not only in the console.
  assert.match(toText(cap.html), /soft/i);
});

test('the deletion notice separates what is already gone from what is only scheduled', () => {
  const m = accountDeletedEmail({
    login: 'alice', subscriptionCancelled: true, accessEndsOn: '2026-09-27',
    consoleUrl: 'https://c.example/app', privacyUrl: 'https://q.example/privacy',
  });
  const text = toText(m.html);
  assert.match(m.subject, /scheduled for deletion/i);
  // Credentials are destroyed on confirm; the rest waits for a purge. Reading
  // this as "everything is gone" or "nothing is gone yet" would both be wrong.
  assert.match(text, /credential/i);
  assert.match(text, /purge|schedule/i);
  // Undo, and the two things quellbot does NOT do for them.
  assert.match(text, /sign in again/i);
  assert.match(text, /GitHub App/);
  // The subscription line only appears when there was one.
  assert.match(text, /cancelled/i);
  assert.match(text, /2026-09-27/);
  const free = toText(accountDeletedEmail({ login: 'alice', subscriptionCancelled: false, consoleUrl: 'https://c.example/app', privacyUrl: 'https://q.example/privacy' }).html);
  assert.ok(!/subscription/i.test(free), 'an account that never paid is not told about a subscription');
});

test('the cancellation notice leads with the date access actually ends', () => {
  const m = subscriptionCancelledEmail({ login: 'alice', accessEndsOn: '2026-09-27', consoleUrl: 'https://c.example/app/billing', refundUrl: 'https://q.example/refunds' });
  const text = toText(m.html);
  assert.match(m.subject, /cancelled/i);
  assert.match(text, /2026-09-27/);
  // Cancelled is not switched off: the whole point is that nothing changes yet.
  assert.match(text, /private repositories/i);
  assert.match(text, /free/i);
  // No refund promise beyond the policy that already exists.
  assert.ok(!/refund(ed)? (you|your|in full|within)/i.test(text), 'it points at the policy instead of promising a refund');
  assert.match(text, /q\.example\/refunds/);

  // With no date from the provider it still reads correctly rather than
  // rendering an empty or undefined day.
  const undated = toText(subscriptionCancelledEmail({ login: 'alice', consoleUrl: 'https://c.example/app/billing', refundUrl: 'https://q.example/refunds' }).html);
  assert.ok(!undated.includes('undefined'));
  assert.match(undated, /period you (have )?already paid for/i);
});

test('the new notices escape a login instead of interpolating it raw', () => {
  const evil = '<script>alert(1)</script>';
  for (const m of [
    accountDeletedEmail({ login: evil, subscriptionCancelled: true, accessEndsOn: evil, consoleUrl: 'https://c.example', privacyUrl: 'https://q.example' }),
    subscriptionCancelledEmail({ login: evil, accessEndsOn: evil, consoleUrl: 'https://c.example', refundUrl: 'https://q.example' }),
  ]) {
    assert.ok(!m.html.includes('<script>'), 'no raw script tag survives');
    assert.ok(m.html.includes('&lt;script&gt;'), 'it is escaped, not stripped');
  }
});

test('a feedback message is escaped, never interpolated raw', () => {
  // The one template whose whole body is text a user typed.
  const t = feedbackEmail({
    categoryLabel: 'Bug report', message: '<script>alert(1)</script>', login: '<b>alice</b>',
    plan: 'free', page: '/app', version: 'dev', imageCount: 0,
    promise: 'We will reply.', consoleUrl: 'https://c.example/app',
  });
  assert.ok(!t.html.includes('<script>'), 'no raw script tag survives into the body');
  assert.ok(t.html.includes('&lt;script&gt;'), 'it is escaped, not stripped');
  assert.ok(!t.html.includes('<b>alice</b>'));
});

test('a feedback report reaches support with its screenshots attached and the sender as reply-to', async () => {
  const posted: Array<Record<string, unknown>> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body?: unknown }) => {
    posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ id: 'e_1' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  try {
    const mailer = createMailer({ apiKey: 'k', from: 'quellbot <q@x.example>' });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const r = await mailer.sendFeedback('support@quellbot.dev', {
      category: 'bug', message: 'the runs page is blank', login: 'alice', plan: 'pro',
      email: 'alice@example.com', page: '/app/runs', version: '1.2.3',
      images: [{ filename: 'shot.png', contentType: 'image/png', bytes }],
    }, 'https://c.example/app');
    assert.equal(r.ok, true);
    const body = posted[0]!;
    assert.equal(body['to'], 'support@quellbot.dev');
    // Answering the mail answers the person who sent it, rather than opening a
    // second thread they never see.
    assert.equal(body['reply_to'], 'alice@example.com');
    assert.ok(String(body['text']).includes('the runs page is blank'), 'the text alternative carries what they wrote');
    assert.deepEqual(body['attachments'], [{ filename: 'shot.png', content: bytes.toString('base64') }]);
  } finally {
    globalThis.fetch = original;
  }
});

test('a report with no screenshots sends no attachments field at all', async () => {
  const posted: Array<Record<string, unknown>> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body?: unknown }) => {
    posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ id: 'e_2' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  try {
    const mailer = createMailer({ apiKey: 'k' });
    await mailer.sendFeedback('support@quellbot.dev', {
      category: 'other', message: 'hello', login: 'alice', plan: 'free',
      page: '/app', version: 'dev', images: [],
    }, 'https://c.example/app');
    assert.equal('attachments' in posted[0]!, false);
    assert.equal('reply_to' in posted[0]!, false, 'and no reply-to when the account has no address');
  } finally {
    globalThis.fetch = original;
  }
});
