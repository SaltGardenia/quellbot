/**
 * Renders every social card in scripts/og-cards.ts to web/assets/og/*.png.
 *
 * Run it after editing a card or adding a page, and commit the PNGs: they are
 * served as static assets, so nothing renders at request time and the site
 * keeps its zero-build-step deploy. Chrome is the renderer because it is the
 * one that already agrees with the site's own CSS; it is a local tool, not a
 * dependency of anything that ships.
 *
 *   pnpm og
 *   CHROME=/path/to/chrome pnpm og
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { OG_CARDS, cardHtml, fileName } from './og-cards.ts';

const CANDIDATES = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter((p): p is string => Boolean(p));

const chrome = CANDIDATES.find((p) => existsSync(p));
if (!chrome) throw new Error(`no Chrome found. Tried:\n  ${CANDIDATES.join('\n  ')}\nSet CHROME to its path.`);

const GIVE_UP_MS = 30_000;

/** A PNG is finished when its last chunk is IEND, so a half-written file never passes. */
function complete(file: string): boolean {
  if (!existsSync(file)) return false;
  const buf = readFileSync(file);
  return buf.length > 8 && buf.subarray(-8, -4).toString('latin1') === 'IEND';
}

/**
 * Chrome's headless mode writes the screenshot and then keeps running, so this
 * waits for a finished PNG and then ends the process itself rather than
 * blocking forever on an exit that never comes.
 */
async function shoot(html: string, out: string, profile: string): Promise<void> {
  rmSync(out, { force: true });
  const child = spawn(
    chrome!,
    [
      '--headless',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-color-profile=srgb',
      '--window-size=1200,630',
      // the webfonts come off the network: let virtual time run on so the
      // capture happens after they have swapped in, not in the fallback face
      '--virtual-time-budget=5000',
      `--screenshot=${out}`,
      `--user-data-dir=${profile}`,
      `file://${html}`,
    ],
    { stdio: 'ignore' },
  );
  try {
    for (let waited = 0; waited < GIVE_UP_MS; waited += 250) {
      await sleep(250);
      // one extra beat after the file lands, so a slow disk cannot truncate it
      if (complete(out)) return void (await sleep(250));
    }
    throw new Error(`Chrome wrote no PNG for ${out} within ${GIVE_UP_MS / 1000}s`);
  } finally {
    child.kill('SIGKILL');
  }
}

const out = fileURLToPath(new URL('../web/assets/og/', import.meta.url));
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'quellbot-og-'));

try {
  const page = join(work, 'card.html');
  for (const card of OG_CARDS) {
    writeFileSync(page, cardHtml(card));
    await shoot(page, join(out, fileName(card)), join(work, 'profile'));
    console.log(`${fileName(card)}  <-  ${card.page}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${OG_CARDS.length} card(s) written to web/assets/og/`);
