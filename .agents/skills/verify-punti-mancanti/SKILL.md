---
name: verify-punti-mancanti
description: "Verifica con TLA+ che dopo «In parte» Mentat chieda solo i punti mancanti, non riproponga domande già fatte e pretenda un ripasso intero. Usala se tocchi selectProductiveExercise, missingPointsOf, scoreReviewerVerdict, la colonna completes o il ripasso dopo un completamento."
---

# Punti mancanti: niente copie, niente punti persi

**Regole.**

- `NoCopy`: una domanda già risposta non torna come esercizio nuovo.
- `OnlyMissing`: un completamento chiede almeno un punto e mai uno già riconosciuto.
- `Kept`: completare un punto non fa perdere gli altri.
- `Honest`: l’obiettivo è superato se e solo se ci sono tutti i punti che la domanda chiede.
- `WholeReview`: un superamento ottenuto a pezzi deve un ripasso intero.

**Danno.** Chi studia rifarebbe una domanda di cui ha letto la soluzione, ripeterebbe punti già dati, perderebbe un punto mai chiesto oppure risulterebbe preparato senza una prova intera.

## Esegui

Dalla radice di Mentat, dopo `pnpm install --frozen-lockfile`. La CI esegue lo stesso comando a ogni push:

```sh
pnpm verify:models verify-punti-mancanti
```

- `VERIFICA NON CONFERMATA`: un file coperto è cambiato. Non è un verdetto sul prodotto.
- `VIOLAZIONE`: la traccia è una sequenza di prove. Riproducila in `tests/MISS-missing-points.test.ts`. Se è possibile è un difetto, altrimenti correggi il modello.
- `NON SCOPERTO`: una variante di `models.json`, senza una protezione del codice, non viola più la regola.

## Cosa copre

| Modello | Codice |
| --- | --- |
| `New` | `selectProductiveExercise`: `spentItemIds` esclude ogni domanda risposta. |
| `Complete`, `Missing` | `pointsToComplete`, regola `completes_missing_points`. |
| `asked`, `Grade` | `scoreReviewerVerdict`: un criterio con `request: null` non conta. |
| `Answer` in un completamento | `scoreReviewerVerdict` con `keptCriterionIds`. |
| `owes`, `Review` | `projectCandidates`: ripasso intero finché non arriva un superamento non ottenuto a pezzi. |

Due domande, tre punti possibili, almeno due chiesti, in ogni ordine di risposte.

Fuori dal modello: il giudizio del Reviewer (chi decide che un punto non è chiesto), la somiglianza fra due domande diverse, la durata dei tre giorni, contestazioni, richieste di un’altra difficoltà, pretest e blocco dopo due errori. Contestazione e durata sono in `tests/MISS-missing-points.test.ts`.

## Se cambia il codice

1. Confronta i file di `covered.sha256` con la tabella.
2. Aggiorna le azioni dal codice. Non allentare una regola.
3. Solo dopo il confronto: `pnpm verify:models --confirm verify-punti-mancanti`.
