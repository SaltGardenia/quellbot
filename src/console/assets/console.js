/*
 * The console's script, one file for every page. Each block below looks for
 * its own elements and does nothing on a page without them. Loaded with
 * defer, so it runs once the document is parsed.
 */

/* Theme toggle: flips the page at once and remembers the choice in the cookie
   the server reads, so the next page renders in it. */
function qbTheme() {
  var e = document.documentElement,
    n = e.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
  e.setAttribute('data-theme', n);
  try {
    localStorage.setItem('qb_theme', n);
  } catch (x) {}
  document.cookie = 'qb_theme=' + n + '; Path=/; Max-Age=31536000; SameSite=Lax';
}

/* The alerts popover, copy buttons and the live connection tests. */
function qbBell() {
  var p = document.getElementById('notifpop'),
    b = document.getElementById('bell');
  if (!p) return;
  p.hidden = !p.hidden;
  if (b) b.classList.toggle('on', !p.hidden);
}
document.addEventListener('click', function (e) {
  var p = document.getElementById('notifpop'),
    b = document.getElementById('bell');
  if (p && !p.hidden && !p.contains(e.target) && b && !b.contains(e.target)) {
    p.hidden = true;
    b.classList.remove('on');
  }
});
function qbCopy(id, btn) {
  var el = document.getElementById(id);
  if (!el) return;
  var t = el.textContent || '';
  // innerHTML, not textContent: the button carries a leading icon that a text
  // swap would eat and never put back.
  var done = function () {
    var o = btn.innerHTML;
    btn.innerHTML =
      '<svg data-icon="check" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M20 6 9 17l-5-5"/></svg>Copied';
    setTimeout(function () {
      btn.innerHTML = o;
    }, 1600);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(t).then(done, function () {});
    return;
  }
  // Fallback for non-secure contexts, where the async clipboard API is absent.
  var ta = document.createElement('textarea');
  ta.value = t;
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    done();
  } catch (e) {}
  document.body.removeChild(ta);
}
async function qbTest(kind) {
  var pill = document.getElementById(kind + '-pill'),
    line = document.getElementById(kind + '-line'),
    prev = pill ? pill.className : '',
    before = pill ? pill.innerHTML : '';
  if (pill) {
    pill.className = 'pill testing';
    pill.innerHTML = '<span class="dot"></span>Testing…';
  }
  try {
    var opts = {};
    if (kind === 'claude') {
      var s = document.getElementById('claude-secret'),
        k = document.getElementById('claude-kind');
      if (s) {
        var b = new URLSearchParams();
        b.set('secret', (s.value || '').trim());
        b.set('kind', k ? k.value : 'claude_oauth_token');
        opts = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: b.toString() };
      }
    } else if (kind === 'fly') {
      var t = document.getElementById('fly-token'),
        a = document.getElementById('fly-app');
      if (t) {
        var b2 = new URLSearchParams();
        b2.set('apiToken', (t.value || '').trim());
        b2.set('app', a ? (a.value || '').trim() : '');
        opts = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: b2.toString() };
      }
    } else if (kind === 'codex') {
      var cs = document.getElementById('codex-secret'),
        ck = document.getElementById('codex-kind');
      if (cs) {
        var b3 = new URLSearchParams();
        b3.set('secret', (cs.value || '').trim());
        b3.set('kind', ck ? ck.value : 'openai_api_key');
        opts = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: b3.toString() };
      }
    }
    var r = await fetch('/app/api/test/' + kind, opts),
      d = await r.json();
    var unk = !d.ok && /^Could not (reach|check)/.test(d.detail || '');
    if (pill) {
      if (d.ok) {
        pill.className = 'pill ok';
        pill.innerHTML =
          '<span class="dot"></span>' +
          (kind === 'github' ? 'Installed' + (d.repoCount ? ' · ' + d.repoCount + ' repos' : '') : 'Connected');
      } else if (unk) {
        pill.className = prev;
        pill.innerHTML = before;
      } else {
        pill.className = 'pill ' + (kind === 'fly' ? 'warn' : 'bad');
        pill.innerHTML =
          '<span class="dot"></span>' + (kind === 'github' ? 'Not installed' : kind === 'fly' ? 'Required' : 'Not connected');
      }
    }
    if (line) {
      line.className = 'testline ' + (d.ok ? 'ok' : unk || kind === 'fly' ? '' : 'bad');
      line.textContent = unk
        ? 'Could not reach the provider to test right now. Your saved credential is unchanged; try again in a moment.'
        : d.detail || '';
    }
  } catch (e) {
    if (pill) pill.className = prev;
    if (line) line.textContent = 'Test failed: ' + e.message;
  }
}
window.addEventListener('DOMContentLoaded', function () {
  if (document.getElementById('github-pill')) qbTest('github');
});

