// The docs theme: VitePress's default theme, re-skinned with the quellbot
// design tokens (see ./style.css) plus a few home-page pieces, and the two
// components the pages use for screenshots and feature clips.
import { h } from 'vue';
import type { Theme } from 'vitepress';
import DefaultTheme from 'vitepress/theme';
import HomeHeroVisual from './components/HomeHeroVisual.vue';
import HomePaths from './components/HomePaths.vue';
import DocShot from './components/DocShot.vue';
import DocClip from './components/DocClip.vue';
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
  },
} satisfies Theme;
