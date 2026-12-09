# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

The owner and a few people close to them (family, friends), each with their own account on a self-hosted instance. They study on a computer, in sessions that last from a few minutes to an hour; the phone must work but is not the primary device. One of them is the administrator who configures models, credentials and accounts.

## Product Purpose

Mentat is a persistent learning environment. A learner starts a project on a topic, states what they expect to know and to be able to do, and Mentat builds a roadmap of nodes, tutors each node in conversation, prepares exercises, schedules reviews and reports progress. Success is that the learner returns day after day and knows what to do next without thinking about the tool.

## Positioning

Learning state is durable and owned: every project keeps its roadmap, conversation, exercises, review schedule and evidence of progress on the learner's own server, and the daily plan is computed from that state rather than from a chat history.

## Operating Context

- Self-hosted on a home server (ZimaOS), reached over plain HTTP on the LAN; push notifications are unavailable over HTTP.
- Daily rhythm: the «Oggi» plan, study of the active node, exercises, review sessions.
- Projects may reference a Git repository whose code the tutor cites.
- An administrator area configures model roles, credentials, accounts and operational status; a tester view exposes diagnostics.

## Capabilities and Constraints

- Interface language: Italian only.
- Stack: Next.js app router with React 19, one global stylesheet; strict CSP with per-request nonces.
- End-to-end tests address the interface by accessible role, label and `data-testid`; redesigns must keep names, roles and test ids unique and intact.
- No external font or asset hosts at runtime (CSP and LAN use).

## Vocabulary

One thing, one Italian word, everywhere the learner reads it (labels, messages, accessible names, e-mails, exports). Code identifiers, routes, test ids and API fields keep their English names.

- The project plan is the «Roadmap»; «Mappa» is only its graph view. Never «Percorso».
- A unit of the roadmap is a «nodo» (masculine): «2 di 5 nodi appresi». Never «concetto» or «tappa».
- The project-level goals the learner confirms at the start are the «Competenze».
- A node's objectives are its «Obiettivi»: «0 di 3 obiettivi appresi».
- Scheduled review is «Ripasso»: «Ripasso · System Design · 4 nodi». Never «review».
- Leaving a session is «Metti in pausa»; the session is then «In pausa». Returning to it is always «Riprendi».
- A project not ready yet has one badge, «In preparazione»; its step is said apart: «Competenze: da confermare», «Roadmap: in creazione», «Roadmap: da approvare». A proposed roadmap is a «Roadmap da approvare».
- Node availability: «Consigliato», «Disponibile», «Più avanti», «Con riserva». Node progress: «Da iniziare», «In corso», «Appreso». A count never carries a percentage beside it.
- A change to an approved roadmap is a «Modifica della roadmap» («proposta N»); the word «patch» never reaches the learner.
- «Pretest» stays «Pretest».

## Brand Commitments

- Name: Mentat. No logo exists.
- Visual reference chosen by the owner: the 2026 modernized VS Code interface (Dark 2026 / Light 2026), used as a reference, not copied. Moderately rounded corners, never pill-everything Apple-style.
- Theme follows the system, with a manual light/dark switch.

## Evidence on Hand

No testimonials, metrics or marketing assets exist; none may be invented.

## Product Principles

1. The next step is always visible: what to study, review or answer now. It comes to the learner; the learner does not look for it.
2. A screen is for doing one thing or for consulting. Doing is a guided column with one primary command; consulting is a page with its own address.
3. State is explicit and said once: every waiting, failing or provisional operation says so in words, where it happens, with what to do next.
4. The learner decides, Mentat prepares: proposals arrive ready and selected, and every one can be changed.
5. Dense but calm: many controls, one clear hierarchy.
6. Nothing hides the learner's own data: exports, archive and deletion stay reachable.
7. The Tutor is reachable from the first screen: while the project is in preparation the learner can already write to it. It explains the competenze and the roadmap and points to the step to take; it never confirms, generates or approves anything from a message, the cards' buttons do.

## Accessibility & Inclusion

Keyboard reachable everywhere with visible focus; 44 px touch targets on primary study actions; status messages announced through live regions; WCAG AA contrast in both themes.