/*
 * The account's model defaults form (Repositories and Connections). Only the
 * chosen lane's catalog is on screen, so the picker can never offer a model
 * that lane would not run. The styled select fires change on the real one, so
 * this needs no knowledge of it.
 */
['acct', 'lane'].forEach(function (p) {
  var f = document.getElementById(p + '-form');
  if (!f) return;
  var l = f.querySelector('[name=defaultLane]');
  if (!l) return;
  function show(id, on) {
    var el = document.getElementById(p + '-' + id + 'w');
    if (el) el.hidden = !on;
  }
  function sync() {
    var codex = l.value === 'codex';
    show('model', !codex);
    show('codexmodel', codex);
    show('effort', codex);
  }
  l.addEventListener('change', sync);
  sync();
});

/* Repositories: filter, paging, bulk enable and the configure modal. The
   rows' saved settings arrive in the page as a JSON block. */
(function () {
  var data = document.getElementById('qb-repos');
  if (!data) return;
  var boot = JSON.parse(data.textContent || '{}'),
    accountLane = boot.accountLane || 'claude';
  var S = boot.settings || {},
    listEl = document.getElementById('repolist');
  document.addEventListener('change', function (e) {
    if (e.target && e.target.id === 'f_lane') laneFields();
  });
  var search = document.getElementById('reposearch'),
    empty = document.getElementById('repoempty');
  var modal = document.getElementById('repomodal'),
    bulkbar = document.getElementById('bulkbar'),
    bulkcount = document.getElementById('bulkcount');
  var rows = listEl ? [].slice.call(listEl.querySelectorAll('.repolistrow')) : [];
  var pager = document.getElementById('repopager'),
    pgprev = document.getElementById('pgprev'),
    pgnext = document.getElementById('pgnext'),
    pgrange = document.getElementById('pgrange');
  var PS = 25,
    page = 0,
    cat = 'all',
    filtered = rows.slice();
  function post(u, d) {
    var b = Object.keys(d)
      .map(function (k) {
        return encodeURIComponent(k) + '=' + encodeURIComponent(d[k]);
      })
      .join('&');
    return fetch(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'fetch' },
      body: b,
    });
  }
  function visible() {
    return rows.filter(function (r) {
      return r.style.display !== 'none';
    });
  }
  function render() {
    var pages = Math.max(1, Math.ceil(filtered.length / PS));
    if (page >= pages) page = pages - 1;
    if (page < 0) page = 0;
    var start = page * PS,
      end = Math.min(start + PS, filtered.length),
      set = {};
    filtered.slice(start, end).forEach(function (r) {
      set[r.getAttribute('data-repo')] = 1;
    });
    rows.forEach(function (r) {
      r.style.display = set[r.getAttribute('data-repo')] ? '' : 'none';
    });
    if (empty) empty.hidden = filtered.length > 0;
    if (pager) {
      pgrange.textContent = (filtered.length ? start + 1 : 0) + '\u2013' + end + ' of ' + filtered.length;
      pgprev.disabled = page <= 0;
      pgnext.disabled = page >= pages - 1;
    }
  }
  function applyFilter() {
    var q = ((search && search.value) || '').toLowerCase().trim();
    filtered = rows.filter(function (r) {
      if (cat !== 'all' && r.getAttribute('data-cat') !== cat) return false;
      return !q || (r.getAttribute('data-name') || '').indexOf(q) >= 0;
    });
    page = 0;
    render();
  }
  if (pgprev)
    pgprev.addEventListener('click', function () {
      page--;
      render();
    });
  if (pgnext)
    pgnext.addEventListener('click', function () {
      page++;
      render();
    });
  [].slice.call(document.querySelectorAll('.repocat')).forEach(function (c) {
    c.addEventListener('click', function () {
      cat = c.getAttribute('data-cat');
      [].slice.call(document.querySelectorAll('.repocat')).forEach(function (o) {
        o.classList.toggle('on', o === c);
      });
      applyFilter();
    });
  });
  [].slice.call(document.querySelectorAll('input[name=perpage]')).forEach(function (r) {
    r.addEventListener('change', function () {
      PS = parseInt(r.value, 10) || 25;
      page = 0;
      render();
    });
  });
  function selected() {
    return rows.filter(function (r) {
      var c = r.querySelector('.repocheck');
      return c && c.checked;
    });
  }
  function updateBulk() {
    if (!bulkbar) return;
    var s = selected();
    if (s.length) {
      bulkbar.hidden = false;
      bulkcount.textContent = s.length + ' selected';
    } else bulkbar.hidden = true;
  }
  function setRowEnabled(row, en) {
    row.classList.toggle('off', !en);
    var b = row.querySelector('.rtoggle');
    b.textContent = en ? 'Disable' : 'Enable';
    b.setAttribute('data-enabled', en ? 'true' : 'false');
    var p = row.querySelector('.rlpill');
    if (p) {
      var c = row.getAttribute('data-custom') === '1';
      p.className = 'pill rlpill ' + (en ? (c ? 'ok' : 'dim') : 'bad');
      p.innerHTML = '<span class="dot"></span>' + (en ? (c ? 'Custom' : 'Default') : 'Off');
    }
    row.setAttribute('data-cat', en ? (row.getAttribute('data-custom') === '1' ? 'custom' : 'default') : 'off');
  }
  if (search) search.addEventListener('input', applyFilter);
  if (listEl) {
    listEl.addEventListener('change', function (e) {
      if (e.target.classList.contains('repocheck')) updateBulk();
    });
    listEl.addEventListener('click', function (e) {
      var t = e.target,
        row = t.closest && t.closest('.repolistrow');
      if (!row) return;
      if (t.classList.contains('rtoggle')) {
        var cur = t.getAttribute('data-enabled') === 'true',
          nx = !cur;
        setRowEnabled(row, nx);
        post('/app/api/repo/enabled', { repo: row.getAttribute('data-repo'), enabled: nx ? 'true' : 'false' }).catch(function () {
          setRowEnabled(row, cur);
        });
      } else if (t.classList.contains('rconfigure')) {
        openModal(row.getAttribute('data-repo'));
      }
    });
  }
  var selectall = document.getElementById('selectall');
  if (selectall)
    selectall.addEventListener('click', function () {
      var v = visible(),
        all =
          v.length &&
          v.every(function (r) {
            var c = r.querySelector('.repocheck');
            return c && c.checked;
          });
      v.forEach(function (r) {
        var c = r.querySelector('.repocheck');
        if (c) c.checked = !all;
      });
      updateBulk();
    });
  function bulkSet(en) {
    var s = selected();
    if (!s.length) return;
    var repos = s.map(function (r) {
      return r.getAttribute('data-repo');
    });
    s.forEach(function (r) {
      setRowEnabled(r, en);
      var c = r.querySelector('.repocheck');
      if (c) c.checked = false;
    });
    updateBulk();
    post('/app/api/repo/bulk-enabled', { repos: repos.join(','), enabled: en ? 'true' : 'false' });
  }
  var be = document.getElementById('bulkenable'),
    bd = document.getElementById('bulkdisable'),
    bcl = document.getElementById('bulkclear');
  if (be)
    be.addEventListener('click', function () {
      bulkSet(true);
    });
  if (bd)
    bd.addEventListener('click', function () {
      bulkSet(false);
    });
  if (bcl)
    bcl.addEventListener('click', function () {
      rows.forEach(function (r) {
        var c = r.querySelector('.repocheck');
        if (c) c.checked = false;
      });
      updateBulk();
    });
  // A select announces the write so the styled listbox beside it re-reads the
  // value; the lane field's own change handler is idempotent.
  function setv(id, v) {
    var el = document.getElementById(id);
    if (!el) return;
    el.value = v || '';
    if (el.tagName === 'SELECT') el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function laneFields() {
    var lane = (document.getElementById('f_lane') || {}).value || accountLane;
    var codex = lane === 'codex';
    var show = function (id, on) {
      var el = document.getElementById(id);
      if (el) el.hidden = !on;
    };
    // Only the active lane's model is shown, so a Claude id can never be saved
    // against a codex repo (or the reverse).
    show('fw_model', !codex);
    show('fw_codexmodel', codex);
    show('fw_effort', codex);
  }
  function openModal(repo) {
    var s = S[repo] || {};
    setv('f_repo', repo);
    var fr = document.getElementById('f_repo');
    fr.readOnly = !!repo;
    setv('f_model', s.model);
    setv('f_codexmodel', s.codexModel);
    setv('f_env', s.env);
    setv('f_slugs', s.slugs);
    setv('f_autobuild', s.autoBuild);
    setv('f_lane', s.lane);
    setv('f_effort', s.effort);
    laneFields();
    var er = document.getElementById('modalerr');
    if (er) er.hidden = true;
    document.getElementById('modaltitle').textContent = repo ? 'Configure ' + repo : 'Add a repository';
    modal.hidden = false;
  }
  function closeModal() {
    modal.hidden = true;
  }
  var mc = document.getElementById('modalclose'),
    mx = document.getElementById('modalcancel'),
    ar = document.getElementById('addrepo');
  if (mc) mc.addEventListener('click', closeModal);
  if (mx) mx.addEventListener('click', closeModal);
  if (modal)
    modal.addEventListener('click', function (e) {
      if (e.target === modal) closeModal();
    });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && modal && !modal.hidden) closeModal();
  });
  if (ar)
    ar.addEventListener('click', function () {
      openModal('');
    });
  var form = document.getElementById('repoform');
  if (form)
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var d = {};
      ['repo', 'model', 'codexModel', 'lane', 'effort', 'env', 'triggerSlugs', 'autoBuild'].forEach(function (k) {
        var el = form.querySelector('[name=' + k + ']');
        if (el) d[k] = el.value;
      });
      if ((d.repo || '').indexOf('/') < 0) {
        document.getElementById('f_repo').focus();
        return;
      }
      var sv = document.getElementById('modalsave');
      var er = document.getElementById('modalerr');
      // A refused save says why, as text: the server's message is never markup.
      function fail(msg) {
        sv.disabled = false;
        sv.textContent = 'Save';
        if (er) {
          er.textContent = msg || 'Not saved. Check the fields and try again.';
          er.hidden = false;
        }
      }
      if (er) er.hidden = true;
      sv.disabled = true;
      sv.textContent = 'Saving\u2026';
      post('/app/api/repo', d)
        .then(function (r) {
          if (r.ok) location.reload();
          else
            r.text().then(fail, function () {
              fail('');
            });
        })
        .catch(function () {
          fail('Not saved: the server could not be reached.');
        });
    });
  applyFilter();
})();

