---
name: Mentat
description: Persistent learning environment; a calm workbench for studying day after day.
colors:
  shell: "light-dark(#ecedf0, #0e0f10)"
  surface: "light-dark(#ffffff, #18191a)"
  surface-2: "light-dark(#f6f7f9, #1f2022)"
  surface-3: "light-dark(#eef0f3, #26282a)"
  input: "light-dark(#ffffff, #121314)"
  border: "light-dark(#e2e3e7, #2a2b2d)"
  border-strong: "light-dark(#c4c6cc, #3d4042)"
  fg: "light-dark(#202124, #cfd0d2)"
  fg-strong: "light-dark(#0d0e10, #f0f0f1)"
  muted: "light-dark(#5d5f65, #969a9f)"
  accent: "light-dark(#0069cc, #2b7da3)"
  accent-hover: "light-dark(#005fb8, #3189b2)"
  accent-text: "light-dark(#0062bd, #5aaed3)"
  accent-soft: "light-dark(#e3eefa, #1b3140)"
  focus: "light-dark(#0069cc, #4aa3cc)"
  success: "light-dark(#1d7a3e, #6cc58a)"
  warning: "light-dark(#8a5300, #e6aa4f)"
  danger: "light-dark(#b42318, #f2836f)"
typography:
  title:
    fontFamily: "Segoe WPC, Segoe UI, system-ui, -apple-system, Ubuntu, Cantarell, Noto Sans, sans-serif"
    fontSize: "1.43rem"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.01em"
  headline:
    fontFamily: "Segoe WPC, Segoe UI, system-ui, -apple-system, Ubuntu, Cantarell, Noto Sans, sans-serif"
    fontSize: "1.14rem"
    fontWeight: 600
    lineHeight: 1.3
  subhead:
    fontFamily: "Segoe WPC, Segoe UI, system-ui, -apple-system, Ubuntu, Cantarell, Noto Sans, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.3
  body:
    fontFamily: "Segoe WPC, Segoe UI, system-ui, -apple-system, Ubuntu, Cantarell, Noto Sans, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: "Segoe WPC, Segoe UI, system-ui, -apple-system, Ubuntu, Cantarell, Noto Sans, sans-serif"
    fontSize: "0.79rem"
    fontWeight: 600
    lineHeight: 1.3
  code:
    fontFamily: "ui-monospace, SF Mono, Cascadia Code, Consolas, Ubuntu Mono, Liberation Mono, monospace"
    fontSize: "0.9em"
rounded:
  control: "4px"
  inner: "6px"
  card: "8px"
spacing:
  gutter: "6px"
  field: "0.35rem"
  field-gap: "0.6rem"
  card-x: "1.5rem"
components:
  button:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.control}"
    padding: "0.25rem 0.85rem"
    height: "32px"
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    padding: "0.25rem 0.85rem"
    height: "32px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
  input:
    backgroundColor: "{colors.input}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.control}"
    padding: "0.3rem 0.6rem"
    height: "32px"
  card:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.card}"
    padding: "1.1rem 1.5rem 1.25rem"
  nav-row:
    textColor: "{colors.fg}"
    rounded: "{rounded.control}"
    padding: "0.2rem 0.55rem"
    height: "30px"
  nav-row-current:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.fg-strong}"
  badge:
    backgroundColor: "{colors.surface-3}"
    textColor: "{colors.muted}"
    rounded: "{rounded.control}"
    height: "20px"
---

# Design System: Mentat

## Overview

**Creative North Star: "The Study Workbench"**

Mentat looks like a well-kept workbench: floating panels on a neutral shell, the next step always in reach, nothing shouting. The owner chose the 2026 modernized VS Code interface as the reference, as a reference and not a copy: panels separated by a thin gutter, quiet neutrals, one blue accent, moderate corners. Density is that of a working tool, softened for reading long tutor answers.

Every colour resolves through `light-dark()`, so the whole theme is a single `color-scheme` switch: it follows the system and can be pinned light or dark from the title bar (cookie `mentat-theme`).

**Key Characteristics:**
- Neutral shell with floating surface cards (8px) separated by a 6px gutter.
- One accent blue, used for primary actions, current navigation, focus and section labels.
- Moderate corners: 4px controls, 6px inner boxes, 8px cards; never pills.
- Sentence case everywhere; no uppercase labels.
- System UI faces only; monospace only for code.

## Colors

Restrained: tinted neutrals plus one blue; state colours appear only where they carry meaning.

### Primary
- **Workbench Blue** (`light-dark(#0069cc, #2b7da3)`): primary buttons (submit), progress and form accents. Its text variant (`light-dark(#0062bd, #5aaed3)`) carries links, the wordmark mark and group labels; its soft tint (`light-dark(#e3eefa, #1b3140)`) marks the current navigation row, pressed toggles and the learner's own messages.

