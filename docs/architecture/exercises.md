---
title: Selezione degli esercizi
lastUpdated: 2026-11-17
knowledge:
  - intent
  - observed
verified_against_commit: 19f46ae
sources:
  - ".scratch/mentat-esercizi/issues/03-selettore-puro-della-difficolta-produttiva.md | 03be7a613bf513e7bfa989776b4a27b3ab16f00e | lines 11-23"
  - "packages/engine/src/selection.ts | 416afaabe853155c55ace13aae434d448585983e | lines 7-52, 217-381"
  - "packages/engine/src/selection.test.ts | 755cecd6fbd0fb71a524aa0114bd1c90804ddfd7 | lines 1-464"
  - "packages/engine/src/exercises.ts | c19c4f1cda6995c4f607a874d44dff044a98e904 | lines 62-80, 734-741"
  - "packages/engine/src/evidence.ts | 87a02ff64780b8a85fd81678c4953c33e2000a7d | lines 13-35"
---

# Selezione degli esercizi

## Difficoltà produttiva (E03)

`selectProductiveExercise` è una funzione pura con policy `productive-difficulty-v1`. Riceve il pool del target, la cronologia cross-sessione del learner corrente, i messaggi pertinenti, il richiamo e l'istante esplicito; restituisce un candidato con la sua versione e la regola applicata, un blocco motivato o una richiesta di preparazione.

La finestra usa le ultime tre evidenze attive per target, revisione e livello, senza limite temporale, escludendo invalidazioni, contestazioni, prove dopo chiarimento e guasti tecnici. La fascia B deriva dalla versione esatta dell'item dell'ultima evidenza; con nessuna evidenza si parte da intermedia. Solo un `pass` dichiarato `easy` sale di una fascia; gli altri esiti mantengono B. Le richieste `more_challenge`, `consolidate` e `less_load` valgono soltanto se la citazione normalizzata appare in un messaggio del learner successivo all'ultimo esercizio; altrimenti sono ignorate con motivo.

Durante `tutor_study`, due esiti non `pass` consecutivi bloccano un altro esercizio finché non interviene un `explain` o `artifact` sul target dopo l'ultima evidenza, oppure una richiesta verificata. Dopo l'aiuto si riparte in B. Un richiamo scaduto in L2 preferisce item `recall`; se non ce ne sono, seleziona un item ordinario e annota `recall_not_measured`. L1 e L3 restano al livello scelto dal Tutor.

Sono candidati solo gli item con stato `validated` del target, revisione e livello richiesti, diversi dall'ultimo somministrato. Si sceglie il meno recente e poi per ID. Se la fascia richiesta è vuota, si usa la fascia disponibile più vicina (a pari distanza quella inferiore) e si richiede preparazione in background; senza candidati idonei la preparazione è interattiva. Elo è riportato come dato osservativo e non cambia la fascia.

## Scelta multipla a più risposte (E08)

Il formato usa `multiple_choice` con almeno due opzioni corrette e almeno un distrattore. La vista learner conserva solo ID e testo delle opzioni rimescolate, `multiple: true` e la consegna `Seleziona tutte le risposte corrette`; non pubblica il numero atteso né i flag di correttezza prima dell'esito.

Il correttore puro assegna un criterio per opzione corretta e soddisfa `max(0, corrette selezionate − errate selezionate)` criteri, senza eccezioni per la selezione totale. Due corrette e un'errata selezionate tutte danno `partial`, due corrette e due errate danno `fail`. La predizione mantiene `g = 0`. Il percorso atomico E05 conserva criteri, dettaglio delle selezioni errate e versione del correttore; dopo l'esito snapshot e SSE espongono `evidence.detail` e la soluzione completa, mostrata nel browser per ogni opzione.
