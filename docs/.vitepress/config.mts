import { defineConfig } from 'vitepress';
import { withMermaid } from 'vitepress-plugin-mermaid';

// https://vitepress.dev/reference/site-config
export default withMermaid(
  defineConfig({
    title: 'quellbot',
    description:
      'The AI dev teammate that turns issues into pull requests, reviews PRs, and triages CI. Hosted at console.quellbot.dev; every run happens on your own credential in your own cloud.',
    lang: 'en-US',
    lastUpdated: true,
    cleanUrls: true,
    ignoreDeadLinks: true,

    sitemap: { hostname: 'https://docs.quellbot.dev' },

    head: [
      ['link', { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
      ['meta', { property: 'og:site_name', content: 'quellbot' }],
      ['meta', { property: 'og:image', content: 'https://quellbot.dev/assets/og/home.png' }],
      ['meta', { property: 'og:image:alt', content: 'quellbot: Writing code got fast. The bottleneck moved to review.' }],
      ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
      // X reads its own tags and ignores og:image, so the docs need both or a
      // shared docs link keeps whatever preview X cached first.
      ['meta', { name: 'twitter:image', content: 'https://quellbot.dev/assets/og/home.png' }],
      ['meta', { name: 'twitter:image:alt', content: 'quellbot: Writing code got fast. The bottleneck moved to review.' }],
    ],

    themeConfig: {
      logo: '/logo.svg',
      nav: [
        { text: 'Guide', link: '/guide/getting-started' },
        { text: 'Settings', link: '/guide/configuration' },
        { text: 'Console', link: 'https://console.quellbot.dev' },
      ],

      sidebar: [
        {
          text: 'Introduction',
          items: [
            { text: 'What is quellbot?', link: '/guide/getting-started' },
            { text: 'How it works', link: '/guide/how-it-works' },
          ],
        },
        {
          text: 'Setup',
          items: [
            { text: 'Settings & configuration', link: '/guide/configuration' },
            { text: 'Where runs happen', link: '/guide/runners' },
            { text: 'Per-repo config file', link: '/guide/repo-config' },
          ],
        },
        {
          text: 'Reference',
          items: [
            { text: 'Security model', link: '/guide/security' },
            { text: 'Triggers & budgets', link: '/guide/triggers' },
          ],
        },
      ],

      search: { provider: 'local' },

      footer: {
        message: 'Your keys, your repos, your cloud.',
        copyright: 'quellbot',
      },
    },
  }),
);
