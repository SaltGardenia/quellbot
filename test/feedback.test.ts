/**
 * The console's feedback widget, driven the way a browser drives it.
 *
 * The two things that must never go wrong: a report we said we sent must
 * actually have been sent, and the promise we make back must not put a clock
 * on the reply, because nobody has committed to one.
 *
 * Attachments are checked by their bytes, not their name: an endpoint that
 * trusts a filename ending in .png is an endpoint that mails anything at all
 * into the support inbox.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleDashboard, type DashboardDeps } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { CURRENT_TERMS_VERSION } from '../src/shared/terms.ts';
import type { FeedbackReport } from '../src/shared/feedback.ts';
import { fakeReq, fakeRes, makeDeps } from './dashboard-harness.ts';

const LOGIN = 'octocat';
const BOUNDARY = 'qbtestboundary';

/** A multipart/form-data body, framed exactly as a browser's FormData frames one. */
function multipart(
  fields: Array<[string, string]>,
  files: Array<{ name: string; filename: string; type: string; data: Buffer }> = [],
): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of fields) {
    parts.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  }
  for (const f of files) {
    parts.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`, 'utf8'));
    parts.push(f.data);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${BOUNDARY}--\r\n`, 'utf8'));
  return Buffer.concat(parts);
}

/** A real PNG header, padded to `bytes` so size limits can be exercised. */
function png(bytes = 32): Buffer {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(Math.max(0, bytes))]);
}

interface World {
  deps: DashboardDeps;
  tenant: TenantStore;
  /** Every report the console handed to the mailer, in order. */
  sent: FeedbackReport[];
}

function world(o: { email?: string; mailFails?: string; noMailer?: boolean } = {}): World {
  const tenant = new TenantStore('test-session-secret');
  tenant.recordTermsAcceptance(LOGIN, CURRENT_TERMS_VERSION);
  tenant.ensureAccount(LOGIN, 'test', o.email === undefined ? {} : { email: o.email });
  const sent: FeedbackReport[] = [];
  const deps = makeDeps(tenant, { install: { installed: true, repos: [], detail: '' } });
  deps.appVersion = '9.9.9';
  if (!o.noMailer) {
    deps.sendFeedback = async (report) => {
      sent.push(report);
      return o.mailFails ? { ok: false, error: o.mailFails } : { ok: true };
    };
  }
  return { deps, tenant, sent };
}

async function send(deps: DashboardDeps, body: Buffer): Promise<{ status: number; body: { ok?: boolean; detail?: string; promise?: string } }> {
  const res = fakeRes();
  await handleDashboard(
    fakeReq('POST', '/app/api/feedback', { login: LOGIN, body, contentType: `multipart/form-data; boundary=${BOUNDARY}`, xhr: true }),
    res,
    deps,
  );
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

async function page(deps: DashboardDeps, path = '/app'): Promise<string> {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, { login: LOGIN }), res, deps);
  assert.equal(res.statusCode, 200);
  return res.body;
}

test('feedback: a report needs a category and words', async () => {
  const w = world();

  const noMessage = await send(w.deps, multipart([['category', 'bug'], ['message', '   ']]));
  assert.equal(noMessage.status, 400);
  assert.match(noMessage.body.detail ?? '', /Tell us what happened/);

  const noCategory = await send(w.deps, multipart([['category', ''], ['message', 'the runs page is blank']]));
  assert.equal(noCategory.status, 400);
  assert.match(noCategory.body.detail ?? '', /Pick what this is about/);

  const invented = await send(w.deps, multipart([['category', 'refund-me'], ['message', 'hello']]));
  assert.equal(invented.status, 400);

  assert.deepEqual(w.sent, [], 'nothing incomplete reaches the support inbox');
});

test('feedback: an attachment that is not an image is refused, whatever it is called', async () => {
  const w = world();
  const r = await send(w.deps, multipart(
    [['category', 'bug'], ['message', 'here is a screenshot']],
    // Named and declared as a PNG; the bytes are a zip. The name and the
    // declared type both come from the sender, so only the bytes count.
    [{ name: 'image', filename: 'screenshot.png', type: 'image/png', data: Buffer.from('PKpayload', 'latin1') }],
  ));
  assert.equal(r.status, 400);
  assert.match(r.body.detail ?? '', /is not an image/);
  assert.deepEqual(w.sent, []);
});

test('feedback: images over the total budget are refused, and say the budget', async () => {
  const w = world();
  const big = png(3 * 1024 * 1024);
  const r = await send(w.deps, multipart(
    [['category', 'bug'], ['message', 'two big shots']],
    [
      { name: 'image', filename: 'a.png', type: 'image/png', data: big },
      { name: 'image', filename: 'b.png', type: 'image/png', data: big },
    ],
  ));
  assert.ok(r.status === 400 || r.status === 413, `refused (got ${r.status})`);
  assert.match(r.body.detail ?? '', /4 MB/);
  assert.deepEqual(w.sent, []);
});

