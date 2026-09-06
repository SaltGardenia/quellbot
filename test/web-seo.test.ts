/**
 * The site's search-facing files agree with each other and with the pages on
 * disk. A post added under web/blog/ without a sitemap and feed entry is
 * invisible to crawlers and feed readers alike; a sitemap URL with no page
 * behind it is a 404 reported straight back from Search Console. Neither is
 * caught by the typecheck, so this is where they are caught.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexNowUrls } from '../scripts/indexnow-urls.ts';
import { OG_CARDS, fileName } from '../scripts/og-cards.ts';

const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const ORIGIN = 'https://quellbot.dev';

function tagged(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([^<]+)</${tag}>`, 'g'))].map((m) => m[1]!);
}

/** The file Vercel serves for a clean URL, or null when there is none. */
function fileFor(url: string): string | null {
  const path = url.slice(ORIGIN.length) || '/';
  if (path === '/') return 'index.html';
  const rel = path.replace(/^\//, '');
  for (const candidate of [`${rel}.html`, `${rel}/index.html`, rel]) {
    if (existsSync(join(WEB, candidate))) return candidate;
  }
  return null;
}

const sitemapUrls = tagged(readFileSync(join(WEB, 'sitemap.xml'), 'utf8'), 'loc');
const postUrls = sitemapUrls.filter((u) => u.startsWith(`${ORIGIN}/blog/`));

function pagesOnDisk(): string[] {
  // Search Console's ownership file is served, not published: it stays out of the sitemap.
  const top = readdirSync(WEB)
    .filter((f) => f.endsWith('.html') && !/^google[0-9a-f]+\.html$/.test(f))
    .map((f) => (f === 'index.html' ? '/' : `/${f.slice(0, -'.html'.length)}`));
  const posts = readdirSync(join(WEB, 'blog'))
    .filter((f) => f.endsWith('.html'))
    .map((f) => `/blog/${f.slice(0, -'.html'.length)}`);
  return [...top, ...posts];
}

test('every sitemap URL is a page on disk, and every page on disk is in the sitemap', () => {
  for (const u of sitemapUrls) assert.ok(fileFor(u), `${u} has no file under web/`);
  for (const p of pagesOnDisk()) assert.ok(sitemapUrls.includes(ORIGIN + p), `${p} is missing from sitemap.xml`);
  assert.equal(new Set(sitemapUrls).size, sitemapUrls.length, 'no URL is listed twice');
});

test('every page carries a title, a description, and a canonical equal to its sitemap URL', () => {
  for (const u of sitemapUrls) {
    const html = readFileSync(join(WEB, fileFor(u)!), 'utf8');
    assert.match(html, /<title>[^<]{10,}<\/title>/, `${u}: title`);
    assert.match(html, /<meta name="description" content="[^"]{50,}">/, `${u}: description`);
    assert.equal(/<link rel="canonical" href="([^"]+)">/.exec(html)?.[1], u, `${u}: canonical`);
    assert.equal(/<meta property="og:url" content="([^"]+)">/.exec(html)?.[1], u, `${u}: og:url`);
  }
});