/*
 * Every dropdown in the console, upgraded once.
 *
 * Progressive enhancement, deliberately: the server always renders a real
 * `<select name= id=>`, so each form posts the same fields and still works with
 * JavaScript off. This script wraps that select in a button and a listbox we
 * can paint with our own tokens, because a native popup is drawn by the OS and
 * ignores the palette entirely. The select stays in the DOM and stays the
 * source of truth, so picking an option writes `.value` and fires `change`,
 * and every existing handler (an inline `onchange` submit, the repo modal
 * reading `[name=lane].value`) keeps working untouched.
 */
(function () {
  var CAP = 322,
    seq = 0,
    live = null;
  var ARROW =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
  function enhance(sel) {
    if (sel.multiple || sel.size > 1 || sel.getAttribute('data-qbsel')) return;
    sel.setAttribute('data-qbsel', '1');
    var cls = sel.className,
      uid = 'qbsel' + ++seq,
      i;
    var wrap = document.createElement('div');
    wrap.className = 'qbsel';
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    sel.classList.add('qbsel-native');
    sel.setAttribute('tabindex', '-1');
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = uid + 'b';
    btn.className = 'qbsel-btn' + (cls ? ' ' + cls : '');
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', uid + 'p');
    if (sel.disabled) btn.disabled = true;
    var val = document.createElement('span');
    val.className = 'qbsel-val';
    btn.appendChild(val);
    var arr = document.createElement('span');
    arr.className = 'qbsel-arr';
    arr.innerHTML = ARROW;
    btn.appendChild(arr);
    var lab = (sel.labels && sel.labels[0]) || null;
    if (lab) {
      if (!lab.id) lab.id = uid + 'l';
      btn.setAttribute('aria-labelledby', lab.id + ' ' + btn.id);
    }
    var pop = document.createElement('ul');
    pop.className = 'qbsel-pop' + ((' ' + cls + ' ').indexOf(' mono ') >= 0 ? ' mono' : '');
    pop.id = uid + 'p';
    pop.setAttribute('role', 'listbox');
    pop.hidden = true;
    if (lab) pop.setAttribute('aria-labelledby', lab.id);
    var items = [];
    for (i = 0; i < sel.options.length; i++) {
      var li = document.createElement('li'),
        tx = document.createElement('span');
      li.className = 'qbsel-opt';
      li.id = uid + 'o' + i;
      li.setAttribute('role', 'option');
      li.setAttribute('data-i', String(i));
      tx.className = 'qbsel-otext';
      tx.textContent = sel.options[i].textContent || sel.options[i].value;
      li.appendChild(tx);
      if (sel.options[i].disabled) li.setAttribute('aria-disabled', 'true');
      pop.appendChild(li);
      items.push(li);
    }
    wrap.appendChild(btn);
    wrap.appendChild(pop);
    var at = -1,
      buf = '',
      bufAt = 0;
    function sync() {
      var k = sel.selectedIndex;
      val.textContent = k >= 0 ? sel.options[k].textContent || '' : '';
      for (var j = 0; j < items.length; j++) items[j].setAttribute('aria-selected', j === k ? 'true' : 'false');
    }
    function mark(k) {
      if (at >= 0 && items[at]) items[at].classList.remove('at');
      at = k;
      if (k < 0 || !items[k]) {
        btn.removeAttribute('aria-activedescendant');
        return;
      }
      items[k].classList.add('at');
      btn.setAttribute('aria-activedescendant', items[k].id);
      var r = items[k].getBoundingClientRect(),
        p = pop.getBoundingClientRect();
      if (r.top < p.top) pop.scrollTop -= p.top - r.top;
      else if (r.bottom > p.bottom) pop.scrollTop += r.bottom - p.bottom;
    }
    /* Fixed and measured on open: a card with overflow:hidden would clip an
       absolutely positioned popup, and a list with no room under the button
       has to flip above it. A transformed ancestor (the page-rise animation
       leaves an identity matrix on <main>) makes "fixed" resolve against that
       ancestor rather than the viewport, so the origin is measured from a
       parked 0,0 rather than assumed to be the viewport corner. */
    function place() {
      var vh = window.innerHeight,
        vw = window.innerWidth,
        phone = vw <= 560,
        r = btn.getBoundingClientRect();
      pop.style.maxHeight = '';
      pop.style.left = '0px';
      pop.style.top = '0px';
      if (phone) {
        pop.style.width = vw - 24 + 'px';
        pop.style.minWidth = '';
        pop.style.maxWidth = '';
      }
      // At least as wide as the trigger, wider if the labels need it (the
      // repository picker is a narrow pill over long "owner/repo" names).
      else {
        pop.style.width = 'auto';
        pop.style.minWidth = r.width + 'px';
        pop.style.maxWidth = Math.max(r.width, Math.min(460, vw - 24)) + 'px';
      }
      var o = pop.getBoundingClientRect(),
        full = pop.scrollHeight + 2;
      var below = vh - r.bottom - 12,
        above = r.top - 12;
      var down = below >= Math.min(CAP, full) || below >= above;
      var mh = Math.max(120, Math.min(CAP, down ? below : above));
      pop.style.maxHeight = mh + 'px';
      var h = Math.min(full, mh);
      pop.style.left = (phone ? 12 : Math.max(12, Math.min(r.left, vw - o.width - 12))) - o.left + 'px';
      pop.style.top = (down ? r.bottom + 6 : r.top - 6 - h) - o.top + 'px';
    }
    function show() {
      if (live && live.close !== close) live.close(false);
      pop.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      place();
      mark(sel.selectedIndex);
      live = { close: close, wrap: wrap };
      window.addEventListener('scroll', place, true);
      window.addEventListener('resize', place);
    }
    function close(back) {
      if (pop.hidden) return;
      pop.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      mark(-1);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      if (live && live.close === close) live = null;
      if (back) btn.focus();
    }
    function step(from, d) {
      for (var k = from + d; k >= 0 && k < items.length; k += d) if (!sel.options[k].disabled) return k;
      return at;
    }
    function edge(d) {
      for (var k = d > 0 ? 0 : items.length - 1; k >= 0 && k < items.length; k += d) if (!sel.options[k].disabled) return k;
      return at;
    }
    function pick(k) {
      if (k < 0 || !sel.options[k] || sel.options[k].disabled) return;
      if (sel.selectedIndex !== k) {
        sel.selectedIndex = k;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      sync();
      close(true);
    }
    function type(ch) {
      var now = Date.now();
      if (now - bufAt > 800) buf = '';
      bufAt = now;
      buf += ch.toLowerCase();
      var from = (at < 0 ? 0 : at) + (buf.length > 1 ? 0 : 1);
      for (var n = 0; n < items.length; n++) {
        var k = (from + n) % items.length;
        if (sel.options[k].disabled) continue;
        if ((sel.options[k].textContent || '').trim().toLowerCase().indexOf(buf) === 0) {
          mark(k);
          return;
        }
      }
    }
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      if (pop.hidden) show();
      else close(true);
    });
    btn.addEventListener('keydown', function (e) {
      var k = e.key,
        printable = k && k.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey;
      if (pop.hidden) {
        if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Enter' || k === ' ' || k === 'Spacebar') {
          e.preventDefault();
          show();
        } else if (printable) {
          e.preventDefault();
          show();
          type(k);
        }
        return;
      }
      if (k === 'ArrowDown') {
        e.preventDefault();
        mark(step(at < 0 ? -1 : at, 1));
      } else if (k === 'ArrowUp') {
        e.preventDefault();
        mark(step(at < 0 ? items.length : at, -1));
      } else if (k === 'Home') {
        e.preventDefault();
        mark(edge(1));
      } else if (k === 'End') {
        e.preventDefault();
        mark(edge(-1));
      } else if (k === 'Enter' || k === ' ' || k === 'Spacebar') {
        e.preventDefault();
        pick(at);
      } else if (k === 'Escape') {
        e.preventDefault();
        close(true);
      } else if (k === 'Tab') {
        close(false);
      } else if (printable) {
        e.preventDefault();
        type(k);
      }
    });
    /* mousedown is swallowed so the button keeps focus and the outside-click
       handler never sees a click on our own list. */
    pop.addEventListener('mousedown', function (e) {
      e.preventDefault();
    });
    pop.addEventListener('click', function (e) {
      var li = e.target.closest ? e.target.closest('.qbsel-opt') : null;
      if (li && li.getAttribute('aria-disabled') !== 'true') pick(parseInt(li.getAttribute('data-i'), 10));
    });
    pop.addEventListener('mousemove', function (e) {
      var li = e.target.closest ? e.target.closest('.qbsel-opt') : null;
      if (li && li.getAttribute('aria-disabled') !== 'true') mark(parseInt(li.getAttribute('data-i'), 10));
    });
    /* Anything that writes select.value and says so keeps the button honest. */
    sel.addEventListener('change', sync);
    /* A <label for> click lands on the hidden select; hand it to the button. */
    sel.addEventListener('focus', function () {
      btn.focus();
    });
    sync();
  }
  document.addEventListener('mousedown', function (e) {
    if (live && !live.wrap.contains(e.target)) live.close(false);
  });
  function all() {
    var s = document.querySelectorAll('select');
    for (var i = 0; i < s.length; i++) enhance(s[i]);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', all);
  else all();
})();
