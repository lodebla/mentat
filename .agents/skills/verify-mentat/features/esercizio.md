# Rispondere a un esercizio

Chi studia risponde a una prova, riceve il voto con il motivo e continua con il Tutor.

## Sub-features

- `esercizio-risposta`: la consegna compare accanto alla chat e la risposta viene salvata.
- `esercizio-voto`: ogni criterio mostra l’esito.
- `esercizio-ritorno`: il Tutor commenta l’esito e riprende i messaggi rimasti in attesa.

## How to get to it (user POV)

- Accetta la prova proposta dal Tutor, oppure scrivi `/practice`, oppure avviala dal pannello del nodo.

## Driving it with Playwright

Preconditions: la spec ammette da sé una domanda nella riserva del nodo.

- **Prova e ritorno.** `pnpm -s test:e2e T09-exercise-return.spec.ts`. Il messaggio scritto prima arriva dopo l’esito.
- **Previsione e fiducia.** `pnpm -s test:e2e T13-locked-prediction.spec.ts`.

## Gotchas

- Il voto è un lavoro del worker: aspetta il fatto sul server, non il testo nella pagina.
- «Non lo so» chiude la prova senza passare dal Reviewer.
