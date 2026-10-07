<script setup lang="ts">
// A short looping feature clip that follows the docs theme. It plays muted,
// inline and on a loop while it is on screen, and pauses when it scrolls away.
// A reader who asks for reduced motion gets the finished frame as a still,
// with the controls to play it if they want to. Before any script runs, the
// poster is what shows. The files are made by `pnpm docs:media:clips`.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useData, withBase } from 'vitepress';
import sizes from '../media-sizes.json';

const props = defineProps<{
  /** The clip, as `pr-review`: files are `clips/<name>-<theme>.mp4` and `.jpg` under /media/. */
  name: string;
  /** What the clip shows, in words. It is the caption and the video's label. */
  caption: string;
}>();

const THEMES = ['light', 'dark'] as const;
const { isDark } = useData();
const size = computed(() => (sizes as Record<string, [number, number]>)[`clips/${props.name}`] ?? [800, 600]);
const file = (theme: string, ext: string) => withBase(`/media/clips/${props.name}-${theme}.${ext}`);

const root = ref<HTMLElement | null>(null);
const videos = ref<HTMLVideoElement[]>([]);
const still = ref(false);
let onScreen = false;
let observer: IntersectionObserver | null = null;

/** Play the clip for the current theme when it is on screen, and nothing else. */
function sync(): void {
  const want = isDark.value ? 'dark' : 'light';
  for (const v of videos.value) {
    const mine = v.dataset.theme === want;
    if (mine && onScreen && !still.value) {
      if (v.preload !== 'auto') v.preload = 'auto';
      void v.play().catch(() => {});
    } else if (!v.paused) v.pause();
  }
}

onMounted(() => {
  still.value = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  observer = new IntersectionObserver(
    (entries) => {
      onScreen = entries.some((e) => e.isIntersecting);
      sync();
    },
    { threshold: 0.25 },
  );
  if (root.value) observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());
watch(isDark, sync);
</script>

<template>
  <figure ref="root" class="qb-media qb-clip">
    <div v-for="theme in THEMES" :key="theme" :class="['qb-media-frame', `qb-only-${theme}`]">
      <video
        ref="videos"
        :data-theme="theme"
        :poster="file(theme, 'jpg')"
        :width="size[0]"
        :height="size[1]"
        :aria-label="caption"
        :controls="still"
        muted
        loop
        playsinline
        preload="none"
      >
        <source :src="file(theme, 'mp4')" type="video/mp4" />
      </video>
    </div>
    <figcaption>{{ caption }}</figcaption>
  </figure>
</template>
