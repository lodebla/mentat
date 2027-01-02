---
name: verify-riserva-prove
description: "Verifica con TLA+ che allenamenti senza voto e prove valutate non usino la stessa domanda in Mentat. Usala se tocchi waiting-practice, selectQuestion, practice_only_items, assessment_pool, practiceConflict, la scelta di una prova o il blocco del progetto."
---

# Allenamenti e prove: due usi che non si mescolano

**Regole.**
- `SolutionNeverGraded`: chi ha visto la soluzione in un allenamento non ritrova la stessa domanda in una prova valutata, né il contrario.
- `LastGradedKept`: un allenamento non consuma l’ultima domanda ancora adatta a una prova.
- `NeverBoth`: la stessa domanda non è insieme allenamento aperto e prova aperta, neppure in due chat.

**Danno.** Un voto su una domanda già risolta non misura ciò che la persona sa. Senza riserva la prova successiva deve aspettare una nuova preparazione.

## Esegui

Dalla radice di Mentat, dopo `pnpm install --frozen-lockfile`. La CI esegue lo stesso comando a ogni push:

```sh
pnpm verify:models verify-riserva-prove
```

- `VERIFICA NON CONFERMATA`: un file coperto è cambiato. Non è un verdetto sul prodotto.
- `VIOLAZIONE`: leggi la traccia e riproduci la sequenza con due `MentatClient`. Se il codice la rende impossibile, correggi il modello e spiega la differenza. Se è possibile, è un difetto del prodotto.
- `NON SCOPERTO`: una variante di `models.json`, senza una protezione del codice, non viola più la regola.

## Cosa copre

| Modello | Codice |
| --- | --- |
| `Begin`, `Commit`, `Rollback`, `lock` | `packages/db/src/assessment.ts` `runCommand`: blocco `FOR UPDATE` del progetto prima della lettura, fino al commit. |
| `Gradable` | `packages/db/migrations/0149_ADAPTIVE_practice_scope.sql` `assessment_pool`, meno le domande già in `exercise_administrations`. |
| `Reserved`, `Trainable` | `packages/db/src/waiting-practice.ts` `selectQuestion`: `reserved` prende la prima domanda valutabile dell’obiettivo; sono escluse le domande già usate in una prova e quelle aperte in un’altra chat. |
| `Open`, `Answer`, `Skip` | `changeWaitingPractice`: un allenamento scelto per un obiettivo (`targeted`) entra subito in `practice_only_items`, uno proposto durante l’attesa solo alla risposta. Una domanda saltata non ha mostrato la soluzione e resta valutabile. |
| `trial[chat] = 0` in `Open` e `Answer` | `packages/db/src/practice-anchor.ts` `trialBlocks`. |
| `~question[chat].targeted` in `Start` | `packages/db/src/practice-visibility.ts` `practiceConflict`. |
| `Start` | `packages/db/src/exercise-administration.ts` `decideAdministration`: una domanda fuori da `assessment_pool` è trattata come ritirata. |
| `Prepare` | `apps/worker/src/exercise-preparation.ts`: l’ammissione avviene sotto il blocco del progetto. |

Un obiettivo, fino a tre domande distinte, due chat e due schede che agiscono in qualunque ordine. Una domanda del modello è un **materiale**: copie con identificativi o ordine delle scelte diversi coincidono per `practice_material`.

Fuori dal modello: livelli diversi, ritiro di una domanda, cambio di revisione dell’obiettivo, domande già viste in una prova e riproposte in un ripasso o per completare una risposta «In parte», `practice_material` stesso (il confronto dei testi), contenuto delle domande.

## Se cambia il codice

1. Confronta i file indicati con la tabella. Cerca anche nuovi punti che scrivono `waiting_practices`, `practice_only_items` o `exercise_administrations`.
2. Aggiorna le azioni dal codice. Non allentare le regole per ottenere un verde.
3. Solo dopo il confronto: `pnpm verify:models --confirm verify-riserva-prove`.