test('feedback: the promise is a reply, never a clock', async () => {
  const w = world();
  const sent = await send(w.deps, multipart([['category', 'account'], ['message', 'account question']]));
  assert.equal(sent.status, 200);
  assert.doesNotMatch(sent.body.promise ?? '', /24 hours/, 'nobody committed to a response time');
  assert.match(sent.body.promise ?? '', /we will reply/i);
});

test('feedback: the report carries the context nobody should have to be asked for', async () => {
  const w = world({ email: 'dev@acme.test' });
  const r = await send(w.deps, multipart(
    [['category', 'feature'], ['message', 'let me filter runs by author'], ['page', '/app/runs?filter=fixes']],
    [{ name: 'image', filename: '../../etc/passwd', type: 'image/png', data: png(64) }],
  ));
  assert.equal(r.status, 200);
  const report = w.sent[0]!;
  assert.equal(report.category, 'feature');
  assert.equal(report.message, 'let me filter runs by author');
  assert.equal(report.login, LOGIN);
  assert.equal(report.email, 'dev@acme.test');
  assert.equal(report.page, '/app/runs?filter=fixes');
  assert.equal(report.version, '9.9.9');
  assert.equal(report.images.length, 1);
  assert.equal(report.images[0]?.contentType, 'image/png');
  assert.ok(!report.images[0]?.filename.includes('/'), 'a path in the filename never survives into a mail header');
});

test('feedback: a page the request made up is not repeated back to us', async () => {
  const w = world();
  await send(w.deps, multipart([['category', 'other'], ['message', 'hi'], ['page', 'https://evil.example/app']]));
  assert.equal(w.sent[0]?.page, '/app');
});

test('feedback: a failed send is said plainly, never reported as sent', async () => {
  const w = world({ mailFails: 'resend 500' });
  const r = await send(w.deps, multipart([['category', 'bug'], ['message', 'the console is on fire']]));
  assert.equal(r.status, 502);
  assert.notEqual(r.body.ok, true);
  assert.match(r.body.detail ?? '', /could not send/i);

  // And a deployment with no mailer at all says so rather than swallowing it.
  const none = world({ noMailer: true });
  const r2 = await send(none.deps, multipart([['category', 'bug'], ['message', 'anyone there']]));
  assert.equal(r2.status, 503);
  assert.notEqual(r2.body.ok, true);
});

test('feedback: the widget is on every page, closed, and states the right promise', async () => {
  const free = world();
  for (const path of ['/app', '/app/runs', '/app/repositories', '/app/usage', '/app/connections', '/app/triggers', '/app/alerts']) {
    const html = await page(free.deps, path);
    assert.match(html, /id="fbopen"/, `${path} carries the feedback button`);
    assert.match(html, /<div class="fbpanel" id="fbpanel"[^>]*hidden>/, `${path} starts with the panel closed`);
  }
  const overview = await page(free.deps);
  assert.doesNotMatch(overview, /within 24 hours/, 'no page promises a response time');
  assert.match(overview, /we will reply/i);
});

test('feedback: the panel names what it attaches before anything is sent', async () => {
  const w = world({ email: 'dev@acme.test' });
  const html = await page(w.deps, '/app/runs');
  for (const named of ['/app/runs', '@octocat', 'dev@acme.test', '9.9.9']) {
    assert.ok(html.includes(named), `the panel says it sends ${named}`);
  }
});

test('feedback: with no mailer there is no widget, only the address', async () => {
  const w = world({ noMailer: true });
  const html = await page(w.deps);
  assert.doesNotMatch(html, /id="fbopen"/, 'nothing offers to send what cannot be sent');
  assert.ok(html.includes('mailto:support@quellbot.dev'), 'and the address is still there');
});

test('feedback: the profile page still offers a way to reach support with no mailer', async () => {
  // A real configuration (local, CI, a deployment with no Resend key), and it
  // must not leave that console with no support route at all.
  const w = world({ noMailer: true });
  const html = await page(w.deps, '/app/profile');
  assert.match(html, /mailto:support@quellbot\.dev/);
});

test('feedback: the profile page carries no second feedback door', async () => {
  // With a mailer the floating widget renders: the point is that it is the ONE
  // way in, not that neither exists.
  const w = world();
  const html = await page(w.deps, '/app/profile');
  assert.doesNotMatch(html, /Support &amp; feedback/);
  assert.match(html, /id="fbopen"/);
});
