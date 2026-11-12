---
title: Panoramica dell'architettura
lastUpdated: 2026-11-12
knowledge:
  - intent
  - decision
  - observed
sources:
  - "learning-harness-mvp-spec.md | 949fb2efae510f58b668a891428b348ec4ae6b50 | lines 2771-2808, 2954-3009"
  - ".scratch/mentat-mvp/specs.md | 13e0b96aca3f1706a2ba5f6c0ae369d506275256"
---

# Panoramica dell'architettura

Stato: F01 implementa monorepo, autenticazione iniziale, comando di creazione progetto, worker pg-boss e harness dei seam descritti qui. I flussi pedagogici restano architettura prevista; dettagli di avvio e test in [Sviluppo](../development.md).

## Principio

L'LLM è il controller di un ambiente di apprendimento persistente, non il prodotto. Le regole pedagogiche (progresso, sblocchi, coda di review, FSRS, Elo) sono funzioni deterministiche dell'engine; il Tutor sceglie una delle cinque azioni (`ask`, `explain`, `artifact`, `exercise`, `next`) e il codice la valida ed esegue.

## Stack deciso

| Parte | Scelta |
| --- | --- |
| Linguaggio | TypeScript ovunque |
| Agent loop e modelli | pi-agent-core, pi-ai |
| Schemi | TypeBox |
| Web e API | Next.js come server Node in container |
| Database, code, job | Postgres con Drizzle; pg-boss |
| Memoria | `ts-fsrs@6.0.0` (FSRS-7), versione esatta; Node ≥24 |
| Padronanza interna | Elo `elo-v1` |
| Test | Vitest per engine e schemi, Playwright per i flussi |

## Struttura prevista

Monorepo: app `web` (interfaccia, API, loop del Tutor) e `worker` (lavori pg-boss, generatori, controlli); pacchetti `engine` (funzioni pure), `llm`, `db`, `contract` (API pubblica), `sdk`. La CLI `mentat` usa l'API pubblica.

## Ordine di costruzione

Una spec per fase di §16.12, ciascuna in `.scratch/<slug>/spec.md` ([catalogo](../../.scratch/mentat-mvp/specs.md)):

1. Fondamenta
2. Roadmap
3. Esercizi
4. Tutor
5. Repository e allegati
6. Review
7. Iterazione continua

Le dipendenze fra spec sono contratti incrementali, non blocchi sequenziali completi: i fatti per le metriche si registrano dal primo giorno.

## Seam di test

Decisione dell'autore: quattro seam soltanto.

1. **Engine:** funzioni pure con il tempo passato come parametro.
2. **API pubblica:** comandi POST con `commandId`, stream SSE per progetto e snapshot GET, con Postgres e worker reali.
3. **Browser:** pochi flussi Playwright su account di prova, con le simulazioni QA.
4. **CLI `mentat`.**

## Implementazione F01

`apps/web` valida il contratto TypeBox e usa `packages/sdk`; la creazione di un progetto è una ricevuta `accepted`, completata dal worker e confermata da SSE/snapshot. `packages/db` contiene schema Drizzle e migrazioni SQL incrementali. `apps/cli` emette il codice monouso iniziale. I test API ed e2e avviano web e worker reali con database temporanei Postgres.

Sostituti ammessi solo ai confini del sistema: provider controllato al confine di pi-ai, orologio iniettato, origini Git/HTTP e DNS locali di test, cattura di email e push. Nessun seam sul worker e nessun test degli interni.
