import { fileURLToPath } from 'node:url';
import { defineConfig, type DefaultTheme } from 'vitepress';
import { withMermaid } from 'vitepress-plugin-mermaid';
import { calloutContainers } from './callouts.ts';
import { assertOwnDiagrams, assertReadableCode } from './checks.ts';

const SITE = 'https://quellbot.dev/docs';
const REPO = 'https://github.com/abdulmunimjemal/quellbot';

// One sidebar for the whole site, in the order a new reader needs it: try it,
// deploy it, connect a model, use it, tune it, understand it, get help, and
// finally work on it.
const sidebar: DefaultTheme.SidebarItem[] = [
  {
    text: 'Get started',
    items: [
      { text: 'What is quellbot?', link: '/start/' },
      { text: 'Quickstart in 15 minutes', link: '/start/quickstart' },
      { text: 'How it compares', link: '/start/compare' },
    ],
  },
  {
    text: 'Deploy',
    collapsed: false,
    items: [
      { text: 'Create the GitHub App', link: '/deploy/github-app' },
      { text: 'Fly.io (recommended)', link: '/deploy/fly' },
      { text: 'Docker', link: '/deploy/docker' },
      { text: 'Manage your team', link: '/deploy/team' },
      { text: 'Check a deployment', link: '/deploy/doctor' },
      { text: 'Database', link: '/deploy/database' },
      { text: 'Domains and HTTPS', link: '/deploy/domains' },
      { text: 'Upgrading', link: '/deploy/upgrading' },
      { text: 'Backups', link: '/deploy/backups' },
    ],
  },
  {
    text: 'Connect a model',
    collapsed: false,
    items: [
      { text: 'Claude subscription', link: '/connect/claude-subscription' },
      { text: 'ChatGPT subscription', link: '/connect/chatgpt-subscription' },
      { text: 'Anthropic API key', link: '/connect/anthropic-api-key' },
      { text: 'OpenAI API key', link: '/connect/openai-api-key' },
      { text: 'Models and effort', link: '/connect/models' },
      { text: 'The connect CLI', link: '/connect/cli' },
    ],
  },
  {
    text: 'Use it',
    collapsed: false,
    items: [
      { text: 'Plan and build', link: '/use/plan-and-build' },
      { text: 'PR review', link: '/use/pr-review' },
      { text: 'Replies', link: '/use/replies' },
      { text: 'CI triage', link: '/use/ci-triage' },
      { text: 'Release notes', link: '/use/release-notes' },
      { text: 'Issue labels', link: '/use/issue-labels' },
      { text: 'Commands', link: '/use/commands' },
      { text: 'Budgets and alerts', link: '/use/budgets' },
      { text: 'The console', link: '/use/console' },
    ],
  },
  {
    text: 'Configure',
    collapsed: false,
    items: [
      { text: 'quellbot.yml reference', link: '/configure/quellbot-yml' },
      { text: 'Environment reference', link: '/configure/environment' },
      { text: 'Examples', link: '/configure/examples' },
    ],
  },
  {
    text: 'Understand it',
    collapsed: false,
    items: [
      { text: 'Architecture', link: '/understand/architecture' },
      { text: 'How a run works', link: '/understand/how-a-run-works' },
      { text: 'Security model', link: '/understand/security' },
      { text: 'Prompt design', link: '/understand/prompts' },
      { text: 'Review benchmark', link: '/understand/benchmark' },
      { text: 'Known limitations', link: '/understand/limitations' },
    ],
  },
  {
    text: 'Help',
    collapsed: false,
    items: [
      { text: 'Troubleshooting', link: '/help/troubleshooting' },
      { text: 'FAQ', link: '/help/faq' },
      { text: 'Support', link: '/help/support' },
    ],
  },
  {
    text: 'Contribute',
    collapsed: false,
    items: [
      { text: 'Development setup', link: '/contribute/' },
      { text: 'Code tour', link: '/contribute/code-tour' },
      { text: 'Testing', link: '/contribute/testing' },
      { text: 'Writing prompts', link: '/contribute/prompts' },
      { text: 'Releasing', link: '/contribute/releasing' },
      {
        text: 'Design decisions',
        link: '/contribute/decisions/',
        collapsed: true,
        items: [
          { text: '0001. node:http, no framework', link: '/contribute/decisions/0001-node-http' },
          { text: '0002. Two runtime dependencies', link: '/contribute/decisions/0002-near-zero-dependencies' },
          { text: '0003. CLI lanes, not an SDK', link: '/contribute/decisions/0003-cli-lanes' },
          { text: '0004. Compute only in runners', link: '/contribute/decisions/0004-compute-only-in-runners' },
          { text: '0005. One machine per run', link: '/contribute/decisions/0005-one-machine-per-run' },
          { text: '0006. Fly.io and Docker runners', link: '/contribute/decisions/0006-fly-and-docker-runners' },
          { text: '0007. Runners hand back files', link: '/contribute/decisions/0007-runners-hand-back-files' },
          { text: '0008. The policy gate', link: '/contribute/decisions/0008-policy-gate' },
          { text: '0009. Fenced prompts', link: '/contribute/decisions/0009-fenced-prompts' },
          { text: '0010. Prompts as files', link: '/contribute/decisions/0010-prompts-as-files' },
          { text: '0011. Write access starts work', link: '/contribute/decisions/0011-write-access-starts-work' },
          { text: '0012. Budget by accounting', link: '/contribute/decisions/0012-budget-by-accounting' },
          { text: '0013. Numbered migrations', link: '/contribute/decisions/0013-numbered-migrations' },
          { text: '0014. Self-hosted, one team', link: '/contribute/decisions/0014-self-hosted-single-team' },
          { text: '0015. AGPL-3.0', link: '/contribute/decisions/0015-agpl' },
        ],
      },
    ],
  },
];

