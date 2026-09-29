<script setup lang="ts">
// The home hero's picture: one issue becoming one pull request, drawn as the
// GitHub thread it really is. Static on purpose, so it reads the same in a
// screenshot, a slow connection and with reduced motion.
const plan = [
  'reproduce: two uploads with the same body create two rows',
  'change: derive a content hash and make the insert idempotent',
  'verify: add a test that uploads the same file twice',
];
</script>

<template>
  <figure class="qb-thread" aria-label="An issue becomes a pull request">
    <header class="qb-thread-head">
      <span class="qb-dot" /><span class="qb-dot" /><span class="qb-dot" />
      <span class="qb-thread-where">acme/api · issue #412</span>
      <span class="qb-pill"><i />Opened PR #1204</span>
    </header>

    <div class="qb-msg">
      <span class="qb-ava">MK</span>
      <div class="qb-body">
        <div class="qb-meta"><b>maya-k</b> opened this issue</div>
        <div class="qb-title">fix: the same upload creates duplicate rows</div>
      </div>
    </div>

    <div class="qb-msg qb-bot">
      <span class="qb-ava">
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path d="M6 32H15L22 15 30 49 36 25 40 32H46" />
          <rect x="50" y="25.5" width="7.5" height="13" rx="1.5" />
        </svg>
      </span>
      <div class="qb-body">
        <div class="qb-meta"><b>quellbot</b><span class="qb-tag">bot</span> posted a plan</div>
        <ol class="qb-plan">
          <li v-for="(step, i) in plan" :key="i">
            <span>{{ String(i + 1).padStart(2, '0') }}</span>{{ step }}
          </li>
        </ol>
      </div>
    </div>

    <div class="qb-msg qb-bot">
      <span class="qb-ava">
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <path d="M6 32H15L22 15 30 49 36 25 40 32H46" />
          <rect x="50" y="25.5" width="7.5" height="13" rx="1.5" />
        </svg>
      </span>
      <div class="qb-body">
        <div class="qb-meta"><b>quellbot</b><span class="qb-tag">bot</span> opened a pull request</div>
        <div class="qb-pr">
          <div class="qb-pr-title">fix: make the upload idempotent with a content-hash key</div>
          <div class="qb-pr-meta">
            <span><em class="qb-add">+21</em> <em class="qb-del">−3</em></span>
            <span>1 test added</span>
            <span>policy gate ✓</span>
          </div>
          <div class="qb-pr-actions">
            <span>Request changes</span><span>Approve</span><em>the merge stays yours</em>
          </div>
        </div>
      </div>
    </div>

    <footer class="qb-thread-foot">
      <span class="qb-stages"><i /><i /><i /><i /><i /></span>
      <span>Ran on your runner, with your model key</span>
    </footer>
  </figure>
</template>

<style scoped>
.qb-thread {
  position: relative;
  margin: 0;
  width: min(460px, 100%);
  border: 1px solid var(--vp-c-divider);
  border-radius: 16px;
  background: var(--vp-c-bg-elv);
  box-shadow: var(--qb-shadow-hero), 0 40px 90px -55px var(--qb-accent-glow);
  overflow: hidden;
  text-align: left;
  font-size: 13px;
  line-height: 1.5;
}
.qb-thread-head,
.qb-thread-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 11px 16px;
  font: 500 11.5px/1 var(--vp-font-family-mono);
  color: var(--vp-c-text-3);
  background: var(--vp-c-bg-alt);
}
.qb-thread-head { border-bottom: 1px solid var(--vp-c-divider); }
.qb-thread-foot { border-top: 1px solid var(--vp-c-divider); }
.qb-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vp-c-default-soft); }
.qb-thread-where { margin-left: 6px; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.qb-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 9px;
  border-radius: 999px;
  border: 1px solid var(--qb-ok-line);
  background: var(--qb-ok-soft);
  color: var(--qb-ok);
  font: 600 11px/1 var(--vp-font-family-base);
  white-space: nowrap;
}
.qb-pill i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }

.qb-msg { display: flex; gap: 11px; padding: 14px 16px 0; }
.qb-msg:last-of-type { padding-bottom: 16px; }
.qb-ava {
  flex: none;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  font: 600 10px/1 var(--vp-font-family-mono);
}
.qb-bot .qb-ava { background: var(--vp-c-brand-soft); border-color: var(--qb-accent-line); }
.qb-ava svg { width: 17px; height: 17px; }
.qb-ava path { fill: none; stroke: var(--vp-c-brand-1); stroke-width: 6; stroke-linecap: round; stroke-linejoin: round; }
.qb-ava rect { fill: var(--vp-c-brand-1); }
.qb-body { min-width: 0; flex: 1; }
.qb-meta { color: var(--vp-c-text-3); font-size: 12px; }
.qb-meta b { color: var(--vp-c-text-1); font-weight: 600; margin-right: 4px; }
.qb-tag {
  margin-right: 6px;
  padding: 1px 6px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 999px;
  font: 500 10px/1.4 var(--vp-font-family-mono);
}
.qb-title { margin-top: 2px; color: var(--vp-c-text-1); font-weight: 600; letter-spacing: -0.01em; }
.qb-plan { list-style: none; margin: 8px 0 0; padding: 10px 12px; border: 1px solid var(--vp-c-divider); border-radius: 10px; background: var(--vp-c-bg-alt); }
.qb-plan li { display: flex; gap: 10px; margin: 0; color: var(--vp-c-text-2); font-size: 12.5px; }
.qb-plan li + li { margin-top: 5px; }
.qb-plan span { color: var(--vp-c-brand-1); font: 500 11px/1.9 var(--vp-font-family-mono); }
.qb-pr { margin-top: 8px; border: 1px solid var(--qb-accent-line); border-radius: 10px; background: var(--vp-c-brand-soft); padding: 11px 12px; }
.qb-pr-title { color: var(--vp-c-text-1); font-weight: 600; font-size: 12.5px; }
.qb-pr-meta { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 6px; color: var(--vp-c-text-3); font: 500 11px/1.4 var(--vp-font-family-mono); }
.qb-pr-meta em { font-style: normal; }
.qb-add { color: var(--qb-ok); }
.qb-del { color: var(--qb-bad); }
.qb-pr-actions { display: flex; align-items: center; gap: 6px; margin-top: 10px; }
.qb-pr-actions span { padding: 4px 8px; border: 1px solid var(--vp-c-divider); border-radius: 6px; background: var(--vp-c-bg-elv); color: var(--vp-c-text-2); font-size: 11px; }
.qb-pr-actions em { margin-left: auto; color: var(--vp-c-brand-1); font: 500 10.5px/1 var(--vp-font-family-mono); font-style: normal; }

.qb-stages { display: inline-flex; gap: 3px; }
.qb-stages i { width: 14px; height: 3px; border-radius: 2px; background: var(--vp-c-brand-1); }

@media (max-width: 640px) {
  .qb-pr-actions em { display: none; }
}
</style>
