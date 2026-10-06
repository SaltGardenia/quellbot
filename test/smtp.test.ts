/**
 * The SMTP client, against a scripted SMTP server on a local port.
 *
 * What matters: the message arrives intact, a password is never sent without
 * TLS, STARTTLS and both AUTH mechanisms work, header injection cannot add a
 * recipient, and a server that refuses or stalls produces an error rather than
 * a hang.
 *
 * The TLS cases need a certificate. node:crypto cannot make one and a private
 * key in the repository would trip the secret scanner, so the tests generate a
 * throwaway one with the openssl command, which CI runners and developer
 * machines ship. Without it those cases are skipped with a reason.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as netServer, type Server, type Socket } from 'node:net';
import { createServer as tlsServer, createSecureContext, TLSSocket } from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { sendSmtp, buildMessage, envelopeAddress, type SmtpMessage } from '../src/adapters/mail/smtp.ts';

function makeCert(subject = '/CN=localhost', names = 'IP:127.0.0.1,DNS:localhost'): { key: string; cert: string } | null {
  const dir = mkdtempSync(join(tmpdir(), 'qb-smtp-'));
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(dir, 'k.pem'),
        '-out',
        join(dir, 'c.pem'),
        '-days',
        '1',
        '-subj',
        subject,
        '-addext',
        `subjectAltName=${names}`,
      ],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') };
  } catch (error) {
    // Skip only when openssl is not installed; any other failure is a real one.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const CERT = makeCert();
/** A certificate for some other host: trusted when its own CA is passed, but never valid for 127.0.0.1. */
const OTHER_HOST = makeCert('/CN=mail.example.org', 'DNS:mail.example.org');
const needsTls = { skip: CERT ? false : 'the openssl command is not available to make a test certificate' };

interface FakeOptions {
  starttls?: boolean;
  /** Mechanisms to advertise, e.g. "PLAIN LOGIN". */
  auth?: string;
  /** Serve TLS from the first byte. */
  implicit?: boolean;
  rejectRcpt?: boolean;
  /** Accept the connection and never say anything. */
  silent?: boolean;
  /** The certificate to serve; the localhost one by default. */
  cert?: { key: string; cert: string };
}

interface Session {
  commands: string[];
  /** Whether the conversation was encrypted when each command arrived. */
  secureAt: Map<string, boolean>;
  auth: { user: string; password: string } | null;
  data: string;
}

/** A scripted SMTP server: enough of the protocol to exercise the client. */
async function fakeSmtp(o: FakeOptions): Promise<{ port: number; session: Session; close: () => Promise<void> }> {
  const session: Session = { commands: [], secureAt: new Map(), auth: null, data: '' };
  const sockets = new Set<Socket>();

  const handle = (sock: Socket, secure: boolean) => {
    let buf = '';
    let inData = false;
    let loginStep: 'user' | 'pass' | null = null;
    // SMTP forgets everything learned before STARTTLS; the client must EHLO again.
    let greeted = false;
    let loginUser = '';
    const say = (s: string) => sock.write(`${s}\r\n`);
    const onData = (d: Buffer) => {
      buf += d.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            say('250 queued');
          } else session.data += `${line}\r\n`;
          continue;
        }
        if (loginStep === 'user') {
          loginUser = Buffer.from(line, 'base64').toString();
          loginStep = 'pass';
          say('334 UGFzc3dvcmQ6');
          continue;
        }
        if (loginStep === 'pass') {
          session.auth = { user: loginUser, password: Buffer.from(line, 'base64').toString() };
          loginStep = null;
          say('235 ok');
          continue;
        }
        session.commands.push(line);
        const verb = line.split(' ')[0]!.toUpperCase();
        session.secureAt.set(verb, secure);
        if (verb !== 'EHLO' && verb !== 'QUIT' && !greeted) {
          say('503 send EHLO first');
          continue;
        }
        if (verb === 'EHLO') {
          greeted = true;
          say('250-fake.example');
          if (o.starttls && !secure) say('250-STARTTLS');
          if (o.auth) say(`250-AUTH ${o.auth}`);
          say('250 SIZE 1000000');
        } else if (verb === 'STARTTLS') {
          say('220 go ahead');
          sock.removeListener('data', onData);
          const upgraded = new TLSSocket(sock, { isServer: true, secureContext: createSecureContext(o.cert ?? CERT!) });
          upgraded.on('error', () => {});
          handle(upgraded, true);
          return;
        } else if (verb === 'AUTH') {
          const [, mech, arg] = line.split(' ');
          if (mech === 'PLAIN') {
            const [, user, password] = Buffer.from(arg ?? '', 'base64')
              .toString()
              .split('\0');
            session.auth = { user: user ?? '', password: password ?? '' };
            say('235 ok');
          } else if (mech === 'LOGIN') {
            loginStep = 'user';
            say('334 VXNlcm5hbWU6');
          } else say('504 unsupported');
        } else if (verb === 'MAIL') say('250 ok');
        else if (verb === 'RCPT') say(o.rejectRcpt ? '550 no such user here' : '250 ok');
        else if (verb === 'DATA') {
          inData = true;
          say('354 end with .');
        } else if (verb === 'QUIT') {
          say('221 bye');
          sock.end();
        } else say('502 not implemented');
      }
    };
    sock.on('data', onData);
  };

  const onConnect = (sock: Socket) => {
    sockets.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => sockets.delete(sock));
    if (o.silent) return;
    handle(sock, Boolean(o.implicit));
    sock.write('220 fake.example ESMTP\r\n');
  };
  const server: Server = o.implicit ? tlsServer(o.cert ?? CERT!, onConnect) : netServer(onConnect);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    session,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

