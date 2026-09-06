/**
 * The social cards, one per page. A link shared to Slack, X or LinkedIn shows
 * the card, not the page, so five posts behind one house image all look like
 * the same link. Kept apart from the renderer as plain data plus a pure
 * template, so the test can hold the pages and the cards to each other without
 * starting a browser.
 */

export type OgCard = {
  /** Site-root path of the page this card belongs to. */
  readonly page: string;
  /** Small mono line above the headline. */
  readonly eyebrow: string;
  /** The headline. Sized by length, so a long title still fits the frame. */
  readonly title: string;
  /** Two lines at most: anything longer is clipped by the frame, not wrapped. */
  readonly sub: string;
};

/** The file a card is written to under web/assets/og/. */
export function fileName(card: OgCard): string {
  return `${card.page === '/' ? 'home' : card.page.replace(/^\//, '').replace(/\//g, '-')}.png`;
}

export const OG_CARDS: readonly OgCard[] = [
  {
    page: '/',
    eyebrow: 'AI dev teammate for GitHub',
    title: 'Writing code got fast. The bottleneck moved to review.',
    sub: 'Reviews every pull request, explains failed CI, turns issues into pull requests. Runs in an ephemeral machine in your own cloud, and never merges.',
  },
  {
    page: '/pricing',
    eyebrow: 'Pricing',
    title: 'Public repositories are free, forever.',
    sub: 'No per-seat pricing and no markup on model spend. One flat plan unlocks private repositories for the whole team.',
  },
  {
    page: '/blog',
    eyebrow: 'Blog',
    title: 'Notes on the verification half of the dev loop',
    sub: 'How an AI teammate reviews pull requests, explains red CI, and turns issues into pull requests without ever merging.',
  },
  {
    page: '/faq',
    eyebrow: 'FAQ',
    title: 'Questions, answered plainly',
    sub: 'What quellbot does, where it runs, what it costs, and what it will never do.',
  },
  {
    page: '/terms',
    eyebrow: 'Legal',
    title: 'Terms of Service',
    sub: 'What quellbot does on your repositories, what it will never do, and what you agree to by installing it.',
  },
  {
    page: '/privacy',
    eyebrow: 'Legal',
    title: 'Privacy Policy',
    sub: 'How quellbot handles your GitHub identity, your repository content, and the credentials you connect.',
  },
  {
    page: '/refunds',
    eyebrow: 'Legal',
    title: 'Refund and Cancellation Policy',
    sub: 'How to cancel a Pro subscription, what happens to your repositories after, and when a refund applies.',
  },
  {
    page: '/blog/ai-teammate-github-issues-into-pull-requests',
    eyebrow: 'Issue to pull request',
    title: 'An AI teammate that turns GitHub issues into pull requests',
    sub: 'A throwaway machine in your own cloud, your test suite, a deterministic policy gate, and a pull request you review.',
  },
  {
    page: '/blog/ai-code-review-pull-requests',
    eyebrow: 'Code review',
    title: 'What a review bot has to get right',
    sub: 'Most AI reviewers get muted within a week. Not because the findings are wrong, but because of how they arrive.',
  },
  {
    page: '/blog/why-an-ai-coding-agent-should-never-merge',
    eyebrow: 'Security',
    title: 'Why an AI coding agent should never merge',
    sub: 'An agent with write access spends its day reading text other people wrote. Some of it will try to give it orders.',
  },
  {
    page: '/blog/bring-your-own-key-ai-dev-teammate-cost',
    eyebrow: 'Cost',
    title: 'What an AI dev teammate actually costs',
    sub: 'Three bills, and only one of them is ours. Bring your own key, see every number, pay no markup on tokens.',
  },
  {
    page: '/blog/failed-github-actions-root-cause-triage',
    eyebrow: 'CI triage',
    title: 'Red CI, explained',
    sub: 'A red check says something failed. The answer is a few thousand lines into a log. quellbot reads it so you can read a sentence.',
  },
];

/** Headline size in px. Long titles step down so the frame never clips one. */
function titleSize(title: string): number {
  if (title.length <= 34) return 72;
  if (title.length <= 52) return 62;
  if (title.length <= 72) return 54;
  return 46;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A standalone 1200x630 document. Rendered to PNG by scripts/og.ts. */
export function cardHtml(card: OgCard): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;700;800&family=Geist+Mono:wght@500&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:1200px;height:630px;overflow:hidden}
body{background:#060607;color:#f2f2ee;font-family:"Geist",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.card{position:relative;width:1200px;height:630px;padding:74px 84px;display:flex;flex-direction:column}
/* the same accent bleed the site uses, so a card reads as part of the site */
.glow{position:absolute;inset:0;background:radial-gradient(760px 460px at 100% 0%,rgba(198,242,50,.17),transparent 62%)}
.card>*{position:relative}
.mark{display:flex;align-items:center;gap:15px}
.mark svg{width:52px;height:52px}
.wordmark{font-size:34px;font-weight:800;letter-spacing:-.035em}
.wordmark span{color:#94948c}
.eyebrow{margin-top:auto;font-family:"Geist Mono",monospace;font-size:17px;font-weight:500;letter-spacing:.14em;text-transform:uppercase;color:#c6f232}
h1{margin-top:20px;font-size:${titleSize(card.title)}px;font-weight:800;line-height:1.07;letter-spacing:-.038em;max-width:19ch;text-wrap:balance}
.sub{margin-top:22px;font-size:23px;line-height:1.5;color:#94948c;max-width:44ch}
.foot{margin-top:auto;padding-top:30px;border-top:1px solid #1f1f24;display:flex;gap:14px;font-family:"Geist Mono",monospace;font-size:17px;color:#7b7b74}
.foot b{color:#c6c6bf;font-weight:500}
</style></head><body><div class="card"><div class="glow"></div>
<div class="mark"><svg viewBox="0 0 64 64" aria-hidden="true"><path d="M6 32H15L22 15 30 49 36 25 40 32H46" fill="none" stroke="#C6F232" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><rect x="50" y="25.5" width="7.5" height="13" rx="1.5" fill="#C6F232"/></svg><div class="wordmark">quell<span>bot</span></div></div>
<div class="eyebrow">${esc(card.eyebrow)}</div>
<h1>${esc(card.title)}</h1>
<p class="sub">${esc(card.sub)}</p>
<div class="foot"><b>quellbot.dev</b><span>&middot;</span><span>public repositories free forever</span></div>
</div></body></html>`;
}
