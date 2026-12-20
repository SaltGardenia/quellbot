// The docs theme: VitePress's default theme, dressed like the home
// page at quellbot.dev (see ./style.css) plus a few home-page pieces, and the
// components the pages use for screenshots, feature clips and diagrams.
import { h } from 'vue';
import type { Theme } from 'vitepress';
import DefaultTheme from 'vitepress/theme';
import HomeHeroVisual from './components/HomeHeroVisual.vue';
import HomePaths from './components/HomePaths.vue';
import DocShot from './components/DocShot.vue';
import DocClip from './components/DocClip.vue';
import Mermaid from './components/Mermaid.vue';
import './style.css';

export default {
  extends: DefaultTheme,
  Layout: () =>
    h(DefaultTheme.Layout, null, {
      'home-hero-image': () => h(HomeHeroVisual),
      'home-features-before': () => h(HomePaths),
    }),
  enhanceApp({ app }) {
    app.component('DocShot', DocShot);
    app.component('DocClip', DocClip);
    // Takes the place of the one vitepress-plugin-mermaid registers.
    app.component('Mermaid', Mermaid);
  },
} satisfies Theme;