const MSG: SmtpMessage = {
  from: 'quellbot <bot@example.com>',
  to: 'alice@example.com',
  subject: 'quellbot: monthly budget cap reached',
  html: '<p>Cap hit.</p>',
  text: 'Cap hit.',
};

/** Decode the base64 parts of a received message, by content type. */
function parts(data: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of data.matchAll(
    /Content-Type: (text\/\w+); charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/g,
  )) {
    out[m[1]!] = Buffer.from(m[2]!.replace(/\r\n/g, ''), 'base64').toString('utf8');
  }
  return out;
}

test('smtp: a plain relay without credentials gets the envelope and both parts', async () => {
  const srv = await fakeSmtp({});
  try {
    await sendSmtp({ host: '127.0.0.1', port: srv.port }, MSG);
    assert.ok(srv.session.commands.includes('MAIL FROM:<bot@example.com>'));
    assert.ok(srv.session.commands.includes('RCPT TO:<alice@example.com>'));
    assert.ok(!srv.session.commands.some((c) => c.startsWith('AUTH')), 'no credentials, no AUTH');
    assert.match(srv.session.data, /^From: "quellbot" <bot@example\.com>\r\n/m);
    assert.match(srv.session.data, /^To: alice@example\.com\r\n/m);
    assert.match(srv.session.data, /^Subject: quellbot: monthly budget cap reached\r\n/m);
    assert.match(srv.session.data, /^Message-ID: <[0-9a-f-]+@example\.com>\r\n/m);
    assert.deepEqual(parts(srv.session.data), { 'text/plain': 'Cap hit.', 'text/html': '<p>Cap hit.</p>' });
  } finally {
    await srv.close();
  }
});

test('smtp: a password is never sent to a server that offers no TLS', async () => {
  const srv = await fakeSmtp({ auth: 'PLAIN LOGIN' });
  try {
    await assert.rejects(sendSmtp({ host: '127.0.0.1', port: srv.port, user: 'bot', password: 'hunter2' }, MSG), /no TLS/);
    assert.ok(
      !srv.session.commands.some((c) => c.startsWith('AUTH') || c.startsWith('MAIL')),
      'it stopped before AUTH and before the message',
    );
    assert.ok(!srv.session.commands.join('\n').includes(Buffer.from('hunter2').toString('base64')));
  } finally {
    await srv.close();
  }
});

test('smtp: STARTTLS upgrades before AUTH PLAIN and the message', needsTls, async () => {
  const srv = await fakeSmtp({ starttls: true, auth: 'LOGIN PLAIN' });
  try {
    await sendSmtp({ host: '127.0.0.1', port: srv.port, user: 'bot@example.com', password: 'hunter2', tls: { ca: CERT!.cert } }, MSG);
    const verbs = srv.session.commands.map((c) => c.split(' ')[0]);
    assert.deepEqual(verbs.slice(0, 4), ['EHLO', 'STARTTLS', 'EHLO', 'AUTH'], 'a fresh EHLO after the upgrade, before AUTH');
    assert.equal(srv.session.secureAt.get('AUTH'), true, 'AUTH happened inside TLS');
    assert.equal(srv.session.secureAt.get('MAIL'), true);
    assert.deepEqual(srv.session.auth, { user: 'bot@example.com', password: 'hunter2' });
    assert.equal(parts(srv.session.data)['text/plain'], 'Cap hit.');
  } finally {
    await srv.close();
  }
});

test('smtp: AUTH LOGIN is used when it is the only mechanism', needsTls, async () => {
  const srv = await fakeSmtp({ starttls: true, auth: 'LOGIN' });
  try {
    await sendSmtp({ host: '127.0.0.1', port: srv.port, user: 'bot', password: 'pw', tls: { ca: CERT!.cert } }, MSG);
    assert.deepEqual(srv.session.auth, { user: 'bot', password: 'pw' });
    assert.ok(srv.session.commands.includes('AUTH LOGIN'));
  } finally {
    await srv.close();
  }
});

