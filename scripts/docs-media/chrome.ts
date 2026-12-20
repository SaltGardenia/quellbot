/**
 * Just enough of the Chrome DevTools Protocol to take the docs' pictures:
 * start a headless Chrome, open one page, size it, run a script in it and
 * capture PNGs. Node's own WebSocket speaks to Chrome, so this needs no
 * puppeteer and no download.
 *
 * Set CHROME to the browser's path when it is not in one of the usual places.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const CANDIDATES = [
  process.env['CHROME'],
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((p): p is string => Boolean(p));

const GIVE_UP_MS = 30_000;

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/** One page, driven over its own DevTools socket. */
export class Page {
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly waiters = new Map<string, Array<(params: any) => void>>();
  private readonly ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: unknown;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p?.reject(new Error(msg.error.message));
        else p?.resolve(msg.result);
      } else if (msg.method) {
        const list = this.waiters.get(msg.method) ?? [];
        this.waiters.delete(msg.method);
        for (const w of list) w(msg.params);
      }
    });
  }

  static async connect(url: string): Promise<Page> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error(`could not reach Chrome at ${url}`)), { once: true });
    });
    return new Page(ws);
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.next++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise<T>((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  /** Resolve on the next event called `method`. */
  once(method: string): Promise<any> {
    return new Promise((resolve) => {
      const list = this.waiters.get(method) ?? [];
      list.push(resolve);
      this.waiters.set(method, list);
    });
  }

  /** Run `expression` in the page and return its (awaited) value. */
  async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value?: T }; exceptionDetails?: { exception?: { description?: string }; text: string } }>(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
    );
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as T;
  }

  /** Size the viewport in CSS pixels, rendered at `scale` device pixels each. */
  async viewport(width: number, height: number, scale = 2): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
  }

  /** Load `url` and wait until it and its web fonts are ready. */
  async goto(url: string): Promise<void> {
    const loaded = this.once('Page.loadEventFired');
    await this.send('Page.navigate', { url });
    await loaded;
    await this.eval('document.fonts.ready.then(() => true)');
  }

  /** A PNG of the viewport, or of `clip` (CSS pixels) when given. */
  async png(clip?: { x: number; y: number; width: number; height: number }): Promise<Buffer> {
    const r = await this.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      ...(clip ? { clip: { ...clip, scale: 1 }, captureBeyondViewport: true } : {}),
    });
    return Buffer.from(r.data, 'base64');
  }

  close(): void {
    this.ws.close();
  }
}

export interface Browser {
  page(): Promise<Page>;
  close(): Promise<void>;
}

/** Start a headless Chrome with a throwaway profile. */
export async function launch(): Promise<Browser> {
  const bin = CANDIDATES.find((p) => existsSync(p));
  if (!bin) throw new Error(`no Chrome found. Tried:\n  ${CANDIDATES.join('\n  ')}\nSet CHROME to its path.`);
  const profile = mkdtempSync(join(tmpdir(), 'quellbot-media-'));
  const child: ChildProcess = spawn(
    bin,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--hide-scrollbars',
      '--force-color-profile=srgb',
      '--font-render-hinting=none',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  // Chrome writes the port it chose to this file once it listens.
  const portFile = join(profile, 'DevToolsActivePort');
  let port = '';
  for (let waited = 0; !port; waited += 100) {
    if (waited > GIVE_UP_MS) {
      child.kill('SIGKILL');
      throw new Error('Chrome did not open its DevTools port');
    }
    await sleep(100);
    if (existsSync(portFile)) port = readFileSync(portFile, 'utf8').split('\n')[0] ?? '';
  }
  const pages: Page[] = [];
  return {
    async page() {
      const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
      const target = (await res.json()) as { webSocketDebuggerUrl: string };
      const page = await Page.connect(target.webSocketDebuggerUrl);
      await page.send('Page.enable');
      pages.push(page);
      return page;
    },
    async close() {
      for (const p of pages) p.close();
      child.kill('SIGKILL');
      await sleep(200);
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
