---
title: Orientamento del pretest
lastUpdated: 2026-12-08
knowledge:
  - intent
  - decision
  - observed
verified_against_commit: 2c4223b
sources:
  - ".scratch/mentat-roadmap/issues/03-formalizzare-frontiera-e-classificazioni-del-pretest.md | 7abbae6c1c8b9fe4483ea36b142221ceaa0ea498 | lines 11-23"
  - ".scratch/mentat-roadmap/spec.md | 15cbf64bbcbcb83fdc0fd240dd688ee464c597f7 | lines 213-236"
  - "learning-harness-mvp-spec.md | 215ef73151c491ea62ef164552521e9aefff88a2 | lines 326-337"
  - "packages/engine/src/index.ts | 3eaba9ecbe0b2e5a86ed8ccdcecec85ad56d07dc | lines 28-30, 129-130"
  - "packages/engine/src/pretest.ts | 58b5d605da393bc7fab69d6a61119377abff6bee | lines 11-29, 77-286"
  - "packages/engine/src/pretest.test.ts | 9ae88893690c533bf71cfb466882b5ec38d6ea8b | lines 5-481"
  - "packages/engine/src/selection.ts | a3c7af5367c9485871fb35691675da2bad74a8fb | lines 35-64, 85-97, 315-317"
  - "packages/db/src/assessment-runs.ts | 4465028957afc2bb501688943c07e608d6cec5f9 | lines 67-95, 155-167, 208-245, 316-330"
  - "packages/db/src/exercise-administration.ts | 9c557874a5bee4705ebd9b4540a6f84c4d0b2d9d | lines 126-136, 172-179"
  - "packages/db/src/exercise-preparations.ts | 82b6419cf846224ce9e6e63893c673fc9e1f6ab3 | lines 5-28, 44-76"
  - "packages/db/migrations/0090_PRETEST_preparation_max_duration.sql | d51516d6c81ba74a0030c19057979db3cdf39327 | lines 1-4"
  - "apps/worker/src/exercise-preparation.ts | c7f1bca6f1aa43e492fa1a78c3c27720c49162d9 | lines 20-39, 259-291"
  - "packages/engine/src/progress.ts | 271992b1eac42ceb18fd973b4b87be238d0cb58f | lines 183-205, 394-504, 721-749"
  - "packages/engine/src/progress.test.ts | 0886d36300e3d9cf382558b1fd9d7b6aa784dd35 | lines 781-892, 996-1117"
---

# Orientamento del pretest

## Selezione della frontiera

Il pretest parte dalle fondamenta e sale solo sulle risposte corrette. `selectPretestConcept` riceve il grafo pedagogico completo, i nodi già orientati e i target superati nel run (solo esiti `pass` già valutati). Sono candidati i nodi non orientati i cui prerequisiti diretti sono tutti superati, cioè con ogni target risposto `pass` nel run; un prerequisito senza target conta come superato se lo sono i suoi prerequisiti. Le radici sono sempre candidate. Vince il candidato con meno antenati transitivi, poi il primo nell'ordine della roadmap. Restituisce `null` quando nessun nodo è candidato: il run si conclude come `exhausted`.

Un `partial`, un `fail`, un «Non lo so» o un guasto tecnico su un prerequisito ferma la salita: i suoi discendenti non vengono chiesti. Dentro un nodo i target seguono l'ordine per ID e il nodo corrente si completa prima di sceglierne un altro. La domanda successiva si sceglie solo dopo la valutazione della precedente: `advance` e la chiusura dopo la valutazione non procedono finché una prova del run attende risposta o valutazione (`pending`). Un pretest che si conclude da solo (`exhausted` o `limit`) tiene l'ultima domanda in `currentExerciseId`: il pannello ne mostra l'esito prima del riepilogo. Un pretest interrotto non la tiene.

## Domande facili e brevi

Le domande restano L2. Una prova del pretest (un run che non è un test-out) chiede la fascia `easy` quando il target non ha prove valide (regola `initial_easy_pretest`) e accetta solo item con `estimatedDurationSeconds` entro `PRETEST_MAX_DURATION_SECONDS` (120 s). Senza un item adatto il pretest attende una preparazione: la richiesta registra il limite in `exercise_preparations.max_duration_seconds` e si unisce solo a una preparazione in corso con un limite non superiore. Il generatore riceve `maxDurationSeconds` e scrive una sola domanda breve, senza parti numerate o multiple; il worker rifiuta bozza o item finale stimati oltre il limite. Il pool resta condiviso.

## Classificazioni

`classifyPretest` riceve la roadmap e la versione corrente, i nodi interrogati, le osservazioni L2, l'ID di run e l'ora esplicita. Conta solo supporti attivi, sulla revisione corrente e non successivi a un chiarimento. `verified_l2` copre esclusivamente le coppie target/revisione osservate con `pass` validi; non afferma nulla sui target non interrogati. Un `partial` o `fail` diretto rende `needs_check` soltanto il nodo; dati insufficienti o tecnici restano `unassessed`.

Solo `verified_l2` diretto può inferire `presumed_known` sugli antenati che hanno target e non presentano un'osservazione diretta incompatibile. Una prova diretta resta diretta e prevale; un orientamento diretto `unassessed` può coesistere con un'inferenza sostenuta, perché non la contraddice. Ogni risultato conserva origine, scope, istante, risposte e riferimenti ai supporti e alle evidenze.

L'inferenza è un orientamento, non una certificazione: non crea tentativi, evidenze o concessioni `learned`. `calculateLearningState` la usa per il percorso solo se roadmap, revisioni e supporti diretti sono ancora correnti e attivi. La perdita di supporto o una revisione incompatibile la rende inutilizzabile e richiede di ricalcolare la classificazione; `needs_check` e `unassessed` non propagano ignoranza ai discendenti.
