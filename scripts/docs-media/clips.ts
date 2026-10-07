/**
 * The short feature clips in the docs, recorded from the HTML pages in
 * ./clips/.
 *
 * Each page draws a GitHub-like thread with quellbot's real comment wording
 * and animates it on a timeline it exposes as `qbSeek(t)`. Headless Chrome
 * steps that timeline frame by frame, so a recording is the same every time
 * and never depends on how fast the machine is. ffmpeg turns the frames into
 * a small looping H.264 MP4, plus a poster still for readers who prefer
 * reduced motion, in docs/public/media/clips/.
 *
 *   pnpm docs:media:clips                 every clip, both themes
 *   pnpm docs:media:clips pr-review       one clip
 *   pnpm docs:media:clips pr-review --still 5   one frame at 5s, for checking
 *
 * Open a page in a browser (clips/pr-review.html?theme=light) to watch it play.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch, type Page } from './chrome.ts';
import { recordSize } from './sizes.ts';

const OUT = fileURLToPath(new URL('../../docs/public/media/clips/', import.meta.url));
const PAGES = fileURLToPath(new URL('./clips/', import.meta.url));
const FPS = 30;
/**
 * CSS pixels, recorded at 1.8x: a 1440 pixel wide video. The docs show it
 * about 700 pixels wide, so 800 keeps the text close to its real size there
 * and the extra density keeps it sharp on a 2x screen.
 */
const WIDTH = 800;
const SCALE = 1.8;

const CLIPS: ReadonlyArray<{ name: string; height: number }> = [
  { name: 'pr-review', height: 600 },
  { name: 'plan-and-build', height: 600 },
  { name: 'ci-triage', height: 600 },
  { name: 'policy-gate', height: 600 },
];

async function open(page: Page, name: string, height: number, theme: 'light' | 'dark'): Promise<number> {
  await page.viewport(WIDTH, height, SCALE);
  const url = pathToFileURL(join(PAGES, `${name}.html`));
  url.search = `?theme=${theme}&record`;
  await page.goto(url.href);
  return page.eval<number>('window.qbDuration');
}

async function record(page: Page, name: string, height: number, theme: 'light' | 'dark'): Promise<void> {
  const duration = await open(page, name, height, theme);
  recordSize(`clips/${name}`, WIDTH, height);
  const frames = mkdtempSync(join(tmpdir(), `quellbot-clip-${name}-`));
  try {
    const n = Math.round(duration * FPS);
    for (let f = 0; f < n; f++) {
      await page.eval(`window.qbSeek(${f / FPS}); true`);
      writeFileSync(join(frames, `${String(f).padStart(4, '0')}.png`), await page.png());
    }
    const mp4 = join(OUT, `${name}-${theme}.mp4`);
    execFileSync(
      'ffmpeg',
      [
        ...['-v', 'error', '-y', '-framerate', String(FPS), '-i', join(frames, '%04d.png')],
        ...['-c:v', 'libx264', '-preset', 'slow', '-crf', '24', '-tune', 'animation', '-pix_fmt', 'yuv420p'],
        ...['-movflags', '+faststart', '-an', mp4],
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    // The poster is the finished frame, a second before the loop fades out.
    const poster = join(OUT, `${name}-${theme}.jpg`);
    const still = join(frames, `${String(Math.round((duration - 1) * FPS)).padStart(4, '0')}.png`);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', still, '-q:v', '4', poster], { stdio: ['ignore', 'ignore', 'inherit'] });
    const kb = (p: string): string => `${(statSync(p).size / 1024).toFixed(0)} KB`;
    console.log(`${name}-${theme}.mp4  ${kb(mp4)}  (${n} frames)   poster ${kb(poster)}`);
  } finally {
    rmSync(frames, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const stillAt = args.includes('--still') ? Number(args[args.indexOf('--still') + 1]) : null;
const only = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--still');

mkdirSync(OUT, { recursive: true });
const browser = await launch();
try {
  const page = await browser.page();
  for (const clip of CLIPS) {
    if (only.length && !only.includes(clip.name)) continue;
    for (const theme of ['dark', 'light'] as const) {
      if (stillAt === null) {
        await record(page, clip.name, clip.height, theme);
        continue;
      }
      await open(page, clip.name, clip.height, theme);
      await page.eval(`window.qbSeek(${stillAt}); true`);
      const file = join(tmpdir(), `${clip.name}-${theme}-${stillAt}s.png`);
      writeFileSync(file, await page.png());
      console.log(file);
    }
  }
} finally {
  await browser.close();
}
