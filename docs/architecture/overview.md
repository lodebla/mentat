---
title: Panoramica dell'architettura
lastUpdated: 2026-11-19
knowledge:
  - intent
  - decision
  - observed
sources:
  - "learning-harness-mvp-spec.md | 215ef73151c491ea62ef164552521e9aefff88a2 | lines 311-313, 477-506"
  - ".scratch/mentat-fondamenta/issues/07-engine-di-validita-e-riconferma.md | 17eade8e27465b8db1da73a5a023e08e894eced8 | lines 11-28"
  - ".scratch/mentat-mvp/specs.md | 49f9f6171ddf0837b4006c800214992edbaecdb7 | lines 34-44"
  - "packages/engine/src/index.ts | 76cf48e3cb685860a015fb9df18df0b0e3898e86 | lines 1-65"
  - "packages/engine/src/progress.ts | e2b277f1392c91fbda692f744e0a74ea5878b4ca | lines 1-875"
  - "packages/engine/src/progress.test.ts | 74431b92ce88b5fde56083b573aae291e1944e2a | lines 1-991"
  - "packages/engine/src/evidence.ts | b2ca1c462c7ba481e56e9304ceeb871024b77add | lines 1-100"
  - "packages/engine/src/history.ts | ca056386c4e24422af459ce3ef964254f4d63bb8 | lines 1-349"
  - "packages/engine/src/history.test.ts | 2fd8734da063952fe2e3ca21208a4a041019b732 | lines 1-432"
---

# Panoramica dell'architettura

Stato: F01 implementa monorepo, autenticazione iniziale, comando di creazione progetto, worker pg-boss e harness dei seam descritti qui. F03 implementa le funzioni pure di progresso e disponibilità; F07 aggiunge validità delle evidenze, riconferma e replay deterministico. Le altre funzionalità pedagogiche restano previste. Dettagli di avvio e test in [Sviluppo](../development.md).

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

## Coda di review e budget (F09)

`planReviewQueue(candidates, now, budgetSeconds)` è una funzione pura dell’engine: considera scaduti i target con `dueAt <= now` e aggiunge quelli con `needsVerification`, anche senza `dueAt`; esclude target archiviati, con esercizio attivo o in valutazione. Ordina prima le riconferme, poi per ritardo relativo (`max(0, now - dueAt) / (dueAt - lastRecallAt)`), infine per `targetId`. Somma `estimatedDurationSeconds` entro il budget in secondi ricevuto esplicitamente; la preferenza iniziale di Review vale 10 minuti.

Il risultato contiene gli ID selezionati e quelli idonei esclusi dalla capienza; gli esclusi restano pendenti e non ricevono esiti impliciti. Il planner non modifica `dueAt`, ultima risposta o tempo trascorso. Review integra FSRS e persiste il piano versionato con `plannedFor`: spostare la proposta non sposta la scadenza di memoria.

## Implementazione F01

`apps/web` valida il contratto TypeBox e usa `packages/sdk`; la creazione di un progetto è una ricevuta `accepted`, completata dal worker e confermata da SSE/snapshot. `packages/db` contiene schema Drizzle e migrazioni SQL incrementali. `apps/cli` emette il codice monouso iniziale. I test API ed e2e avviano web e worker reali con database temporanei Postgres.

Sostituti ammessi solo ai confini del sistema: provider controllato al confine di pi-ai, orologio iniettato, origini Git/HTTP e DNS locali di test, cattura di email e push. Nessun seam sul worker e nessun test degli interni.

## Engine del progresso e dello storico (F03/F07)

`calculateLearningState` riceve separatamente la struttura immutabile della roadmap (`concepts`, prerequisiti, target, revisione e `requiredLevel`), lo stato personale già persistito, nuovi fatti, parametri con versioni esplicite e l'ora. Non legge database, provider o orologio globale: Roadmap possiede grafo e revisioni, l'engine li consuma senza applicare patch.

`Evidence` conserva somministrazione, item/versione, target/revisione, snapshot, risposta originale, verdetto, `answeredAt` e versioni applicate. Contestazione e invalidazione sono eventi separati con motivo; `projectEvidenceValidity` ne proietta lo stato senza riscrivere l'evidenza. Il ritiro di un item non ne cambia la validità. Le evidenze `afterClarification` possono registrare un tentativo reale ma non sostengono una nuova milestone `learned`, padronanza o memoria.

Le concessioni storiche (`TargetStarted`, `TargetAttempted`, `TargetLearned`, `ConceptLearned`, `AccessGranted`, `RelaxedUnlock`) restano distinte dalle proiezioni correnti. Un supporto perso o una revisione nuova lascia intatta la milestone storica e imposta `needsVerification`; una prova attiva, non assistita, sulla revisione corrente e al livello richiesto la elimina. Un concetto è `consolidated` solo se già appreso e ogni target corrente ha una review differita superata e valida sulla propria revisione.

La disponibilità standard richiede prerequisiti storicamente appresi. La raccomandazione rilassata controlla ogni prerequisito separatamente: orientamento corrente utilizzabile dal pretest, oppure tentativi reali su tutti i target distinti e almeno metà dei target appresi, arrotondata per eccesso. Una richiesta esplicita apre senza soglia e produce un audit per ogni lacuna; l'accesso persistente non diventa una raccomandazione per i successori. Il pretest orienta soltanto e non aggiunge evidenze.

Padronanza ed FSRS restano proiezioni separate: l'engine non ricalcola Elo o intervalli di memoria. Mantiene una stima o pianificazione solo quando il supporto dichiarato è presente, attivo, sulla revisione corrente e non successivo a un chiarimento; altrimenti restituisce `unknown`.

`replayLearningHistory(events, sequence)` ricostruisce i fatti di dominio e i risultati con le regole registrate fino alla sequenza inclusa, deduplicando gli eventi e ordinandoli per sequenza. Include evidenze e validità, concessioni, revisioni, pretest, attività, ritiro di item, patch, versioni dei piani, istantanee storiche di memoria e migrazioni di policy. Non rivaluta risposte né chiama modelli, e non ricostruisce log diagnostici o trascrizioni scadute.

`recalculateCurrentLearningState` ricalcola sulle evidenze valide e sulle revisioni fornite come correnti, ordinate per `answeredAt` e poi sequenza; conserva concessioni e accessi storici e sostituisce soltanto piani `proposed`, aggiungendo le proposte fornite dal chiamante. Un cambio di policy richiede una migrazione esplicita e versionata. Le istantanee di memoria sono contratti storici: FSRS e la migrazione pedagogica restano fuori da F07.