test('smtp: implicit TLS (port 465 style) authenticates from the first byte', needsTls, async () => {
  const srv = await fakeSmtp({ implicit: true, auth: 'PLAIN' });
  try {
    await sendSmtp({ host: '127.0.0.1', port: srv.port, secure: true, user: 'bot', password: 'pw', tls: { ca: CERT!.cert } }, MSG);
    assert.ok(!srv.session.commands.includes('STARTTLS'));
    assert.equal(srv.session.secureAt.get('EHLO'), true);
    assert.deepEqual(srv.session.auth, { user: 'bot', password: 'pw' });
  } finally {
    await srv.close();
  }
});

test('smtp: an untrusted certificate is refused, not waved through', needsTls, async () => {
  const srv = await fakeSmtp({ starttls: true, auth: 'PLAIN' });
  try {
    await assert.rejects(sendSmtp({ host: '127.0.0.1', port: srv.port, user: 'bot', password: 'pw' }, MSG));
    assert.equal(srv.session.auth, null, 'no credential reached the server');
  } finally {
    await srv.close();
  }
});

test('smtp: passing rejectUnauthorized: false cannot turn certificate checks off', needsTls, async () => {
  for (const implicit of [false, true]) {
    const srv = await fakeSmtp({ starttls: !implicit, implicit, auth: 'PLAIN' });
    try {
      await assert.rejects(
        sendSmtp(
          { host: '127.0.0.1', port: srv.port, secure: implicit, user: 'bot', password: 'pw', tls: { rejectUnauthorized: false } },
          MSG,
        ),
      );
      assert.equal(srv.session.auth, null, `no credential reached the server (${implicit ? 'implicit TLS' : 'STARTTLS'})`);
    } finally {
      await srv.close();
    }
  }
});

test('smtp: passing checkServerIdentity cannot accept a certificate for another host', needsTls, async () => {
  for (const implicit of [false, true]) {
    const srv = await fakeSmtp({ starttls: !implicit, implicit, auth: 'PLAIN', cert: OTHER_HOST! });
    try {
      // The chain is trusted (its own CA is passed), so only the host name check stands between the password and this server.
      const tls = { ca: OTHER_HOST!.cert, checkServerIdentity: () => undefined, servername: 'mail.example.org' };
      await assert.rejects(sendSmtp({ host: '127.0.0.1', port: srv.port, secure: implicit, user: 'bot', password: 'pw', tls }, MSG));
      assert.equal(srv.session.auth, null, `no credential reached the server (${implicit ? 'implicit TLS' : 'STARTTLS'})`);
    } finally {
      await srv.close();
    }
  }
});

test('smtp: a refused recipient surfaces the server reply', async () => {
  const srv = await fakeSmtp({ rejectRcpt: true });
  try {
    await assert.rejects(sendSmtp({ host: '127.0.0.1', port: srv.port }, MSG), /RCPT TO failed: 550 no such user here/);
    assert.ok(!srv.session.commands.includes('DATA'));
  } finally {
    await srv.close();
  }
});

test('smtp: a server that never answers times out instead of hanging', async () => {
  const srv = await fakeSmtp({ silent: true });
  try {
    await assert.rejects(sendSmtp({ host: '127.0.0.1', port: srv.port, timeoutMs: 200 }, MSG), /did not answer in time/);
  } finally {
    await srv.close();
  }
});

test('smtp: CR and LF in a subject cannot add a header', () => {
  const raw = buildMessage({ ...MSG, subject: 'hi\r\nBcc: victim@example.com' });
  assert.ok(!/^Bcc:/m.test(raw), 'no Bcc header line');
  assert.match(raw, /^Subject: hi Bcc: victim@example\.com\r\n/m);
});

test('smtp: a non-ASCII subject and display name are encoded', () => {
  const raw = buildMessage({ ...MSG, from: 'Quellbot Überwachung <bot@example.com>', subject: 'Budget · cap reached' });
  assert.match(raw, /^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=\r\n/m);
  assert.match(raw, /^From: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <bot@example\.com>\r\n/m);
});

test('smtp: envelope addresses refuse anything that could smuggle a command', () => {
  assert.equal(envelopeAddress('quellbot <bot@example.com>'), 'bot@example.com');
  assert.equal(envelopeAddress(' bot@example.com '), 'bot@example.com');
  // Non-ASCII needs SMTPUTF8, which this client does not speak; control
  // characters would corrupt the command line.
  for (const bad of ['bot', 'a@b.c>\r\nRCPT TO:<x@y.z', 'a b@c.d', '', 'jos\u00e9@example.com', 'a\u0000b@example.com']) {
    assert.throws(() => envelopeAddress(bad), /not a usable email address/);
  }
});