test('every post is an article with structured data, and the index links each one', () => {
  assert.ok(postUrls.length >= 1, 'there is at least one post');
  const index = readFileSync(join(WEB, 'blog.html'), 'utf8');
  for (const u of postUrls) {
    const html = readFileSync(join(WEB, fileFor(u)!), 'utf8');
    assert.match(html, /<meta property="og:type" content="article">/, `${u}: og:type`);
    assert.match(html, /"@type":"BlogPosting"/, `${u}: BlogPosting JSON-LD`);
    assert.match(html, /<meta property="article:published_time" content="\d{4}-\d{2}-\d{2}/, `${u}: published_time`);
    assert.ok(index.includes(`href="${u.slice(ORIGIN.length)}"`), `${u} is not linked from /blog`);
  }
});

/**
 * A card that exists is not a card that works: a truncated or wrongly sized PNG
 * at the expected path renders as a blank or cropped preview. Read the header
 * and the terminal chunk instead of trusting the filename.
 */
function assertCardImage(file: string, why: string): void {
  const png = readFileSync(join(WEB, file));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${why}: ${file} is not a PNG`);
  assert.equal(png.subarray(12, 16).toString('latin1'), 'IHDR', `${why}: ${file} has no header chunk`);
  assert.equal(png.readUInt32BE(16), 1200, `${why}: ${file} is not 1200 wide`);
  assert.equal(png.readUInt32BE(20), 630, `${why}: ${file} is not 630 tall`);
  assert.equal(png.subarray(-8, -4).toString('latin1'), 'IEND', `${why}: ${file} is truncated`);
}

test('every page points at its own social card, and every card is a real 1200x630 image', () => {
  const expected = new Map(OG_CARDS.map((c) => [c.page, `assets/og/${fileName(c)}`]));
  for (const u of sitemapUrls) {
    const page = u.slice(ORIGIN.length) || '/';
    const file = expected.get(page);
    // Sharing /privacy must not show the home headline, so no two pages share a card.
    assert.ok(file, `${u} has no card of its own in OG_CARDS`);
    const html = readFileSync(join(WEB, fileFor(u)!), 'utf8');
    assert.equal(
      /<meta property="og:image" content="([^"]+)">/.exec(html)?.[1],
      `${ORIGIN}/${file}`,
      `${u}: og:image is not this page's card`,
    );
    // X reads its own tag and ignores og:image, so a page that updates one and
    // not the other shows a stale card on exactly one network.
    assert.equal(
      /<meta name="twitter:image" content="([^"]+)">/.exec(html)?.[1],
      `${ORIGIN}/${file}`,
      `${u}: twitter:image`,
    );
    assert.match(html, /<meta property="og:image:alt" content="[^"]{10,}">/, `${u}: og:image:alt`);
    // Without max-image-preview:large Google holds every result to a thumbnail
    // it will not show, so the card exists and nobody ever sees it.
    assert.match(html, /<meta name="robots" content="[^"]*max-image-preview:large[^"]*">/, `${u}: robots`);
    assertCardImage(file, u);
  }
  for (const card of OG_CARDS) {
    assert.ok(sitemapUrls.includes(card.page === '/' ? `${ORIGIN}/` : ORIGIN + card.page), `${card.page}: card has no page`);
    assertCardImage(`assets/og/${fileName(card)}`, card.page);
  }
});

test('the feed lists exactly the posts in the sitemap, newest first', () => {
  const feed = readFileSync(join(WEB, 'blog/feed.xml'), 'utf8');
  const links = tagged(feed, 'link').filter((l) => l.startsWith(`${ORIGIN}/blog/`));
  // Sorted arrays, not Sets: a post listed twice in the feed must fail here,
  // since a reader would receive it twice.
  assert.deepEqual([...links].sort(), [...postUrls].sort());
  const dates = tagged(feed, 'pubDate').map((d) => Date.parse(d));
  assert.ok(dates.every((d) => !Number.isNaN(d)), 'every pubDate parses');
  assert.deepEqual(dates, [...dates].sort((a, b) => b - a));
});

