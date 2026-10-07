// The timeline every clip page shares. A page describes its animation with
// data attributes, and `qbSeek(t)` draws the frame at `t` seconds. Nothing
// runs on a timer, so the recorder can step through frames one by one and get
// the same video every time; opened in a browser, the page plays itself.
//
//   data-at="1.2"         appears at 1.2s (fades and rises in)
//   data-grow             ...and grows from zero height, pushing what follows
//   data-out="4"          fades out at 4s (with data-grow, also closes up)
//   data-type="2:1.5"     its text types itself in from 2s over 1.5s
//   data-on="3:done 5:x"  gains each class at its time
//   data-on="2-4:now"     holds a class from 2s until 4s
//   data-spin             turns steadily, like a progress spinner
//
// <body data-duration="9"> sets the length. The frame fades in from the page
// background and out to it again, so the loop has no visible seam.
{
  const D = Number(document.body.dataset.duration || 8);
  const FADE_IN = 0.35;
  const FADE_OUT = 0.5;
  const ENTER = 0.42;

  const params = new URLSearchParams(location.search);
  document.documentElement.dataset.theme = params.get('theme') === 'light' ? 'light' : 'dark';

  const all = (sel) => [...document.querySelectorAll(sel)];
  const moving = all('[data-at], [data-out]');
  const typed = all('[data-type]');
  const classed = all('[data-on]');
  const spinning = all('[data-spin]');
  const scroller = document.querySelector('.scroller');
  const viewport = document.querySelector('.viewport');
  const fade = document.createElement('div');
  fade.className = 'fade';
  document.body.appendChild(fade);

  const full = new Map(typed.map((el) => [el, el.textContent]));
  // Natural heights and paddings of the growing items, measured on the first
  // frame, once the fonts have loaded and the layout is final.
  const natural = new Map();
  const measure = () => {
    for (const el of moving) {
      if (!el.hasAttribute('data-grow')) continue;
      const cs = getComputedStyle(el);
      const pt = Number.parseFloat(cs.paddingTop);
      const pb = Number.parseFloat(cs.paddingBottom);
      natural.set(el, { h: el.scrollHeight - pt - pb, pt, pb });
    }
  };

  const clamp = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  const ease = (x) => 1 - (1 - x) ** 3;

  window.qbDuration = D;
  window.qbSeek = (t) => {
    if (!natural.size) measure();
    for (const el of moving) {
      const d = el.dataset;
      const p = d.at === undefined ? 1 : ease(clamp((t - Number(d.at)) / ENTER));
      const q = d.out === undefined ? 1 : 1 - ease(clamp((t - Number(d.out)) / ENTER));
      const v = Math.min(p, q);
      el.style.opacity = String(v);
      const n = natural.get(el);
      if (n) {
        // Height and padding scale together, so a collapsed item takes no
        // room at all and a leaving one closes up behind itself.
        el.style.boxSizing = 'content-box';
        el.style.height = v >= 1 ? '' : `${n.h * v}px`;
        el.style.paddingTop = v >= 1 ? '' : `${n.pt * v}px`;
        el.style.paddingBottom = v >= 1 ? '' : `${n.pb * v}px`;
      } else {
        el.style.transform = p >= 1 ? '' : `translateY(${(1 - p) * 8}px)`;
      }
    }
    for (const el of typed) {
      const [from, length] = el.dataset.type.split(':').map(Number);
      const text = full.get(el);
      el.textContent = text.slice(0, Math.round(text.length * clamp((t - from) / length)));
    }
    for (const el of classed) {
      for (const pair of el.dataset.on.split(' ')) {
        const i = pair.indexOf(':');
        const [from, until] = pair.slice(0, i).split('-').map(Number);
        el.classList.toggle(pair.slice(i + 1), t >= from && (until === undefined || t < until));
      }
    }
    for (const el of spinning) el.style.transform = `rotate(${t * 400}deg)`;
    // Keep the newest part of the thread in view, the way GitHub scrolls to a
    // new comment. The content grows smoothly, so the scroll is smooth too.
    if (scroller && viewport) {
      const over = scroller.scrollHeight - viewport.clientHeight;
      scroller.style.transform = over > 0 ? `translateY(${-over}px)` : '';
    }
    const f = t < FADE_IN ? 1 - t / FADE_IN : t > D - FADE_OUT ? (t - (D - FADE_OUT)) / FADE_OUT : 0;
    fade.style.opacity = String(clamp(f));
  };

  // Opened directly rather than by the recorder, it plays in a loop.
  if (!params.has('record')) {
    const start = performance.now();
    const tick = (now) => {
      window.qbSeek(((now - start) / 1000) % D);
      requestAnimationFrame(tick);
    };
    document.fonts.ready.then(() => requestAnimationFrame(tick));
  }
}
