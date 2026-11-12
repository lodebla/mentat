---
title: Orientamento del pretest
lastUpdated: 2026-11-12
knowledge:
  - intent
  - decision
  - observed
verified_against_commit: 2c4223b
sources:
  - ".scratch/mentat-roadmap/issues/03-formalizzare-frontiera-e-classificazioni-del-pretest.md | 7abbae6c1c8b9fe4483ea36b142221ceaa0ea498 | lines 11-23"
  - ".scratch/mentat-roadmap/spec.md | 15cbf64bbcbcb83fdc0fd240dd688ee464c597f7 | lines 213-236"
  - "learning-harness-mvp-spec.md | 215ef73151c491ea62ef164552521e9aefff88a2 | lines 326-337"
  - "packages/engine/src/index.ts | 34a2a0b779e7d76d0833c94dbc1380ace8917005 | lines 28-30, 114-115"
  - "packages/engine/src/pretest.ts | ae67386a766f6f7bad112f4886f5e4b21d18b30f | lines 11-29, 77-265"
  - "packages/engine/src/pretest.test.ts | d4e80795bcd8bc2c2d09163c61f26c73055ae01a | lines 17-429"
  - "packages/engine/src/progress.ts | 271992b1eac42ceb18fd973b4b87be238d0cb58f | lines 183-205, 394-504, 721-749"
  - "packages/engine/src/progress.test.ts | 0886d36300e3d9cf382558b1fd9d7b6aa784dd35 | lines 781-892, 996-1117"
---

# Orientamento del pretest

## Selezione della frontiera

`selectPretestConcept` riceve il grafo pedagogico completo e i nodi già orientati. Fra i candidati calcola gli antenati transitivi e i discendenti transitivi ancora non orientati, massimizza il minore dei due conteggi e risolve le parità con l'ID lessicograficamente primo. Restituisce `null` quando tutti i nodi sono già orientati.

## Classificazioni

`classifyPretest` riceve la roadmap e la versione corrente, i nodi interrogati, le osservazioni L2, l'ID di run e l'ora esplicita. Conta solo supporti attivi, sulla revisione corrente e non successivi a un chiarimento. `verified_l2` copre esclusivamente le coppie target/revisione osservate con `pass` validi; non afferma nulla sui target non interrogati. Un `partial` o `fail` diretto rende `needs_check` soltanto il nodo; dati insufficienti o tecnici restano `unassessed`.

Solo `verified_l2` diretto può inferire `presumed_known` sugli antenati che hanno target e non presentano un'osservazione diretta incompatibile. Una prova diretta resta diretta e prevale; un orientamento diretto `unassessed` può coesistere con un'inferenza sostenuta, perché non la contraddice. Ogni risultato conserva origine, scope, istante, risposte e riferimenti ai supporti e alle evidenze.

L'inferenza è un orientamento, non una certificazione: non crea tentativi, evidenze o concessioni `learned`. `calculateLearningState` la usa per il percorso solo se roadmap, revisioni e supporti diretti sono ancora correnti e attivi. La perdita di supporto o una revisione incompatibile la rende inutilizzabile e richiede di ricalcolare la classificazione; `needs_check` e `unassessed` non propagano ignoranza ai discendenti.
