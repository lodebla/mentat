---
title: Panoramica dell'architettura
lastUpdated: 2026-11-12
knowledge:
  - intent
  - decision
  - observed
sources:
  - "learning-harness-mvp-spec.md | 215ef73151c491ea62ef164552521e9aefff88a2 | lines 258-279, 316-411, 483-501"
  - ".scratch/mentat-mvp/specs.md | 49f9f6171ddf0837b4006c800214992edbaecdb7 | lines 34-44"
  - "packages/engine/src/index.ts | 3dee938f43ef81869cf2a5d670c4959886bb72bb | lines 1-40"
  - "packages/engine/src/progress.ts | 471b8e29bfd07bb23017c706896b6ad0c0cefbb7 | lines 1-813"
  - "packages/engine/src/progress.test.ts | faed7f815ec6bc7189a3542a682310d138e49e27 | lines 1-828"
---

# Panoramica dell'architettura

Stato: F01 implementa monorepo, autenticazione iniziale, comando di creazione progetto, worker pg-boss e harness dei seam descritti qui. F03 implementa le funzioni pure di progresso e disponibilità; le altre funzionalità pedagogiche restano previste. Dettagli di avvio e test in [Sviluppo](../development.md).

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

## Engine del progresso (F03)

`calculateLearningState` riceve separatamente la struttura immutabile della roadmap (`concepts`, prerequisiti, target, revisione e `requiredLevel`), lo stato personale già persistito, i nuovi fatti, parametri con versioni esplicite e l'ora. Non legge database, provider o orologio globale: Roadmap possiede grafo e revisioni, l'engine li consuma senza applicare patch.

L'output separa le concessioni storiche (`TargetStarted`, `TargetAttempted`, `TargetLearned`, `ConceptLearned`, `AccessGranted`, `RelaxedUnlock`) dalle proiezioni correnti. Le proiezioni includono perimetro, supporto, istante di calcolo e versione delle regole. Un pass valido sul target e sulla revisione correnti, al livello richiesto, concede la milestone; una concessione già registrata resta anche se il supporto corrente viene meno o si aggiungono target.

La disponibilità standard richiede prerequisiti storicamente appresi. La raccomandazione rilassata controlla ogni prerequisito separatamente: orientamento corrente utilizzabile dal pretest, oppure tentativi reali su tutti i target distinti e almeno metà dei target appresi, arrotondata per eccesso. Una richiesta esplicita apre senza soglia e produce un audit per ogni lacuna; l'accesso persistente non diventa una raccomandazione per i successori. Il pretest orienta soltanto e non aggiunge evidenze.

Padronanza ed FSRS restano proiezioni separate: F03 non calcola Elo o intervalli di memoria. In assenza di uno stato di memoria esplicito l'output è `unknown` con `dueAt: null`; non esiste uno stato `Mastered`. Un concetto senza target produce un errore bloccante, mentre conteggi fuori dalla fascia raccomandata 3–7 sono avvisi.
