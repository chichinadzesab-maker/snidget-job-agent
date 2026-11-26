# Snidget design direction

**Idea:** Snidget is a little scout that flies across the job internet every day.

The interface is a quiet instrument panel, made of neutral ink, hairlines and mono data. Exactly one thing moves and glows: **the scout**. Everything else stays calm, so the flight means something.

Research behind these choices: [RESEARCH.md](RESEARCH.md).

## What we remove, and why

- **Glows on everything** (buttons, logo, cards, progress bars). Glow is now reserved for the scout and the live dot. Surfaces get hairline borders and a 1px inner top highlight.
- **Gradient text in headings** and gradient buttons. That is the AI-template look. The violet→cyan gradient now appears only on the scout's mark and its trail.
- **Stock photos** (the laptop, desk and neon images). They feel generic and slow down phones. They are replaced by the flight map, crafted HTML mockups of real UI, and a small SVG "constellation".
- **Loud uppercase eyebrows in cyan.** These become small mono labels in muted ink.
- **A 5-equal-card stats grid.** It is now one hero metric plus a quiet row.
- **Heavy 800-weight headings.** Headings use weight 650–700 with tight tracking.

## Tokens

All tokens live in `src/ui/tokens.css`, which the app, the login page and every site page load. Change a value there and it changes everywhere.

| | Values |
|---|---|
| **Type** | System stack: SF Pro, Segoe UI Variable, Roboto. Mono: `ui-monospace`, Cascadia, SF Mono. No webfont: system fonts have zero network cost and no layout shift, and they render natively on each OS. |
| **Type scale** | 12 · 13 · 14 · 15 (app body) · 16 (site body) · 18 · 22 · 28 · 36 · 48 · 64. Line height 1.5 for body, 1.1 for display. Display tracking −0.035em, h2 −0.02em. `font-variant-numeric: tabular-nums` on all data. |
| **Spacing** | 4px base: 4 · 8 · 12 · 16 · 20 · 24 · 32 · 48 · 64 · 96. Sections on the site are 96 apart (64 on phones). |
| **Radii** | 6 (tags, kbd) · 10 (buttons, inputs) · 14 (cards) · 20 (dialogs, hero panels) · 999 (status pills and avatars only). |
| **Elevation** | e0: flat with a hairline. e1 (cards): hairline plus `inset 0 1px 0` highlight. e2 (floating: dialog, toast, phone bar): soft dark shadow plus blur. No coloured shadows. |
| **Colour, dark** | Ink 0–3 for surfaces (#08090e → #1a1d2a). Text #ECEEF8. Muted #9AA0BD (7:1). Faint #7D82A3 (≥4.5:1). Violet #7C5CFF (brand, primary button #6847F5, 5.5:1 with white). Cyan #22D3EE (live / data / focus). Green #34D399 (good fit). Amber #FBBF24 (maybe). Rose #FB7185 (error). |
| **Colour, light** | Paper #F7F7FA, white surfaces. Text #0F1222. Muted #555B78 (6.7:1). Violet #5B3FE0. Cyan #0E7490. Green #047857. Amber #A14A07. |

## Motion

- **Durations:** 120ms for hover/press, 200ms for UI state changes, 320ms for things entering. Easing is `cubic-bezier(.2,.8,.2,1)` (out-expo-ish). Nothing bounces.
- **Things only move when something happens.** The exception is the scout's flight: on the landing hero it loops slowly, and in the app it plays only while a real run is active.
- **Idle scout:** it rests at its perch, completely still, with only a soft "breathing" ring every 4s.
- **`prefers-reduced-motion`:** there is no flight. The map shows its finished state as a still image (checked dots lit in proportion to real progress). Progress numbers still update.

## The scout (the mark and its flight)

- The mark is ONE inline SVG `<symbol id="snidget-mark" viewBox="0 0 32 32">`, defined once per page and referenced with `<use href="#snidget-mark">`.
  - **To use the real logo:** replace the symbol's contents (keep the id and the 32×32 viewBox).
  - The flight code never draws the mark itself.
- **Flight map:**
  - About 46 site dots on a soft grid, joined by faint hairlines (the "web").
  - The scout follows a smooth path from its perch through the dots. Each dot it passes lights up cyan, and a few become green "catches".
  - A gradient trail fades behind it. At the end it flies home and a "catch" counter ticks up.
  - Code: `src/ui/scout.js`, about 12 KB (4.5 KB gzipped), dependency-free SVG plus `requestAnimationFrame`. It pauses when the tab is hidden or the map is off-screen.
- In the app, the flight reads only the existing DOM (`#run-card.on`, `#run-prog` width, `#run-radar.idle`), so `app.js` stays unchanged.

## Iconography

- Icons use 24px line art: stroke 1.6, round caps and joins, `currentColor`. They are never filled or put in coloured tiles, except the scout.
- The only status colours are green, amber and rose, and status is always paired with a word.

## Imagery rules

- **Allowed:**
  - Real UI (HTML mockups with clearly made-up sample data, labelled "example").
  - The flight map and constellation SVGs.
- **Not allowed:**
  - Stock people.
  - Fake reviews or avatars.
  - Fake logos of customers.
  - 3D blobs.
- Any future image must be no more than 60 KB, have a `width` and `height` set (no layout shift), and be lazy-loaded below the fold.

## Accessibility

- Text contrast is at least 4.5:1 in both themes.
- Focus is a 2px cyan ring with a 2px offset, always visible with the keyboard.
- Hit areas are at least 40px on desktop and 48px on the phone bottom bar.
- Status is never conveyed by colour alone.
