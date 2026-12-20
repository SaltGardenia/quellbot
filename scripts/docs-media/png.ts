/**
 * Make a screenshot small enough to ship in the docs.
 *
 * A console screen is a few flat colours plus antialiased text, so a 256
 * colour palette holds it with no visible loss and a fraction of the bytes.
 * ffmpeg does the quantising (it is needed for the clips anyway), with no
 * dithering so flat panels stay flat.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function shrinkPng(png: Buffer): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), 'quellbot-png-'));
  try {
    const src = join(dir, 'in.png');
    const out = join(dir, 'out.png');
    writeFileSync(src, png);
    execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        src,
        '-vf',
        'split[a][b];[a]palettegen=max_colors=256:stats_mode=full:reserve_transparent=0[p];[b][p]paletteuse=dither=none',
        '-pred',
        'mixed',
        '-y',
        out,
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    const small = readFileSync(out);
    return small.length < png.length ? small : png;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
