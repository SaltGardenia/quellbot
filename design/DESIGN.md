# quellbot design system

This is the **source of truth for every frontend in this repo** (dashboard,
sign-in, ops, docs, emails). It was authored in Claude Design and imported here.
When building or changing any UI, match this system exactly.

- **Claude Design project:** https://claude.ai/design/p/c1c50e3f-24b5-4d55-90ed-40caf2809e0b
- **Reference render:** `design/console.reference.html` (the full console, all views)

## Typeface

- **Geist** (300–800) for UI/body; **Geist Mono** (400/500/600) for numbers, code,
  IDs, tokens, and labels. Load via Google Fonts:
  `https://fonts.googleapis.com/css2?family=Geist:wght@300..800&family=Geist+Mono:wght@400;500;600&display=swap`
- Body: `400 15px/1.6 Geist`, `letter-spacing:-.006em`, `-webkit-font-smoothing:antialiased`.
- Headings tighten tracking: h1 `-.035em`, section titles `-.02em`.

## Color tokens

Theme via `data-theme="dark|light"` on the root. Dark is default.

**Dark**
```
--bg:#0a0a0b --bg2:#0e0e10 --panel:#141416 --panel2:#1a1b1e --panel3:#212227
--line:#252529 --line2:#33333a --ink:#f5f4f2 --dim:#a2a19b --faint:#6d6c67
--accent:#e0531f --accent-ink:#ff7a4d --accent-soft:rgba(224,83,31,.14) --accent-line:rgba(224,83,31,.42)
--ok:#4bb36b --ok-soft:rgba(75,179,107,.13) --ok-line:rgba(75,179,107,.35)
--warn:#e0a94b --warn-soft:rgba(224,169,75,.13) --warn-line:rgba(224,169,75,.35)
--bad:#ef5b46 --bad-soft:rgba(239,91,70,.13) --bad-line:rgba(239,91,70,.35)
--shadow:0 1px 0 rgba(255,255,255,.02) inset, 0 18px 40px -28px rgba(0,0,0,.9)
```

**Light**
```
--bg:#f7f6f3 --bg2:#fbfaf8 --panel:#ffffff --panel2:#f4f2ee --panel3:#ebe8e2
--line:#e5e1d9 --line2:#d6d1c7 --ink:#171614 --dim:#6b6862 --faint:#96928a
--accent:#c9451a --accent-ink:#b83e15 --accent-soft:rgba(201,69,26,.10) --accent-line:rgba(201,69,26,.30)
--ok:#2f8f52 ... --warn:#a3760f ... --bad:#c9392a ...
--shadow:0 1px 2px rgba(23,22,20,.04), 0 14px 32px -26px rgba(23,22,20,.5)
```

## Layout & components

- **App shell:** 262px sticky sidebar (logo + version chip, nav, "this month"
  spend widget, account chip) + sticky blurred header (page title + sub, search
  box with ⌘K, theme toggle, notifications bell, Docs link) + `max-width:1180px` main.
- **Sidebar nav:** active item = `accent-soft` bg + `accent-line` border + `ink` text;
  idle = transparent + `dim`. A "Settings" mono uppercase divider splits primary
  nav from Connections/Alerts/Team.
- **Cards:** `1px var(--line)` border, `var(--panel)` bg, radius **16px**, `var(--shadow)`.
- **Pills / status chips:** `600 11.5px Geist`, radius 999px, tone = `{fg,bg,line}`
  from the `ok|warn|bad|dim` families, with a 6px status dot (pulsing on active runs
  via `@keyframes qbpulse`).
- **Buttons:** primary = solid `--accent` white text radius 10px; secondary =
  `--panel2`/`--line2`; danger = transparent + `--bad-line`. Inputs: `--bg2` fill,
  `--line2` border, radius 10px, mono font for tokens/numbers.
- **Stat cards:** mono uppercase kicker, 28px bold number, sparkline/progress bar.
- **Views:** Overview (stats + live activity + system status + how-a-fix-happens),
  Runs (filter chips + table), Run detail (pipeline timeline + agent log + cost +
  policy gate + diff), Repositories (cards + override form + triggers), Connections
  (GitHub / Claude / Fly cards, verify-before-store + test), Usage & budget, Alerts,
  Team & invites. Plus a 3-step setup wizard modal.
- **Sign-in:** split screen — left is GitHub sign-in + "what happens next" (states:
  signin / invite / denied); right is a product showcase card (issue → PR pipeline)
  over an accent radial glow.

## Motion

`@keyframes qbpulse` (active status dots), `qbrise` (dropdown/modal entrance),
`qbdraw` (logo stroke). Keep motion subtle; respect `prefers-reduced-motion`.

## Rules

1. Never introduce a color outside the token set; never hardcode a hex in markup
   except the brand mark stroke `#E0531F`.
2. Every surface reads from tokens so both themes work; test light + dark.
3. Mono font for anything numeric or identifier-like; Geist for prose.
4. Match this system before inventing anything new.
