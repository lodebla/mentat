---
name: Mentat
description: Persistent learning environment; a calm workbench for studying day after day.
colors:
  shell: "light-dark(#eef0f3, #0b0c0e)"
  surface: "light-dark(#ffffff, #141518)"
  surface-2: "light-dark(#f7f8fa, #1a1b1f)"
  surface-3: "light-dark(#eff1f4, #222429)"
  input: "light-dark(#ffffff, #0f1013)"
  border: "light-dark(#e3e6ea, #25272c)"
  border-strong: "light-dark(#cdd2d9, #363940)"
  fg: "light-dark(#2b2f36, #d5d8de)"
  fg-strong: "light-dark(#0f1217, #f4f5f7)"
  muted: "light-dark(#5f6672, #969ca6)"
  accent: "light-dark(#0b63ce, #2f7bd6)"
  accent-hover: "light-dark(#0957b6, #3a86e0)"
  accent-text: "light-dark(#0a5cc0, #79b3f5)"
  accent-soft: "light-dark(#e6f0fc, #16263b)"
  accent-line: "light-dark(#b8d3f5, #24456e)"
  focus: "light-dark(#0b63ce, #5aa2f0)"
  success: "light-dark(#17763a, #6fcf8f)"
  warning: "light-dark(#8a5000, #eeb15a)"
  danger: "light-dark(#b3261e, #f38b7c)"
  info: "light-dark(#40566f, #a9bad0)"
typography:
  title:
    fontFamily: "Mona Sans, Segoe UI Variable Text, Segoe UI, system-ui, -apple-system, Noto Sans, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 620
    lineHeight: 1.25
    letterSpacing: "-0.022em"
  headline:
    fontFamily: "Mona Sans, Segoe UI Variable Text, Segoe UI, system-ui, -apple-system, Noto Sans, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 620
    lineHeight: 1.25
  subhead:
    fontFamily: "Mona Sans, Segoe UI Variable Text, Segoe UI, system-ui, -apple-system, Noto Sans, sans-serif"
    fontSize: "0.96rem"
    fontWeight: 620
    lineHeight: 1.25
  body:
    fontFamily: "Mona Sans, Segoe UI Variable Text, Segoe UI, system-ui, -apple-system, Noto Sans, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.55
  small:
    fontFamily: "Mona Sans, Segoe UI Variable Text, Segoe UI, system-ui, -apple-system, Noto Sans, sans-serif"
    fontSize: "0.93rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Mona Sans, Segoe UI Variable Text, Segoe UI, system-ui, -apple-system, Noto Sans, sans-serif"
    fontSize: "0.78rem"
    fontWeight: 620
    lineHeight: 1.3
  code:
    fontFamily: "ui-monospace, SF Mono, Cascadia Code, JetBrains Mono, Consolas, Liberation Mono, monospace"
    fontSize: "0.9em"
rounded:
  control: "6px"
  button: "8px"
  inner: "8px"
  card: "12px"
spacing:
  gutter: "8px"
  sidebar: "16.5rem"
  field-gap: "0.3rem"
  card: "1.1rem 1.25rem 1.25rem"
components:
  button:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.button}"
    padding: "0.3rem 0.9rem"
    height: "32px"
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "#ffffff"
    rounded: "{rounded.button}"
    padding: "0.3rem 0.9rem"
    height: "32px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
  input:
    backgroundColor: "{colors.input}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.control}"
    padding: "0.35rem 0.65rem"
    height: "34px"
  card:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.card}"
    padding: "1.1rem 1.25rem 1.25rem"
  nav-row:
    textColor: "{colors.fg}"
    rounded: "{rounded.control}"
    padding: "0.25rem 0.6rem"
    height: "32px"
  nav-row-current:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg-strong}"
  tab-current:
    textColor: "{colors.fg-strong}"
  badge:
    backgroundColor: "{colors.surface-3}"
    textColor: "{colors.muted}"
    rounded: "999px"
    height: "22px"
---

# Design System: Mentat

## Overview

**Creative North Star: "The Study Workbench"**

Mentat is a workbench for studying day after day: a quiet sidebar on the shell ground, one raised work surface, the next step always in reach. The owner chose the 2026 modernized VS Code interface as the reference, as a reference and not a copy: a neutral shell, one blue accent, moderate corners, tabs instead of long scrolls. Density is that of a working tool, softened for reading long tutor answers.

Every colour resolves through `light-dark()`, so the whole theme is one `color-scheme` switch: it follows the system and can be pinned light or dark from the theme switch at the top of the sidebar (cookie `mentat-theme`).

**Key Characteristics:**
- The sidebar sits on the shell ground; the page is one raised surface (12px) with a 8px gutter.
- One accent blue for primary actions, the selected tab, focus and links.
- Moderate corners: 6px controls, 8px inner boxes, 12px cards. Only badges and status dots are round.
- Feedback is inline and immediate: status pills, field states, button spinners. No toasts.
- Sentence case everywhere; no uppercase labels.

