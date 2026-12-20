import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml } from '../src/console/format.ts';

test('escapeHtml: safe between tags and inside a quoted attribute alike', () => {
  const evil = `"><img src=x onerror='alert(1)'>&`;
  const out = escapeHtml(evil);
  assert.equal(out, '&quot;&gt;&lt;img src=x onerror=&#39;alert(1)&#39;&gt;&amp;');
  // Dropped into either kind of attribute, it cannot end the value early.
  assert.ok(!out.includes('"') && !out.includes("'"));
});
