<script setup lang="ts">
// Draws a ```mermaid block. It replaces the plugin's own component (see the
// alias in ../../config.mts) for these reasons:
//
// - Mermaid sizes each box from its text, so it must measure with the real
//   font. The plugin draws before the web font arrives, and labels are cut off
//   on a first visit. This waits for the font, for a short time.
// - The plugin draws again on every change to <html>, for example when a menu
//   opens. This draws again only when the theme changes.
// - A wide diagram shrank until nobody could read it. Here it stops shrinking,
//   scrolls sideways inside its frame, and opens larger on request.
// - The plugin loads all of Mermaid on every page, with or without a diagram.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useData } from 'vitepress';

const props = defineProps<{ id: string; graph: string; class?: string }>();

const FONT_WAIT_MS = 2500;
const { isDark } = useData();
const svg = ref('');
const drawnId = ref('');
/** The enlarged copy, with ids of its own. */
const svgLarge = computed(() => svg.value.replaceAll(drawnId.value, `${drawnId.value}-large`));
const width = ref(0);
const failed = ref(false);
const large = ref(false);
const dialog = ref<HTMLDialogElement | null>(null);
let draws = 0;
let gone = false;

/** The fonts Mermaid measures with, or a short wait if they never come. */
async function fontsReady(family: string): Promise<void> {
  const load = Promise.all(['400', '600'].map((weight) => document.fonts.load(`${weight} 16px ${family}`))).catch(() => {});
  await Promise.race([load, new Promise((done) => setTimeout(done, FONT_WAIT_MS))]);
}

async function draw(): Promise<void> {
  const mine = ++draws;
  // The scripts can fail to load too, for example on a page left open while the
  // site was updated. The reader then gets the diagram's source.
  try {
    const [{ default: mermaid }, { default: config }] = await Promise.all([import('mermaid'), import('virtual:mermaid-config')]);
    await fontsReady(String(config.fontFamily).split(',')[0]!);
    if (gone || mine !== draws) return;
    mermaid.initialize({ ...config, startOnLoad: false, theme: isDark.value ? 'dark' : config.theme });
    const out = await mermaid.render(`${props.id}-${mine}`, decodeURIComponent(props.graph));
    if (gone || mine !== draws) return;
    width.value = Math.ceil(Number(/viewBox="[-\d.]+ [-\d.]+ ([\d.]+)/.exec(out.svg)?.[1] ?? 0));
    svg.value = out.svg;
    drawnId.value = `${props.id}-${mine}`;
    failed.value = false;
  } catch {
    // A diagram already on the page is better than its source.
    if (!gone && mine === draws && !svg.value) failed.value = true;
  }
}

async function enlarge(): Promise<void> {
  large.value = true;
  await nextTick();
  dialog.value?.showModal();
}

onMounted(draw);
watch(isDark, draw);
onBeforeUnmount(() => {
  gone = true;
});
</script>

<template>
  <figure class="qb-diagram" :style="width ? { '--qb-natural': `${width}px` } : undefined">
    <pre v-if="failed"><code>{{ decodeURIComponent(graph) }}</code></pre>
    <template v-else>
      <div :class="props.class ?? 'mermaid'" tabindex="0" role="group" aria-label="Diagram" v-html="svg" />
      <button v-if="svg" type="button" class="qb-diagram-open" @click="enlarge">Enlarge</button>
    </template>
    <dialog v-if="large" ref="dialog" class="qb-diagram-dialog" aria-label="Diagram, enlarged" @close="large = false" @click.self="dialog?.close()">
      <button type="button" class="qb-diagram-close" @click="dialog?.close()">Close</button>
      <div :class="props.class ?? 'mermaid'" tabindex="0" role="group" aria-label="Diagram" v-html="svgLarge" />
    </dialog>
  </figure>
</template>
