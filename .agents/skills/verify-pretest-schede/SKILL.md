---
name: verify-pretest-schede
description: "Verifica con TLA+ che una scheda non aggiornata non agisca su un altro pretest in Mentat. Usala se tocchi choose_pretest, stop_pretest, restartAfter, afterExerciseId, assessment_runs o i pulsanti del pretest."
---

# Pretest: un clic vale per ciò che la scheda mostra

**Regola.** `ActsOnSeen`: «Inizia», «Rifai», «Prossima domanda» e «Interrompi» hanno effetto solo sulla scelta, sul tentativo e sulla domanda che la scheda mostrava.
**Danno.** Una scheda lasciata aperta potrebbe interrompere un pretest nuovo, saltare una domanda mai vista o far ripartire due volte lo stesso pretest.

## Esegui

Dalla radice di Mentat, dopo `pnpm install --frozen-lockfile`. La CI esegue lo stesso comando a ogni push:

```sh
pnpm verify:models verify-pretest-schede
```

- `VERIFICA NON CONFERMATA`: il file coperto è cambiato. Non è un verdetto sul prodotto.
- `VIOLAZIONE`: la traccia è una sequenza di due schede. Riproducila con due `MentatClient`. Se è possibile è un difetto, altrimenti correggi il modello.
- `NON SCOPERTO`: una variante di `models.json`, senza una protezione del codice, non viola più la regola.

## Cosa copre

| Modello | Codice in `packages/db/src/assessment-runs.ts` |
| --- | --- |
| `Skip`, `Start`, `Before` | `choosePretest`: `restartAfter` è il predecessore che la scheda mostrava, cioè l’ultimo tentativo oppure `skip`. |
| `Ask` | `choosePretest` con `next`, `advance`: `runId` e `afterExerciseId` uguali allo stato corrente, nessuna domanda aperta. |
| `Stop` | `stopPretest`: `runId` uguale al tentativo in corso. |
| `Evaluate` | `settleAssessmentRun`: dopo l’ultima domanda il tentativo si conclude da sé. |
| Un comando per volta | `runCommand` e `runningRun`, con il blocco del progetto. |

Due schede, fino a tre tentativi con tre domande ciascuno, in ogni ordine. `asked` identifica l’ultima domanda comparsa.

Fuori dal modello: preparazione lenta di una domanda, «Spiegami di nuovo questo», verifica di un nodo (`test_out`), ripetizione dello stesso comando (la stessa ricevuta), contenuto delle domande. Il rifiuto mentre un allenamento o una prova sono aperti è in `runStartConflict` e non cambia la regola.

## Se cambia il codice

1. Confronta `assessment-runs.ts` con la tabella e cerca nuovi comandi che scrivono `assessment_runs` o `project_pretest_offers`.
2. Aggiorna le azioni dal codice. Non allentare la regola.
3. Solo dopo il confronto: `pnpm verify:models --confirm verify-pretest-schede`.
