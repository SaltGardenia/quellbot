/**
 * Alert email: the templates and choosing how mail goes out.
 *
 * The failure modes that matter are not "does it render": they are letting
 * untrusted text into the HTML, and mail silently doing nothing (or something
 * surprising) because of how the environment was set.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertEmail, toText, shell, p as para } from '../src/adapters/mail/alert-email.ts';
import { createMailer, mailerOptionsFromEnv } from '../src/adapters/mail/mailer.ts';
import type { SmtpConfig, SmtpMessage } from '../src/adapters/mail/smtp.ts';

test('every alert carries a subject, a preheader, and a plain-text alternative', () => {
  for (const kind of ['credential_invalid', 'budget_cap_reached'] as const) {
    const t = alertEmail({ kind, message: 'Something happened.', consoleUrl: 'https://c.example/app' });
    assert.ok(t.subject.length > 0 && t.subject.length < 90, `subject sane: ${t.subject}`);
    // The hidden preheader is what an inbox shows next to the subject. Without
    // it clients scrape the first body text, which is the word "quellbot".
    assert.match(t.html, /max-height:0;overflow:hidden/, `${t.subject} has a preheader`);
    const text = toText(t.html);
    assert.ok(text.length > 40, `${t.subject} produces a usable text part`);
    assert.ok(!text.includes('<'), 'text part carries no markup');
    assert.match(text, /c\.example\/app/, 'the action link survives into the text part');
  }
});

test('alert messages are escaped instead of interpolated raw', () => {
  // Alert messages carry repository names, which originate outside.
  const evil = '<script>alert(1)</script>';
  for (const kind of ['credential_invalid', 'budget_cap_reached'] as const) {
    const a = alertEmail({ kind, message: evil, consoleUrl: 'https://c.example' });
    assert.ok(!a.html.includes('<script>'), 'no raw script tag survives into the body');
    assert.ok(a.html.includes('&lt;script&gt;'), 'it is escaped, not stripped');
  }
});

test('a url with a quote cannot break out of the href attribute', () => {
  const out = shell({
    heading: 'x',
    preheader: 'x',
    body: para('x'),
    cta: { label: 'Go', url: 'https://x.example/"><script>alert(1)</script>' },
    footnote: 'x',
  });
  assert.ok(!out.includes('<script>'), 'the injected tag is escaped');
  assert.ok(out.includes('&quot;'), 'the quote is escaped rather than closing the attribute');
});

test('the alert template says what to DO, keyed on what went wrong', () => {
  const dead = alertEmail({ kind: 'credential_invalid', message: 'm', consoleUrl: 'https://c.example' });
  assert.match(dead.subject, /reconnect/i);
  assert.match(toText(dead.html), /paused/i);

  const cap = alertEmail({ kind: 'budget_cap_reached', message: 'm', consoleUrl: 'https://c.example' });
  assert.match(cap.subject, /budget/i);
  // The soft-cap caveat has to appear here too, not only in the console.
  assert.match(toText(cap.html), /soft/i);
});

test('mail settings: nothing set means mail is off, and a send says so', async () => {
  const opts = mailerOptionsFromEnv({});
  const m = createMailer(opts);
  assert.equal(m.configured, false);
  assert.match(m.summary, /off/);
  assert.deepEqual(await m.sendAlertEmail('a@example.com', 'budget_cap_reached', 'm', 'https://c.example'), {
    ok: false,
    error: 'email_not_configured',
  });
});

test('mail settings: SMTP_HOST picks SMTP, defaults to port 587, and wins over a Resend key', () => {
  const o = mailerOptionsFromEnv({
    SMTP_HOST: ' smtp.example.com ',
    SMTP_USER: 'bot@example.com',
    SMTP_PASSWORD: 'pw',
    RESEND_API_KEY: 're_1',
    MAIL_FROM: 'quellbot <bot@example.com>',
  });
  assert.deepEqual(o.smtp, { host: 'smtp.example.com', port: 587, user: 'bot@example.com', password: 'pw' });
  assert.equal(o.resendApiKey, undefined, 'only one transport is ever chosen');
  assert.equal(o.from, 'quellbot <bot@example.com>');

  assert.equal(mailerOptionsFromEnv({ SMTP_HOST: 'h', SMTP_PORT: '465' }).smtp?.port, 465);
  assert.equal(mailerOptionsFromEnv({ SMTP_HOST: 'h', SMTP_SECURE: 'true' }).smtp?.secure, true);
  assert.equal(mailerOptionsFromEnv({ SMTP_HOST: 'h', SMTP_SECURE: 'false' }).smtp?.secure, false);
  assert.equal(mailerOptionsFromEnv({ SMTP_HOST: 'h', SMTP_SECURE: '1' }).smtp?.secure, true);
  assert.equal(mailerOptionsFromEnv({ SMTP_HOST: 'h', SMTP_SECURE: '0' }).smtp?.secure, false);
});

test('mail settings: a malformed SMTP_PORT or SMTP_SECURE stops boot instead of failing every send later', () => {
  for (const port of ['abc', '0', '70000', '25.5']) {
    assert.throws(() => mailerOptionsFromEnv({ SMTP_HOST: 'h', SMTP_PORT: port }), /SMTP_PORT/);
  }
  for (const secure of ['treu', 'yes', 'tls']) {
    assert.throws(() => mailerOptionsFromEnv({ SMTP_HOST: 'h', SMTP_SECURE: secure }), /SMTP_SECURE/);
  }
});

test('mail settings: RESEND_API_KEY alone picks Resend', () => {
  const o = mailerOptionsFromEnv({ RESEND_API_KEY: ' re_1 ' });
  assert.equal(o.resendApiKey, 're_1');
  assert.equal(o.smtp, undefined);
});

function recordingSmtp() {
  const sent: Array<{ cfg: SmtpConfig; msg: SmtpMessage }> = [];
  return {
    sent,
    sendSmtp: async (cfg: SmtpConfig, msg: SmtpMessage) => {
      sent.push({ cfg, msg });
    },
  };
}

test('SMTP mailer: sends the alert with a text part, from MAIL_FROM', async () => {
  const rec = recordingSmtp();
  const m = createMailer({
    ...mailerOptionsFromEnv({ SMTP_HOST: 'smtp.example.com', MAIL_FROM: 'quellbot <bot@example.com>', MAIL_REPLY_TO: 'ops@example.com' }),
    sendSmtp: rec.sendSmtp,
  });
  assert.equal(m.configured, true);
  assert.match(m.summary, /SMTP via smtp\.example\.com:587/);
  assert.deepEqual(await m.sendAlertEmail('alice@example.com', 'credential_invalid', 'Token expired.', 'https://c.example/app'), {
    ok: true,
  });
  assert.equal(rec.sent.length, 1);
  const { msg } = rec.sent[0]!;
  assert.equal(msg.from, 'quellbot <bot@example.com>');
  assert.equal(msg.to, 'alice@example.com');
  assert.equal(msg.replyTo, 'ops@example.com');
  assert.match(msg.subject, /reconnect/i);
  assert.match(msg.text, /Token expired\./);
  assert.ok(!msg.text.includes('<'));
});

test('SMTP mailer: the login address is the sender when MAIL_FROM is unset, and no address means off', async () => {
  const rec = recordingSmtp();
  const withLogin = createMailer({
    ...mailerOptionsFromEnv({ SMTP_HOST: 'h', SMTP_USER: 'bot@example.com', SMTP_PASSWORD: 'pw' }),
    sendSmtp: rec.sendSmtp,
  });
  assert.equal(withLogin.configured, true);
  await withLogin.sendAlertEmail('a@example.com', 'budget_cap_reached', 'm', 'https://c.example');
  assert.equal(rec.sent[0]?.msg.from, 'bot@example.com');

  // A login that is not an address (an API-key style username) cannot be a sender.
  const noSender = createMailer({
    ...mailerOptionsFromEnv({ SMTP_HOST: 'h', SMTP_USER: 'apikey', SMTP_PASSWORD: 'pw' }),
    sendSmtp: rec.sendSmtp,
  });
  assert.equal(noSender.configured, false);
  assert.match(noSender.summary, /MAIL_FROM/);
});

test('SMTP mailer: a delivery failure comes back as an error, never a throw', async () => {
  const m = createMailer({
    smtp: { host: 'h', port: 587 },
    from: 'bot@example.com',
    sendSmtp: async () => {
      throw new Error('SMTP RCPT TO failed: 550 no such user');
    },
  });
  assert.deepEqual(await m.sendAlertEmail('a@example.com', 'budget_cap_reached', 'm', 'https://c.example'), {
    ok: false,
    error: 'SMTP RCPT TO failed: 550 no such user',
  });
});

test('Resend mailer: posts the message with its text part and reports the API error', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let status = 200;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(status === 200 ? { id: 'e_1' } : { message: 'domain not verified' }), { status });
  }) as unknown as typeof fetch;
  const m = createMailer({ ...mailerOptionsFromEnv({ RESEND_API_KEY: 're_1' }), fetch: fakeFetch });
  assert.match(m.summary, /Resend, from quellbot <onboarding@resend\.dev>/);

  assert.deepEqual(await m.sendAlertEmail('a@example.com', 'budget_cap_reached', 'Cap hit.', 'https://c.example'), { ok: true });
  assert.equal(calls[0]?.url, 'https://api.resend.com/emails');
  assert.equal((calls[0]!.init.headers as Record<string, string>)['Authorization'], 'Bearer re_1');
  const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, string>;
  assert.equal(body['to'], 'a@example.com');
  assert.match(body['text'] ?? '', /Cap hit\./);

  status = 403;
  assert.deepEqual(await m.sendAlertEmail('a@example.com', 'budget_cap_reached', 'm', 'https://c.example'), {
    ok: false,
    error: 'domain not verified',
  });
});
