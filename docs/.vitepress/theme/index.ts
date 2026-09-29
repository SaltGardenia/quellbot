// The docs theme: VitePress's default theme, re-skinned with the quellbot
// design tokens (see ./style.css) plus a few home-page pieces.
import { h } from 'vue';
import type { Theme } from 'vitepress';
import DefaultTheme from 'vitepress/theme';
import HomeHeroVisual from './components/HomeHeroVisual.vue';
import HomePaths from './components/HomePaths.vue';
import './style.css';

export default {
  extends: DefaultTheme,
  Layout: () =>
    h(DefaultTheme.Layout, null, {
      'home-hero-image': () => h(HomeHeroVisual),
      'home-features-before': () => h(HomePaths),
    }),
} satisfies Theme;