### Neutral
- **Shell Grey** (`light-dark(#ecedf0, #0e0f10)`): the ground and title bar behind the cards.
- **Panel** (`light-dark(#ffffff, #18191a)`): sidebar, page cards, project cards, dialogs.
- **Inset** (`light-dark(#f6f7f9, #1f2022)`) and **Inset Deep** (`light-dark(#eef0f3, #26282a)`): nested boxes, table heads, code, the roadmap canvas, counters.
- **Ink** (`light-dark(#202124, #cfd0d2)`), **Ink Strong** (`light-dark(#0d0e10, #f0f0f1)`), **Muted Ink** (`light-dark(#5d5f65, #969a9f)`): body text, headings and labels, secondary text.
- **Hairline** (`light-dark(#e2e3e7, #2a2b2d)`) and **Control Line** (`light-dark(#c4c6cc, #3d4042)`): dividers and card borders; input and button borders.

### State
- **Success / Warning / Danger** with soft fills: project status badges and dots, open questions, alerts. Never decoration.

**The One Blue Rule.** Blue means "act here" or "you are here". A second accent hue is a defect.

## Typography

**Body Font:** the platform UI sans (Segoe WPC / Segoe UI / system-ui / Ubuntu / Cantarell).
**Mono Font:** ui-monospace stack, for code, citations and listings only.

**Character:** one workhorse family carries everything; hierarchy comes from weight (600) and a tight 1.14 step.

### Hierarchy
- **Title** (600, 1.43rem, 1.3): page h1.
- **Headline** (600, 1.14rem): panel h2, project title.
- **Subhead** (600, 1rem): h3 inside panels.
- **Body** (400, 14px, 1.55): all text; prose capped at 75ch, tutor messages at 72ch.
- **Label** (600, 0.79rem): group labels, badges, author line above a message, counters. Sentence case.

## Layout

Grid shell: 40px sticky title bar across the top, a 17rem sticky sidebar card, and the work area. The home page is a stack of cards (Oggi, Inizia un progetto, each project) capped at 76rem; other signed-in pages are one card capped at 64rem; signed-out pages are one centred card 26rem wide. Inside a project card a sticky strip of section links (Obiettivi, Percorso, Ripasso, Progressi, Focus, Repository) jumps between groups separated by hairlines. Below 860px the sidebar becomes an off-canvas card opened from the menu button, with a scrim.

Forms: a label sits 0.35rem above its control; 0.6rem more separates one field from the next. Inline rows (label, control, action) flow on one line and wrap.

## Elevation & Depth

Flat by default: cards are separated by tone (panel on shell) and a hairline, never by shadow. Only things that float above the page cast one shadow: dialogs, the session menu, the mobile sidebar (`0 8px 28px` soft plus `0 1px 3px` contact). Roadmap nodes carry a 1px contact shadow so they read as movable pieces on the canvas.

**The Tone-Not-Shadow Rule.** A card at rest gets a border or a tone change, never both a border and a wide shadow.

## Shapes

Moderate, consistent corners: 4px for every control (buttons, inputs, badges, nav rows, tabs), 6px for boxes inside a card (fieldsets, code, confirmations, tutor blocks, roadmap nodes, the learner's message bubble uses 8px), 8px for cards and dialogs. Only the status dot is a circle.

## Components

### Buttons
- **Shape:** 4px, 32px tall.
- **Default:** panel fill, control line, strong ink; hover darkens by 6% ink.
- **Primary:** every `type="submit"` and `.primary`: Workbench Blue fill, white text.
- **Pressed toggles:** `aria-pressed="true"` takes the soft blue fill and blue border.
- **Icon buttons:** 28px square, transparent, muted until hover.

### Inputs / Fields
- **Style:** 32px, 1px control line, 4px; textareas resize vertically.
- **Focus:** border and a 1px ring in the focus blue.
- **Disabled:** inset fill, muted ink.

### Cards / Containers
- **Corner Style:** 8px. **Background:** panel. **Border:** hairline. **Padding:** 1.1rem 1.5rem.
- Never nested: boxes inside cards are inset fills at 6px.

### Navigation
- **Sidebar rows:** 30px, 4px, icon plus label; hover tint; current page soft blue. Project rows show a status dot (green ready, amber pulsing while creating, red failed).
- **Project section strip:** sticky under the title bar, muted links with hover tint.

### Study conversation
- Tutor messages: plain text under a small blue «Tutor:» label. Learner messages: right-aligned soft-blue bubble under a muted «Tu:» label.

## Do's and Don'ts

### Do:
- **Do** take every colour from the tokens; add new ones as `light-dark()` pairs.
- **Do** keep role, accessible name and `data-testid` of controls intact when restyling: end-to-end tests address them.
- **Do** use the 16px line icons in `app/icons.tsx` (1.5 stroke) for any new icon.

### Don't:
- **Don't** round past 8px or make pill buttons: the owner asked for moderate corners.
- **Don't** use uppercase labels or eyebrow text above headings.
- **Don't** nest cards or give a resting card a wide shadow.
- **Don't** load web fonts or remote assets (CSP, LAN use).
