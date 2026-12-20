<script setup lang="ts">
// A console screenshot that follows the docs theme: the light picture on the
// light site, the dark one on the dark site. Both are in the page and CSS
// shows one, so the swap is instant and works before any script runs; the
// hidden one is lazy, so it is never fetched. The files are made by
// `pnpm docs:media:console` (see scripts/docs-media/).
import { computed } from 'vue';
import { withBase } from 'vitepress';
import sizes from '../media-sizes.json';

const props = defineProps<{
  /** The picture, as `console/overview`: files are `<name>-light.png` and `<name>-dark.png` under /media/. */
  name: string;
  alt: string;
  caption?: string;
}>();

const size = computed(() => (sizes as Record<string, [number, number]>)[props.name] ?? [1440, 900]);
const THEMES = ['light', 'dark'] as const;
const src = (theme: 'light' | 'dark') => withBase(`/media/${props.name}-${theme}.png`);
</script>

<template>
  <figure class="qb-media">
    <a
      v-for="theme in THEMES"
      :key="theme"
      :class="['qb-media-frame', `qb-only-${theme}`]"
      :href="src(theme)"
      target="_blank"
      rel="noopener"
    >
      <img :src="src(theme)" :alt="alt" :width="size[0]" :height="size[1]" loading="lazy" decoding="async" />
    </a>
    <figcaption v-if="caption">{{ caption }}</figcaption>
  </figure>
</template>
