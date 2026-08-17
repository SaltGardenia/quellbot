import { defineConfig } from 'vitepress';
import { withMermaid } from 'vitepress-plugin-mermaid';

// https://vitepress.dev/reference/site-config
export default withMermaid(
  defineConfig({
    title: 'quellbot',
    description:
      'Turn issues into pull requests. An open-source, self-hosted GitHub App that fixes labeled or slugged issues with a Claude agent.',
    lang: 'en-US',
    lastUpdated: true,
    cleanUrls: true,
    ignoreDeadLinks: true,

    head: [['link', { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }]],

    themeConfig: {
      logo: '/logo.svg',
      nav: [
        { text: 'Guide', link: '/guide/getting-started' },
        { text: 'Configuration', link: '/guide/configuration' },
        { text: 'Runners', link: '/guide/runners' },
        { text: 'GitHub', link: 'https://github.com/abdulmunimjemal/quellbot' },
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
            { text: 'Configuration & secrets', link: '/guide/configuration' },
            { text: 'Choosing a runner', link: '/guide/runners' },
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

      socialLinks: [{ icon: 'github', link: 'https://github.com/abdulmunimjemal/quellbot' }],

      search: { provider: 'local' },

      footer: {
        message: 'MIT Licensed. Self-hosted. Your keys, your repos.',
        copyright: 'quellbot',
      },
    },
  }),
);