// The Vitesse code themes draw comments, punctuation and some names too faint to
// read on our backgrounds. Each of these is the same hue, moved just far enough
// to reach a contrast of 4.5 to 1.
const READABLE_CODE: Record<string, Record<string, string>> = {
  'vitesse-light': {
    '#b56959': '#98584b',
    '#999999': '#686868',
    '#b5695977': '#98584b',
    '#a65e2b': '#9c5828',
    '#59873a': '#4c7331',
    '#998418': '#796813',
    '#b07d48': '#886037',
    '#a0ada0': '#636b63',
    '#ab5959': '#9f5353',
    '#2f798a': '#2c7282',
    '#99841877': '#796813',
    '#393a3490': '#393a34',
    '#2e8f82': '#26756b',
  },
  'vitesse-dark': {
    '#666666': '#828282',
    '#c98a7d77': '#c98a7d',
    '#758575dd': '#758575',
    '#b8a96577': '#b8a965',
  },
};

/** Counted while the pages are written, see checks.ts. */
let pagesWithDiagrams = 0;

// https://vitepress.dev/reference/site-config
export default withMermaid(
  defineConfig({
    title: 'quellbot',
    titleTemplate: ':title · quellbot docs',
    description:
      'Documentation for quellbot, an open-source AI teammate for GitHub. It reviews every pull request, explains failed CI and turns issues into pull requests, and it never merges.',
    lang: 'en-US',
    lastUpdated: true,
    cleanUrls: true,
    // Every internal link must resolve. A broken link fails the build, and CI
    // builds the site on every pull request.
    ignoreDeadLinks: false,
    vite: {
      resolve: {
        // The plugin's own component loads all of Mermaid on every page. Ours
        // loads it only where there is a diagram.
        alias: { 'vitepress-plugin-mermaid/Mermaid.vue': fileURLToPath(new URL('./theme/components/Mermaid.vue', import.meta.url)) },
      },
    },
    // VitePress tells every page to fetch Mermaid ahead of time. Pages with a
    // diagram ask for it themselves.
    transformHtml: (html, id, { page }) => {
      assertReadableCode(html, page);
      if (html.includes('class="qb-diagram"')) pagesWithDiagrams++;
      return html.replace(/<link rel="(?:modulepreload|prefetch)" href="[^"]*mermaid[^"]*">\s*/g, '');
    },
    buildEnd: () => assertOwnDiagrams(pagesWithDiagrams),
    // Follows the reader's system, like the home page.
    appearance: true,

    // The trailing slash keeps /docs in each address.
    sitemap: { hostname: `${SITE}/` },

    head: [
      ['link', { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
      ['link', { rel: 'preconnect', href: 'https://fonts.googleapis.com' }],
      ['link', { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' }],
      [
        'link',
        {
          rel: 'stylesheet',
          href: 'https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400..700&family=JetBrains+Mono:wght@400;500;600&display=swap',
        },
      ],
      ['meta', { name: 'theme-color', media: '(prefers-color-scheme: light)', content: '#f7f7f4' }],
      ['meta', { name: 'theme-color', media: '(prefers-color-scheme: dark)', content: '#0c0c0b' }],
      ['meta', { property: 'og:site_name', content: 'quellbot docs' }],
      ['meta', { property: 'og:image', content: 'https://quellbot.dev/og.png' }],
      ['meta', { property: 'og:image:alt', content: 'quellbot: open-source code review for GitHub, hosted or on your own servers.' }],
      ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
      // X reads its own tags and ignores og:image, so the docs need both or a
      // shared docs link keeps whatever preview X cached first.
      ['meta', { name: 'twitter:image', content: 'https://quellbot.dev/og.png' }],
      ['meta', { name: 'twitter:image:alt', content: 'quellbot: open-source code review for GitHub, hosted or on your own servers.' }],
    ],

    // Each page gets a canonical URL on the docs host, so a copy served from a
    // preview deploy never competes with the real page in search.
    transformPageData(pageData) {
      const path = pageData.relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '');
      pageData.frontmatter.head ??= [];
      pageData.frontmatter.head.push(['link', { rel: 'canonical', href: `${SITE}/${path}` }]);
    },

    markdown: {
      theme: { light: 'vitesse-light', dark: 'vitesse-dark' },
      codeTransformers: [
        {
          name: 'quellbot:readable-code',
          preprocess(_code, options) {
            options.colorReplacements = { ...options.colorReplacements, ...READABLE_CODE };
          },
        },
      ],
      config: (md) => {
        md.use(calloutContainers);
      },
    },

    mermaid: {
      theme: 'base',
      fontFamily: '"Instrument Sans", ui-sans-serif, system-ui, sans-serif',
      // Sequence diagrams read top to bottom; repeating the participants at
      // the foot only makes them taller. Narrower boxes and margins keep a
      // five-participant flow close to the content width, so the text is not
      // scaled down to fit.
      sequence: { mirrorActors: false, width: 118, actorMargin: 26, diagramMarginX: 12, messageMargin: 32 },
    },

    themeConfig: {
      logo: { light: '/logo-light.svg', dark: '/logo.svg', alt: 'quellbot' },
      siteTitle: 'quellbot',
      // The name in the corner leads to the home page, and Docs to the docs.
      logoLink: { link: 'https://quellbot.dev/', target: '_self' },

      nav: [
        { text: 'Docs', link: '/', activeMatch: '^/$' },
        { text: 'Get started', link: '/start/quickstart', activeMatch: '^/start/' },
        { text: 'Deploy', link: '/deploy/fly', activeMatch: '^/deploy/' },
        {
          text: 'Reference',
          activeMatch: '^/configure/',
          items: [
            { text: 'quellbot.yml', link: '/configure/quellbot-yml' },
            { text: 'Environment', link: '/configure/environment' },
            { text: 'Examples', link: '/configure/examples' },
          ],
        },
        { text: 'Contribute', link: '/contribute/', activeMatch: '^/contribute/' },
      ],

      sidebar,

      socialLinks: [{ icon: 'github', link: REPO }],

      editLink: {
        pattern: `${REPO}/edit/main/docs/:path`,
        text: 'Suggest a change to this page',
      },

      outline: { level: [2, 3], label: 'On this page' },

      search: { provider: 'local' },

      footer: {
        message: 'Released under the AGPL-3.0. Your keys, your repos, your servers.',
        copyright: 'quellbot',
      },
    },
  }),
);
