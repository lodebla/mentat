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

Mentat is a workbench for studying day after day: a quiet sidebar on the shell ground, one raised work surface, the next step always in reach. The owner chose the 2026 modernized VS Code interface as the reference, as a reference and not a copy: a neutral shell, one blue accent, moderate corners. Density is that of a working tool, softened for reading long tutor answers.

The interface has two kinds of screen, and every screen is one or the other:

- **A place to do one thing.** The set-up of a project and the study of a node. The steps in order, one primary command on screen, the result of a command directly under it. The learner does not look for the next step: it comes into view and takes the focus. The set-up is one column; the study is the conversation with a narrow side beside it.
- **A place to consult.** «Oggi», the map, «Progressi», «Ripasso», «Sessioni», «Repository», the settings. Each has its own address, shows only its own content, and the browser's Back button goes one level up.

State (what was confirmed, what is waiting, what failed) is shown by the page, in place. It is never a message in the conversation, and it is never said twice with two different words.

Every colour resolves through `light-dark()`, so the whole theme is one `color-scheme` switch: it follows the system and can be pinned light or dark from the theme switch at the top of the sidebar (cookie `mentat-theme`).

**Key Characteristics:**
- The sidebar sits on the shell ground; the page is one raised surface (12px) with a 8px gutter.
- One accent blue for primary actions, the selected tab, focus and links.
- Moderate corners: 6px controls, 8px inner boxes, 12px cards. Only badges and status dots are round.
- Feedback is inline, immediate and where the action happened: field states, button spinners, a line under the command. No toasts.
- Sentence case everywhere; no uppercase labels.

## Colors

Restrained: tinted neutrals plus one blue; state colours appear only where they carry meaning.

### Primary
- **Workbench Blue** (`light-dark(#0b63ce, #2f7bd6)`): primary buttons, the selected-tab underline, switches, progress, the step in progress of a wait. Its text variant (`light-dark(#0a5cc0, #79b3f5)`) carries links and selected icons; its soft tint (`light-dark(#e6f0fc, #16263b)`) marks the open composer, the selected vertical tab, the learner's own messages and an exercise that is ready; its line (`light-dark(#b8d3f5, #24456e)`) borders the focused composer.

### Neutral
- **Shell** (`light-dark(#eef0f3, #0b0c0e)`): the ground under the sidebar and around the work surface.
- **Surface** (`light-dark(#ffffff, #141518)`): the work surface, cards, dialogs.
- **Inset** (`light-dark(#f7f8fa, #1a1b1f)`) and **Inset Deep** (`light-dark(#eff1f4, #222429)`): boxes inside a card, segmented controls, neutral badges, skeletons, inline code.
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
- **Label** (620, 0.78rem): badges, counters. Sentence case.

## Layout

- **Shell:** a 16.5rem sticky sidebar on the shell ground (wordmark and theme switch, «Nuovo progetto», «Cerca e vai a…» with its shortcut, «Oggi», the project list with status dots and the current project marked, then telemetry, account, administration and identity at the bottom) and the work area: one raised surface, content capped at 68rem (76rem on «Oggi»).
- **Command palette:** Ctrl+K / ⌘K anywhere, or «Cerca e vai a…» in the sidebar: a native modal `<dialog>` with a combobox over a grouped listbox (pages, tabs of the project in view, its nodes, projects, settings, theme). ↑ ↓ Invio Esc; the shortcut hint hides on touch and in the drawer.
- **«Oggi» (`/`, `/#today`):** the page after sign-in and the page without a project in its address. It holds the plan of the day, «I tuoi progetti» (one row per project: title, state in words, the next thing to do), the «Inizia un progetto» composer and the archived projects. First run (no project): the composer is the page, one centred 42rem column. «Oggi» never appears above a project.
- **Project page (`/#project-<id>`, `/#project-<id>-<tab>`):** header (title, the state badge, repository link, archive), then the tabs. Only the project is on the page. The state badge and the row in «I tuoi progetti» read the same function (`project-state.ts`): one fact, one wording.
- **Set-up of a project (the guided column):** before the roadmap is approved, «Roadmap» is one 54rem column of two numbered steps, each directly under the one before.
  1. «Competenze»: Mentat proposes them by itself as soon as the project is ready and they arrive already selected; the learner corrects, removes, adds. «Conferma competenze» is the one primary and is inactive while the list is empty. Once confirmed the step closes to a read-only list with «Modifica competenze».
  2. «Roadmap»: «Crea la roadmap» takes the focus when step 1 closes. The wait shows what was sent, the phase in progress, the time elapsed and each draft that the checks discarded with its reason. The proposal ends with a decision bar that stays at the bottom of the window: «Approva roadmap» (primary) and «Voglio cambiare qualcosa», which opens the request field in place.
  After the approval the page becomes the study page: it scrolls to the top and «Studia ora» takes the focus.
