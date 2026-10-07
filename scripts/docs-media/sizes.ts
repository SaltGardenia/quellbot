/**
 * The size of every picture and clip, in CSS pixels, for the docs components
 * to put on the page. With a width and height the browser reserves the space
 * before the file arrives, so a deep link into a long page lands on its
 * heading instead of being pushed down as images above it load.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const FILE = new URL('../../docs/.vitepress/theme/media-sizes.json', import.meta.url);

export function recordSize(name: string, width: number, height: number): void {
  const all: Record<string, [number, number]> = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {};
  all[name] = [width, height];
  const lines = Object.entries(all)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, [w, h]]) => `  ${JSON.stringify(k)}: [${w}, ${h}]`);
  writeFileSync(FILE, `{\n${lines.join(',\n')}\n}\n`);
}