test('every page advertises the feed, and nobody links a blog URL the sitemap does not know', () => {
  for (const u of sitemapUrls) {
    const html = readFileSync(join(WEB, fileFor(u)!), 'utf8');
    assert.match(html, /<link rel="alternate" type="application\/rss\+xml"[^>]*href="https:\/\/quellbot\.dev\/blog\/feed\.xml">/, `${u}: feed link`);
    for (const m of html.matchAll(/href="(\/blog\/[^"#?]+)"/g)) {
      const target = m[1]!;
      if (target === '/blog/feed.xml') continue;
      assert.ok(sitemapUrls.includes(ORIGIN + target), `${u} links ${target}, which is not in the sitemap`);
    }
  }
});

test('exactly one IndexNow key file is published, and it contains its own name', () => {
  const keys = readdirSync(WEB).filter((f) => /^[0-9a-f]{32}\.txt$/.test(f));
  assert.equal(keys.length, 1);
  assert.equal(readFileSync(join(WEB, keys[0]!), 'utf8').trim(), keys[0]!.slice(0, -'.txt'.length));
});

test('llms.txt points only at pages that exist', () => {
  const txt = readFileSync(join(WEB, 'llms.txt'), 'utf8');
  const links = [...txt.matchAll(/\]\((https:\/\/quellbot\.dev[^)#]*)/g)].map((m) => m[1]!);
  assert.ok(links.length >= 10);
  for (const l of links) {
    if (l.endsWith('.xml')) assert.ok(existsSync(join(WEB, l.slice(ORIGIN.length + 1))), `${l} is missing`);
    else assert.ok(fileFor(l.replace(/\/$/, '') || ORIGIN + '/'), `${l} has no page`);
  }
});

test('an IndexNow submission resolves paths against the site and refuses other hosts', () => {
  assert.deepEqual(indexNowUrls(['pricing', '/blog', 'https://quellbot.dev/terms'], ORIGIN), [
    'https://quellbot.dev/pricing',
    'https://quellbot.dev/blog',
    'https://quellbot.dev/terms',
  ]);
  assert.throws(() => indexNowUrls(['https://example.com/'], ORIGIN), /must be on https:\/\/quellbot\.dev/);
  assert.throws(() => indexNowUrls(['/blog', 'http://quellbot.dev/'], ORIGIN), /must be on/, 'a plain-http twin is another origin');
});

test('the FAQ answers are in the page and in its structured data, in agreement', () => {
  const html = readFileSync(join(WEB, 'faq.html'), 'utf8');
  const ld = /<script type="application\/ld\+json">\s*(\{[\s\S]*?\})\s*<\/script>/.exec(html)?.[1];
  assert.ok(ld, 'the FAQ carries structured data');
  const doc = JSON.parse(ld) as { '@type': string; mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> };
  assert.equal(doc['@type'], 'FAQPage');
  assert.ok(doc.mainEntity.length >= 10, 'enough questions to be worth the page');

  // Search the page WITHOUT its structured data: the block being checked
  // contains every question and answer, so searching the whole document let a
  // deleted <details> pass on the strength of its own JSON-LD entry.
  const visible = html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g, '');
  for (const q of doc.mainEntity) {
    // Google drops FAQ markup whose answers are not on the page, and an answer
    // engine quoting text a reader cannot find is worse than no markup at all.
    assert.ok(visible.includes(q.name.replace(/&/g, '&amp;')), `the page asks: ${q.name}`);
    const opening = q.acceptedAnswer.text.slice(0, 40).replace(/&/g, '&amp;');
    assert.ok(visible.includes(opening), `the page answers: ${q.name}`);
  }
});

test('llms-full.txt carries the facts that are most often got wrong', () => {
  const txt = readFileSync(join(WEB, 'llms-full.txt'), 'utf8');
  assert.ok(txt.length > 2000, 'it is the full document, not a stub');
  // Each of these has been stated wrongly about quellbot somewhere already.
  assert.match(txt, /never merges/i);
  assert.match(txt, /no self-hosted/i);
  assert.match(txt, /never stores repository source/i);
  assert.match(txt, /no markup on model spend|never marks up/i);
  for (const l of [...txt.matchAll(/https:\/\/quellbot\.dev([^\s)]*)/g)].map((m) => m[1]!)) {
    if (l === '' || l.endsWith('.txt')) continue;
    assert.ok(fileFor(`${ORIGIN}${l}`), `llms-full.txt links ${l}, which has no page`);
  }
});

test('robots.txt names the answer engines and still points at the sitemap', () => {
  const txt = readFileSync(join(WEB, 'robots.txt'), 'utf8');
  for (const bot of ['GPTBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended']) {
    assert.match(txt, new RegExp(`User-agent: ${bot}\\nAllow: /`), `${bot} is allowed explicitly`);
  }
  assert.match(txt, /^Sitemap: https:\/\/quellbot\.dev\/sitemap\.xml$/m);
  assert.doesNotMatch(txt, /^Disallow: \/$/m, 'nothing blocks the whole site');
});
