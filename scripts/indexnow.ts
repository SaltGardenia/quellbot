/**
 * Tell the search engines behind IndexNow (Bing, Yandex, Naver, Seznam, Yep)
 * which pages of quellbot.dev changed, so they recrawl them now rather than on
 * their own schedule. Google does not take IndexNow; it reads the sitemap
 * registered in Search Console.
 *
 *   pnpm indexnow                      # every URL in web/sitemap.xml
 *   pnpm indexnow /blog /pricing       # only these paths
 *
 * The key is not a secret: the engines verify it by fetching
 * https://quellbot.dev/<key>.txt, which is committed under web/ and served
 * with the site. Run this after a deploy, never before, or that verification
 * fetch finds nothing and the submission is dropped.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { indexNowUrls } from './indexnow-urls.ts';

const ORIGIN = 'https://quellbot.dev';
const web = fileURLToPath(new URL('../web/', import.meta.url));

const keyFile = readdirSync(web).find((f) => /^[0-9a-f]{32}\.txt$/.test(f));
if (!keyFile) throw new Error('no IndexNow key file under web/ (expected <32 hex chars>.txt)');
const key = keyFile.slice(0, -'.txt'.length);

const args = process.argv.slice(2);
const urlList = args.length
  ? indexNowUrls(args, ORIGIN)
  : [...readFileSync(`${web}sitemap.xml`, 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!);

const res = await fetch('https://api.indexnow.org/IndexNow', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ host: 'quellbot.dev', key, keyLocation: `${ORIGIN}/${keyFile}`, urlList }),
});

// 200 and 202 both mean accepted; 202 is "received, key not verified yet".
console.log(`${res.status} ${res.statusText}: ${urlList.length} url(s) submitted`);
for (const u of urlList) console.log(`  ${u}`);
if (!res.ok) {
  console.log(await res.text());
  process.exitCode = 1;
}