## Colors

Restrained: tinted neutrals plus one blue; state colours appear only where they carry meaning.

### Primary
- **Workbench Blue** (`light-dark(#0b63ce, #2f7bd6)`): primary buttons (every submit), the selected-tab underline, switches, progress. Its text variant (`light-dark(#0a5cc0, #79b3f5)`) carries links and selected icons; its soft tint (`light-dark(#e6f0fc, #16263b)`) marks the open composer, the selected vertical tab and the learner's own messages; its line (`light-dark(#b8d3f5, #24456e)`) borders the focused composer.

### Neutral
- **Shell** (`light-dark(#eef0f3, #0b0c0e)`): the ground under the sidebar and around the work surface.
- **Surface** (`light-dark(#ffffff, #141518)`): the work surface, cards, dialogs.
- **Inset** (`light-dark(#f7f8fa, #1a1b1f)`) and **Inset Deep** (`light-dark(#eff1f4, #222429)`): boxes inside a card, segmented controls, neutral badges, skeletons.
- **Ink** (`light-dark(#2b2f36, #d5d8de)`), **Ink Strong** (`light-dark(#0f1217, #f4f5f7)`), **Muted Ink** (`light-dark(#5f6672, #969ca6)`): body, headings and values, secondary text.
- **Hairline** (`light-dark(#e3e6ea, #25272c)`) and **Control Line** (`light-dark(#cdd2d9, #363940)`): card borders and dividers; input and button borders.

### State
- **Success / Warning / Danger / Info**, each with a soft fill: status pills, badges, callouts, field states. Never decoration.

**The One Blue Rule.** Blue means "act here" or "you are here". A second accent hue is a defect.

## Typography

**Font:** Mona Sans (variable, vendored in `app/fonts`, OFL), loaded with `next/font/local`; the platform UI sans is the fallback.
**Mono:** ui-monospace stack, for code, identifiers, counters of model ids.

### Hierarchy
- **Title** (620, 1.5rem): page h1 and the project title.
- **Headline** (620, 1.125rem): h2.
- **Subhead** (620, 0.96rem): h3, card titles (1rem inside a card header).
- **Body** (400, 14px, 1.55): all text; paragraphs capped at 72ch.
- **Small** (0.93rem / 0.86rem): descriptions, hints, meta lines.
- **Label** (620, 0.78rem): group titles, badges, counters. Sentence case.

## Layout

