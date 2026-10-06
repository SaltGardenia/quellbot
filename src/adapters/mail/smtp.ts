/**
 * A small SMTP client for the optional alert mail, built on node:net and
 * node:tls so the core keeps its near-zero dependencies.
 *
 * It does exactly one thing: deliver one message to one recipient through a
 * relay the operator configured (their mail provider, or a relay on the same
 * host). It speaks EHLO, STARTTLS, AUTH PLAIN and AUTH LOGIN, and nothing
 * else: no pipelining, no SMTPUTF8, no attachments.
 *
 * TLS rules, so a password never crosses the network in clear text:
 *   - `secure: true` (or port 465) connects over TLS from the first byte.
 *   - Otherwise the client upgrades with STARTTLS whenever the server offers it.
 *   - With a user and password set, a server that offers no TLS is refused
 *     before any credential is sent. Without credentials (a local relay on
 *     port 25) plain text is allowed.
 *   - The certificate chain and the host name are always checked. Both checks
 *     are set after the caller's own TLS options, so no option can turn either
 *     one off.
 */
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { checkServerIdentity, connect as tlsConnect, type ConnectionOptions, type PeerCertificate } from 'node:tls';
import { randomUUID } from 'node:crypto';

export interface SmtpConfig {
  host: string;
  port: number;
  /** TLS from the first byte (port 465). Otherwise STARTTLS when offered. */
  secure?: boolean | undefined;
  user?: string | undefined;
  password?: string | undefined;
  /**
   * Extra TLS options, e.g. a private CA. Certificates are always verified:
   * `rejectUnauthorized` and `checkServerIdentity` here are ignored, so the
   * chain and the host name are checked whatever this carries.
   */
  tls?: ConnectionOptions | undefined;
  /** Whole-conversation deadline. Default 15 seconds. */
  timeoutMs?: number | undefined;
}

export interface SmtpMessage {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string | undefined;
}

interface Reply {
  code: number;
  lines: string[];
}

/**
 * Reads SMTP replies off a socket. A reply is one or more lines "250-..."
 * ending with a line "250 ..."; lines are buffered so a reply split across
 * packets, or several arriving in one, both parse.
 */
class Connection {
  socket!: Socket;
  private buf = '';
  private readonly lines: string[] = [];
  private failure: Error | null = null;
  private wake: (() => void) | null = null;

  constructor(socket: Socket) {
    this.attach(socket);
  }