- **Project tabs (after approval):** «Roadmap» (overview with the progress ring, «Prossimo passo» with the page's one primary, the node list, the review queue when there is one), «Ripasso», «Progressi» (three views as a segmented control), «Competenze», «Repository», «Sessioni». Sticky; only the selected panel renders.
- **Study view (`/#project-<id>:studio`), map (`…:mappa`), node detail (`…:nodo/<id>`):** full-window views over «Roadmap», each with its address. The «Indietro» of the interface and the browser's Back are the same step (detail → map → study → project); a reload opens the same view. The views of a flow in progress (the choice of the next node, the closing of a session) have no address. The conversation keeps the text being written, per session, when the learner leaves and comes back.
  - Study: the conversation takes the window; beside it (after it on a phone) the reduced map and «Mettiti alla prova».
  - Map: opens at the scale that fits the graph in its area, but never below 70%, where the titles stop reading: a larger graph is panned, centred on the node in study. «Adatta» (and the 0 key) centres the whole graph, even below 40%. Panning turns off the indicator. A project update that leaves the layout and selection intact keeps the current view. Manual zoom uses the − / + buttons, Ctrl+wheel, the + − keys and two fingers. At 40% or below, zooming out leaves the view unchanged. Node titles are whole, on up to three lines; the node in study is marked.
- **Settings pages** (`/account`, `/admin`): page header plus vertical tabs beside the panel (`settings-layout`); the tab follows the address hash. Under 860px the tabs become a horizontal strip.
- **Signed-out pages:** one centred card 27rem wide under the wordmark.
- **Narrow (≤860px):** a 48px title bar with the menu button; the sidebar is an off-canvas sheet with a scrim; the work surface goes edge to edge.
- **Phones (≤700px):** the project tabs become a bottom bar (icon over label, safe-area aware, the page keeps room at its foot); under 375px only the selected tab shows its label, the others keep it for assistive technology. During a running review the bar stays opaque.

## Feedback

- **Where the action happened.** The result of a command appears in the same card, next to or directly under the command. If the result is a new step, the step scrolls into view and its first control takes the focus. A result outside the window is a defect.
- **One primary per screen.** The primary button is the next step of the screen. Where a screen already has its primary, other ways in are default buttons.
- **Waiting has content.** A wait longer than a few seconds says what is being done, which phase is in progress, how long it has taken and what was discarded on the way. A spinner alone is only for waits of a second or two.
- **Failure has a remedy in place.** An error names the cause in the learner's words and carries its «Riprova» or the next thing to do. A provider's raw error text is never shown.
- **Status pill:** every `p[role=status]` with text renders as a pill with an info icon; `p[role=alert]` as a danger pill. Empty ones take no space; `.visually-hidden` ones stay hidden.
- **Fields:** `Field` puts label, counter (`n/max`), hint and error together; inputs show `:user-invalid` in danger and filled required fields in success once left.
- **Busy:** a button that started work gets `aria-busy` and a spinner in place; nothing else on the page is disabled for it unless the work requires it.
- **Empty states:** a dashed box with an icon, a title and one line on what to do next.
- **Loading:** skeleton bars in the shape of what is coming.
- **Destructive actions:** confirmed in place (a danger box with the consequence and a solid danger button), never by `window.confirm`.

## Elevation & Depth

Flat by default. The work surface carries the raised shadow (`0 1px 2px` + `0 2px 8px`, faint); cards inside it are border-only. Only what floats casts the float shadow: dialogs, menus, the mobile sidebar, the model picker list. The decision bar of a proposal casts a short shadow upward only while it is stuck to the bottom of the window.

**The Tone-Not-Shadow Rule.** A card at rest gets a border or a tone change, never both a border and a wide shadow.

## Shapes

6px for inputs, nav rows, tabs and segmented items; 8px for buttons and for boxes inside a card (callouts, insets, list-row groups, menus); 12px for cards, the work surface and dialogs; 14px for the command palette. Badges and status dots are fully round; buttons never are.

## Components

### Buttons
- **Default:** a top-lit fill (white to a 3% grey; in dark a lifted grey), a hairline edge a shade darker at the bottom, a 1px short shadow; 32px, weight 560; hover brightens the fill and the edge. Icons are muted and take the text colour on hover.
- **Primary:** every `type="submit"` and `.primary`: blue gradient with an inset top highlight, white text. One per screen.
- **Secondary / Ghost / Danger:** `.secondary` is the default look, `.ghost` transparent until hover, `.danger` red outline; `type="submit".danger` and `.danger.solid` are solid red.
- **Disabled:** flat, never faded: inset fill and muted ink; a disabled primary or solid danger keeps a pale tint of its colour. A disabled primary has a line beside it that says what is missing.
- **Sizes:** `.small` 26px, `.large` 40px (study and exercise actions).
- **Icon buttons:** 28px square, transparent, muted until hover; their name is text (visually hidden) or `aria-label`, never both.

### Inputs / Fields
- 34px, control line, 6px; textareas grow with content (`field-sizing: content`) up to 24rem. A sentence the learner writes (a performance) is a one-line textarea that grows, never an input that cuts it.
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

### Set-up steps
- A card with a numbered title. An open step shows its form; a closed step shows what was decided as a read-only numbered list and one command to reopen it.
- **Wait list** (`.roadmap-wait-steps`): one row per phase with a dot: green done, blue with a soft ring in progress, hollow to come. A discarded draft is one warning-soft line with the reason.
- **Decision bar** (`.roadmap-decide[data-sticky]`): sticks to the bottom of the window while its proposal is longer than the window; primary first, then the alternative, then the feedback line.
- **Writing to the Tutor in preparation** (`.preparation-conversation`): under the cards, the end of the set-up thread is a Tutor conversation drawn as the study one (same bubbles, same composer, three-dot indicator). It only talks: the cards stay the only commands. Once the roadmap is approved the same messages stay readable at the top of the first study conversation, closed by the separator «Fine della preparazione · roadmap approvata».

### Navigation
- Sidebar rows 32px, 6px, icon plus label; the current page and the current project are raised on surface. Project rows show a status dot (green ready, amber pulsing while creating, red failed).

### Model picker (admin)
- Role rows with state badge and «Configura»; the editor opens inline with segmented choices for provider, access mode and API, and a combobox over the provider's catalogue (name, id, context, reasoning, price).

### Study conversation
- Tutor messages left, learner messages right in a soft-blue bubble; the composer is one box with «Invia» inside; a three-dot indicator while the Tutor writes.
- The log opens on its last message and follows new content while the learner is at its end. Everything new goes to the end: the outcome of an exercise stands where the exercise was given and later messages go below it.
- The Tutor's light Markdown is rendered (bold, emphasis, inline code, lists, code blocks) as text elements only, never as HTML.
- **Exercises** start two ways, both inside the study session: the Tutor gives one, or the learner starts one. The target button in the composer («Chiedi un esercizio») asks the Tutor for one; «Mettiti alla prova» beside the conversation lists the goals: a covered goal offers its exercise, an uncovered one says «Prima la spiegazione: chiedila al Tutor.» with «Lo so già, mettimi alla prova» as the secondary way. A verification to skip a node («Lo sai già? Dimostralo e salta») lives in the node detail and is named differently.
- On a phone the composer stays on the bottom edge of the screen while the conversation is in view. The answer of an open exercise (field, «Invia», «Non lo so») sticks to the bottom edge too, on every screen, while the learner scrolls up through the statement; both fields grow to at most a third of the visible height, then scroll inside. The page asks Android Chrome to shrink the layout under the keyboard (`interactive-widget=resizes-content`), so what sticks to the bottom stays above it. With a question of the Tutor still unanswered, «Chiedi un esercizio» first asks in the composer: «Chiedi l’esercizio» or «Rispondi prima». On a touch screen «Riformula» shows under every answer (no hover to reveal it).

### Map
- Nodes are 200px cards on a dotted ground: state dot, whole title, progress, tags. «Consigliato» marks the nodes the engine recommends next, the same ones «Prossimo nodo» lists.
- The zoom group sits in the bar above the map: «−», «Adatta», «+» and the scale in percent. «Mostra archi nascosti» draws direct prerequisites that also have an indirect path as dashed arrows around the intervening cards. Node details list every prerequisite either way. After a drag, a single tap on «Adatta» restores the overview.

### Figures and charts (Progressi)
- A row of KPI tiles leads each view: one big figure with its unit in words, a small inline SVG (ring for «N su M», sparkline for a trend, columns per window) and a muted caption. Figures share one baseline; a value that cannot be assessed reads «non valutabile», never 0.
- Charts are `role="img"` with their numbers in words; colours from the state tokens by meaning only (never warning amber as decoration). Under two data points no chart is drawn: one muted line says what is missing.

## Do's and Don'ts

### Do:
- **Do** decide first whether a screen is a place to do one thing or a place to consult, and build it as that.
- **Do** put the result of a command where the command is, and bring the next step into view with the focus on it.
- **Do** say a state once, with one wording, computed in one place.
- **Do** give every view the learner can stay on its own address, so that Back and reload behave.
- **Do** take every colour from the tokens; add new ones as `light-dark()` pairs.
- **Do** keep role, accessible name, label and `data-testid` of controls intact when restyling: end-to-end tests address them, and every interactive element needs a `data-testid`.
- **Do** keep names unique on screen: render only the selected tab panel; don't give an icon button an `aria-label` that contains a field label.
- **Do** use the 16px line icons in `app/icons.tsx` for any new icon.

### Don't:
- **Don't** show the daily plan, the composer of a new project or another project's content on a project page.
- **Don't** make the learner scroll to find out whether a command worked.
- **Don't** show a spinner alone for a wait that can last a minute.
- **Don't** show a provider's error text, an internal id or a code where a title or a sentence exists.
- **Don't** put state into the conversation: the conversation is for teaching.
- **Don't** round buttons past 8px (other controls past 6px) or make pill buttons.
- **Don't** use uppercase labels or eyebrow text above headings.
- **Don't** nest cards or give a resting card a wide shadow.
- **Don't** load remote fonts or assets (CSP, LAN use); vendor them.
- **Don't** add toasts: they duplicate texts and vanish before they are read.