- **Shell:** a 16.5rem sticky sidebar on the shell ground (wordmark and theme switch, «Nuovo progetto», «Cerca e vai a…» with its shortcut, «Oggi», the project list with status dots and the current project marked, then telemetry, account, administration and identity at the bottom) and the work area: one raised surface, content capped at 68rem (76rem on the home page).
- **Command palette:** Ctrl+K / ⌘K anywhere, or «Cerca e vai a…» in the sidebar: a native modal `<dialog>` with a combobox over a grouped listbox (pages, tabs of the project in view, its nodes, projects, settings, theme). Sentence-case group labels; the active option in soft blue; ↑ ↓ Invio Esc; the shortcut hint hides on touch and in the drawer.
- **Home (`/`):** a band with «Oggi» and the «Inizia un progetto» composer side by side (stacked under 1100px), then the workspace of ONE project. With a project open both stay compact: «Oggi» is one row when nothing is due, the composer is topic plus «Crea progetto» on one row until something is typed, and its submit stays a plain button until a topic is typed (the project's next step is the one primary). First run (no project): the composer is the page, one centred 42rem column with «Oggi» under it. «Impara Mentat» opens from «Oppure studia il codice di Mentat». The project in view is named by the address (`#project-<id>`, `#project-<id>-<tab>`, `#repository-<id>`); without one, the last project this browser opened, else the newest.
- **Project workspace:** header (title, status badge, repository link, archive), then sticky tabs «Percorso», «Ripasso», «Progressi», «Obiettivi» (after approval; before, goals lead «Percorso»), «Repository», «Sessioni». Only the selected panel renders. «Percorso» opens with the project overview (progress ring, «Prossimo passo» with the view's one primary action, the review queue when there is one). «Progressi» has three views as a segmented control: «Lettura», «Esperienza e affidabilità», «Consumi».
- **Settings pages** (`/account`, `/admin`): page header plus vertical tabs beside the panel (`settings-layout`); the tab follows the address hash. Under 860px the tabs become a horizontal strip.
- **Signed-out pages:** one centred card 27rem wide under the wordmark.
- **Narrow (≤860px):** a 48px title bar with the menu button; the sidebar is an off-canvas sheet with a scrim; the work surface goes edge to edge. The project leads the page; «Oggi» stays above it only while something is due.
- **Phones (≤700px):** the project tabs become a bottom bar (icon over label, safe-area aware, the page keeps room at its foot); under 375px only the selected tab shows its label, the others keep it for assistive technology. During a running review the bar stays opaque.

## Feedback

- **Status pill:** every `p[role=status]` with text renders as a pill with an info icon; `p[role=alert]` as a danger pill. Empty ones take no space; `.visually-hidden` ones stay hidden. The page's status line sits under the project header (under the band before the first project) and clears when the learner changes tab.
- **Fields:** `Field` puts label, counter (`n/max`), hint and error together; inputs show `:user-invalid` in danger and filled required fields in success once left.
- **Busy:** a button that started work gets `aria-busy` and a spinner in place; nothing else on the page is disabled for it unless the work requires it.
- **Empty states:** a dashed box with an icon, a title and one line on what to do next.
- **Loading:** skeleton bars in the shape of what is coming.
- **Destructive actions:** confirmed in place (a danger box with the consequence and a solid danger button), never by `window.confirm`.

## Elevation & Depth

Flat by default. The work surface carries the raised shadow (`0 1px 2px` + `0 2px 8px`, faint); cards inside it are border-only. Only what floats casts the float shadow: dialogs, menus, the mobile sidebar, the model picker list.

**The Tone-Not-Shadow Rule.** A card at rest gets a border or a tone change, never both a border and a wide shadow.

## Shapes

6px for inputs, nav rows, tabs and segmented items; 8px for buttons and for boxes inside a card (callouts, insets, list-row groups, menus); 12px for cards, the work surface and dialogs; 14px for the command palette. Badges and status dots are fully round; buttons never are.

## Components

### Buttons
- **Default:** a top-lit fill (white to a 3% grey; in dark a lifted grey), a hairline edge a shade darker at the bottom, a 1px short shadow; 32px, weight 560; hover brightens the fill and the edge. Icons are muted and take the text colour on hover.
- **Primary:** every `type="submit"` and `.primary`: blue gradient with an inset top highlight, white text. One per view: where the view already has its primary, other ways in are default buttons.
- **Secondary / Ghost / Danger:** `.secondary` is the default look, `.ghost` transparent until hover, `.danger` red outline; `type="submit".danger` and `.danger.solid` are solid red.
- **Disabled:** flat, never faded: inset fill and muted ink; a disabled primary or solid danger keeps a pale tint of its colour.
- **Sizes:** `.small` 26px, `.large` 40px (study and exercise actions).
- **Icon buttons:** 28px square, transparent, muted until hover; their name is text (visually hidden) or `aria-label`, never both.

### Inputs / Fields
- 34px, control line, 6px; textareas grow with content (`field-sizing: content`) up to 24rem.
- Focus: focus-blue border and a 3px soft ring.
- Disabled: inset fill, muted ink.
- Checkbox settings render as switches (`input.switch`), same role and label.

### Tabs
- Horizontal: muted labels with icons, 2px blue underline on the selected one, sticky under the title bar.
- Vertical (settings): rows with the selected one in soft blue.
- Segmented (views inside a tab): inset track, the selected item raised on surface.
- Arrow keys, Home and End move between tabs; only the selected panel is in the DOM.

### Cards
- 12px, hairline, surface, padding 1.1rem 1.25rem. Header: title, one-line description, actions on the right.
- Never nested: inside a card use insets, list rows or a rule.

### Navigation
- Sidebar rows 32px, 6px, icon plus label; the current page and the current project are raised on surface. Project rows show a status dot (green ready, amber pulsing while creating, red failed).

### Model picker (admin)
- Role rows with state badge and «Configura»; the editor opens inline with segmented choices for provider, access mode and API, and a combobox over the provider's catalogue (name, id, context, reasoning, price).

### Study conversation
- Tutor messages left, learner messages right in a soft-blue bubble; the composer is one box with «Invia» inside; a three-dot indicator while the Tutor writes.

### Figures and charts (Progressi)
- A row of KPI tiles leads each view: one big figure with its unit in words, a small inline SVG (ring for «N su M», sparkline for a trend, columns per window) and a muted caption. Figures share one baseline; a value that cannot be assessed reads «non valutabile», never 0.
- Charts are `role="img"` with their numbers in words; colours from the state tokens by meaning only (never warning amber as decoration). Under two data points no chart is drawn: one muted line says what is missing.

## Do's and Don'ts

### Do:
- **Do** take every colour from the tokens; add new ones as `light-dark()` pairs.
- **Do** keep role, accessible name, label and `data-testid` of controls intact when restyling: end-to-end tests address them, and every interactive element needs a `data-testid`.
- **Do** keep names unique on screen: render only the selected tab panel; don't give an icon button an `aria-label` that contains a field label.
- **Do** use the 16px line icons in `app/icons.tsx` for any new icon.
- **Do** put feedback where the action happened (status in the card, error under the field).

### Don't:
- **Don't** round buttons past 8px (other controls past 6px) or make pill buttons.
- **Don't** use uppercase labels or eyebrow text above headings.
- **Don't** nest cards or give a resting card a wide shadow.
- **Don't** load remote fonts or assets (CSP, LAN use); vendor them.
- **Don't** add toasts: they duplicate texts and vanish before they are read.