  private attach(socket: Socket): void {
    this.socket = socket;
    socket.on('data', (d: Buffer) => {
      this.buf += d.toString('utf8');
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        this.lines.push(this.buf.slice(0, i).replace(/\r$/, ''));
        this.buf = this.buf.slice(i + 1);
      }
      this.notify();
    });
    socket.on('error', (e: Error) => {
      this.failure ??= e;
      this.notify();
    });
    socket.on('close', () => {
      this.failure ??= new Error('the SMTP server closed the connection');
      this.notify();
    });
  }

  private notify(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  write(text: string): void {
    this.socket.write(text);
  }

  async reply(): Promise<Reply> {
    const lines: string[] = [];
    for (;;) {
      while (this.lines.length) {
        const line = this.lines.shift() as string;
        if (!/^\d{3}(?:[ -]|$)/.test(line)) throw new Error(`malformed SMTP reply: ${line.slice(0, 80)}`);
        lines.push(line.slice(4));
        if (line[3] !== '-') return { code: Number(line.slice(0, 3)), lines };
      }
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  /** Swap the plain socket for a TLS one after the server accepted STARTTLS. */
  async upgrade(host: string, extra: ConnectionOptions | undefined): Promise<void> {
    const raw = this.socket;
    raw.removeAllListeners('data');
    raw.removeAllListeners('error');
    raw.removeAllListeners('close');
    // The TLS socket reports failures from here on; this only keeps a late
    // error on the raw socket from becoming an uncaught exception.
    raw.on('error', () => {});
    const secure = await new Promise<Socket>((resolve, reject) => {
      const s = tlsConnect({ ...extra, socket: raw, ...(isIP(host) ? {} : { servername: host }), ...verified(host) });
      s.once('secureConnect', () => {
        s.removeListener('error', reject);
        resolve(s);
      });
      s.once('error', reject);
      s.once('close', () => reject(new Error('the SMTP server closed the connection during STARTTLS')));
    });
    this.attach(secure);
  }
}

/**
 * The two certificate checks, pinned. Spread these AFTER any caller options:
 * a `checkServerIdentity` that returns nothing would accept a certificate for
 * any host, which is as good as no check at all. The name checked is always
 * the configured host, whatever `servername` the options carry.
 */
function verified(host: string): Pick<ConnectionOptions, 'rejectUnauthorized' | 'checkServerIdentity'> {
  return { rejectUnauthorized: true, checkServerIdentity: (_name: string, cert: PeerCertificate) => checkServerIdentity(host, cert) };
}

async function expect(conn: Connection, codes: readonly number[], step: string): Promise<Reply> {
  const r = await conn.reply();
  if (!codes.includes(r.code)) throw new Error(`SMTP ${step} failed: ${r.code} ${r.lines.join(' ').slice(0, 200)}`);
  return r;
}

async function command(conn: Connection, line: string, codes: readonly number[], step: string): Promise<Reply> {
  conn.write(`${line}\r\n`);
  return expect(conn, codes, step);
}

/** EHLO, returning the advertised extensions keyed by upper-case keyword. */
async function ehlo(conn: Connection, name: string): Promise<Map<string, string>> {
  const r = await command(conn, `EHLO ${name}`, [250], 'EHLO');
  const ext = new Map<string, string>();
  for (const line of r.lines.slice(1)) {
    const [kw, ...rest] = line.trim().split(/\s+/);
    if (kw) ext.set(kw.toUpperCase(), rest.join(' ').toUpperCase());
  }
  return ext;
}

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

/**
 * The bare address out of `Name <a@b.c>` or `a@b.c`, refusing anything that
 * could smuggle a command. Printable ASCII only: a non-ASCII address needs the
 * SMTPUTF8 extension, which this client does not speak.
 */
export function envelopeAddress(addr: string): string {
  const m = /<([^<>]*)>\s*$/.exec(addr);
  const bare = (m ? (m[1] as string) : addr).trim();
  if (!/^[\x21-\x7e]+$/.test(bare) || !/^[^<>@]+@[^<>@]+$/.test(bare))
    throw new Error(`not a usable email address: ${JSON.stringify(addr.slice(0, 80))}`);
  return bare;
}

/** A header value on one line. CR and LF are dropped so a value cannot add headers. */
function oneLine(v: string): string {
  return v.replace(/[\r\n]+/g, ' ').trim();
}

/** RFC 2047 encoding for a header value that is not plain ASCII. */
function encodeWord(v: string): string {
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${b64(v)}?=`;
}

/** An address header, encoding a non-ASCII display name. */
function addressHeader(v: string): string {
  const line = oneLine(v);
  const m = /^(.*?)\s*<([^<>]*)>$/.exec(line);
  if (!m || !m[1]) return line;
  const name = m[1].replace(/^"(.*)"$/, '$1');
  return `${/^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, '')}"` : encodeWord(name)} <${m[2]}>`;
}

function base64Lines(s: string): string {
  return (b64(s).match(/.{1,76}/g) ?? []).join('\r\n');
}

/** The full message: headers plus a text and an HTML alternative, CRLF line endings. */
export function buildMessage(msg: SmtpMessage, now = new Date()): string {
  const boundary = `qb-${randomUUID()}`;
  const domain = envelopeAddress(msg.from).split('@')[1];
  const headers = [
    `From: ${addressHeader(msg.from)}`,
    `To: ${addressHeader(msg.to)}`,
    ...(msg.replyTo ? [`Reply-To: ${addressHeader(msg.replyTo)}`] : []),
    `Subject: ${encodeWord(oneLine(msg.subject))}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type: string, body: string) =>
    [`--${boundary}`, `Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', base64Lines(body)].join('\r\n');
  return [...headers, '', part('text/plain', msg.text), part('text/html', msg.html), `--${boundary}--`, ''].join('\r\n');
}

/** Deliver one message. Resolves when the server accepted it; throws with the server's reply otherwise. */
export async function sendSmtp(cfg: SmtpConfig, msg: SmtpMessage): Promise<void> {
  const from = envelopeAddress(msg.from);
  const to = envelopeAddress(msg.to);
  const implicitTls = cfg.secure ?? cfg.port === 465;
  const socket = implicitTls
    ? tlsConnect({
        ...cfg.tls,
        host: cfg.host,
        port: cfg.port,
        ...(isIP(cfg.host) ? {} : { servername: cfg.host }),
        ...verified(cfg.host),
      })
    : netConnect({ host: cfg.host, port: cfg.port });
  const conn = new Connection(socket);
  const timer = setTimeout(() => conn.socket.destroy(new Error('the SMTP server did not answer in time')), cfg.timeoutMs ?? 15_000);
  // The EHLO name should be a domain; the sender's domain is the most honest
  // one this process knows.
  const name = from.split('@')[1] as string;
  try {
    await expect(conn, [220], 'greeting');
    let ext = await ehlo(conn, name);
    let secure = implicitTls;
    if (!secure && ext.has('STARTTLS')) {
      await command(conn, 'STARTTLS', [220], 'STARTTLS');
      await conn.upgrade(cfg.host, cfg.tls);
      secure = true;
      ext = await ehlo(conn, name);
    }
    if (cfg.user) {
      if (!secure) throw new Error('the SMTP server offers no TLS, so quellbot will not send it the password');
      const mechanisms = ext.get('AUTH') ?? '';
      if (/\bPLAIN\b/.test(mechanisms)) {
        await command(conn, `AUTH PLAIN ${b64(`\0${cfg.user}\0${cfg.password ?? ''}`)}`, [235], 'AUTH');
      } else if (/\bLOGIN\b/.test(mechanisms)) {
        await command(conn, 'AUTH LOGIN', [334], 'AUTH');
        await command(conn, b64(cfg.user), [334], 'AUTH');
        await command(conn, b64(cfg.password ?? ''), [235], 'AUTH');
      } else {
        throw new Error('the SMTP server offers neither AUTH PLAIN nor AUTH LOGIN');
      }
    }
    await command(conn, `MAIL FROM:<${from}>`, [250], 'MAIL FROM');
    await command(conn, `RCPT TO:<${to}>`, [250, 251], 'RCPT TO');
    await command(conn, 'DATA', [354], 'DATA');
    // Dot-stuffing: a line that starts with "." would otherwise end the message early.
    conn.write(`${buildMessage(msg).replace(/^\./gm, '..')}\r\n.\r\n`);
    await expect(conn, [250], 'message');
    conn.write('QUIT\r\n');
    await conn.reply().catch(() => undefined);
  } finally {
    clearTimeout(timer);
    conn.socket.destroy();
  }
}
