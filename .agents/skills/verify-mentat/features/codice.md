# Provare il codice

Chi studia apre un esercizio di codice, lo modifica e lo esegue nel browser. Il Tutor riceve solo ciò che la persona decide di inviare.

## Sub-features

- `codice-prova`: il codice gira nel browser e i test sono isolati.
- `codice-tappe`: una tappa raggiunta resta legata al codice che l’ha superata.
- `codice-domanda`: la domanda al Tutor parte dalla selezione originale e ha un’anteprima.
- `codice-conflitto`: un tentativo salvato in un’altra scheda non viene sovrascritto.

## How to get to it (user POV)

- Apri l’esercizio di codice proposto dal Tutor nella chat di studio.

## Driving it with Playwright

Preconditions: nessuna oltre a quelle comuni.

- **Copia privata ed esecuzione.** `pnpm -s test:e2e CODELAB.spec.ts`. Niente arriva al Tutor prima dell’invio.
- **Due schede.** `pnpm -s test:e2e C01.spec.ts`.
- **Tappe.** `pnpm -s test:e2e C02.spec.ts`. Modificare il codice toglie la tappa dall’esito attuale.
- **Domanda su una selezione.** `pnpm -s test:e2e C03.spec.ts`.

## Gotchas

- L’esito dei test appartiene al codice eseguito: dopo una modifica va rieseguito.
