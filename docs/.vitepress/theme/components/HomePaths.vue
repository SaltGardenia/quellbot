<script setup lang="ts">
// The three ways into the docs, shown under the home hero. Each one is a real
// reading order through the sidebar, not a marketing link.
import { withBase } from 'vitepress';

const paths = [
  {
    kicker: '01 · Try it',
    title: 'Try it in 15 minutes',
    body: 'Point quellbot at a test repository and watch one issue become a reviewable pull request.',
    steps: ['Create a GitHub App', 'Connect a model', 'Open an issue'],
    meta: 'About 15 minutes',
    link: '/start/quickstart',
    cta: 'Start the quickstart',
  },
  {
    kicker: '02 · Deploy it',
    title: 'Deploy on Fly.io',
    body: 'Put it in front of your team: a small always-on server, throwaway runner machines, and a Postgres database.',
    steps: ['Launch the server', 'Point the App at it', 'Invite your team'],
    meta: 'About 30 minutes',
    link: '/deploy/fly',
    cta: 'Read the deploy guide',
  },
  {
    kicker: '03 · Build it',
    title: 'Contribute',
    body: 'Plain TypeScript on Node, two runtime dependencies, and a test suite that runs with no services at all.',
    steps: ['Set up a checkout', 'Take the code tour', 'Open a pull request'],
    meta: 'Good first issues are labelled',
    link: '/contribute/',
    cta: 'Set up for development',
  },
];
</script>

<template>
  <section class="qb-paths" aria-labelledby="qb-paths-title">
    <div class="qb-paths-in">
      <p class="qb-kicker" id="qb-paths-title">Pick a path</p>
      <div class="qb-paths-grid">
        <a v-for="p in paths" :key="p.link" class="qb-path" :href="withBase(p.link)">
          <span class="qb-path-kicker">{{ p.kicker }}</span>
          <span class="qb-path-title">{{ p.title }}</span>
          <span class="qb-path-body">{{ p.body }}</span>
          <ol class="qb-path-steps">
            <li v-for="s in p.steps" :key="s">{{ s }}</li>
          </ol>
          <span class="qb-path-foot">
            <span class="qb-path-meta">{{ p.meta }}</span>
            <span class="qb-path-cta">{{ p.cta }} <span aria-hidden="true">→</span></span>
          </span>
        </a>
      </div>
    </div>
  </section>
</template>

<style scoped>
.qb-paths { padding: 8px 24px 56px; }
.qb-paths-in { margin: 0 auto; max-width: 1152px; }
.qb-kicker {
  margin: 0 0 16px;
  font: 600 11px/1 var(--vp-font-family-mono);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--vp-c-text-3);
}
.qb-paths-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.qb-path {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 22px 22px 18px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 16px;
  background: var(--vp-c-bg-elv);
  box-shadow: var(--qb-shadow);
  color: inherit;
  text-decoration: none;
  transition: transform 180ms var(--qb-ease), border-color 160ms var(--qb-ease), box-shadow 180ms var(--qb-ease);
}
.qb-path:first-child {
  border-color: var(--qb-accent-line);
  background:
    radial-gradient(420px 180px at 0% 0%, var(--vp-c-brand-soft), transparent 70%),
    var(--vp-c-bg-elv);
}
.qb-path:hover { transform: translateY(-2px); border-color: var(--qb-accent-line); box-shadow: var(--qb-shadow-lift); }
.qb-path-kicker { font: 600 11px/1 var(--vp-font-family-mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--vp-c-brand-1); }
.qb-path-title { font-size: 21px; font-weight: 700; letter-spacing: -0.03em; line-height: 1.25; color: var(--vp-c-text-1); }
.qb-path-body { font-size: 14px; line-height: 1.6; color: var(--vp-c-text-2); }
.qb-path-steps { list-style: none; counter-reset: step; margin: 4px 0 0; padding: 0; }
.qb-path-steps li {
  counter-increment: step;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 0;
  border-top: 1px dashed var(--vp-c-divider);
  font-size: 13.5px;
  color: var(--vp-c-text-1);
}
.qb-path-steps li::before {
  content: counter(step);
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 1px solid var(--vp-c-divider);
  font: 500 10.5px/1 var(--vp-font-family-mono);
  color: var(--vp-c-text-2);
}
.qb-path-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: auto; padding-top: 12px; }
.qb-path-meta { font: 500 11.5px/1.3 var(--vp-font-family-mono); color: var(--vp-c-text-3); }
.qb-path-cta { font-size: 13.5px; font-weight: 600; color: var(--vp-c-brand-1); white-space: nowrap; }

@media (max-width: 960px) {
  .qb-paths-grid { grid-template-columns: 1fr; }
}
@media (min-width: 640px) {
  .qb-paths { padding: 8px 48px 64px; }
}
@media (min-width: 960px) {
  .qb-paths { padding: 8px 64px 72px; }
}
</style>
