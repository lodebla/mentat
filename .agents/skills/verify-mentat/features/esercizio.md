# Rispondere a un esercizio

Chi studia risponde a una prova, riceve il voto con il motivo e continua con il Tutor.

## Sub-features

- `esercizio-risposta`: la consegna compare accanto alla chat e la risposta viene salvata.
- `esercizio-voto`: ogni criterio mostra l’esito.
- `esercizio-giudizio`: una sola domanda facoltativa per prova, il punteggio previsto oppure la difficoltà.
- `esercizio-contestazione`: il voto contestato esce dalle stime, il Tutor spiega e chi studia può richiedere la spiegazione.
- `esercizio-completamento`: dopo «In parte» la prova successiva chiede solo il punto che manca e conserva gli altri.
- `esercizio-errore`: dopo un errore il Tutor propone un esempio e una domanda, senza una risposta già pronta.
- `esercizio-ritorno`: il Tutor commenta l’esito e riprende i messaggi rimasti in attesa.

## How to get to it (user POV)

- Accetta la prova proposta dal Tutor, oppure scrivi `/practice`, oppure avviala dal pannello del nodo.

## Driving it with Playwright

Preconditions: la spec ammette da sé una domanda nella riserva del nodo.

- **Prova e ritorno.** `pnpm -s test:e2e T09-exercise-return.spec.ts`. Il messaggio scritto prima arriva dopo l’esito.
- **Giudizio.** `pnpm -s test:e2e D09-sampling.spec.ts`. L’ordine è difficoltà, stima, stima, difficoltà.
- **Contestazione.** `pnpm -s test:e2e E16-contest.spec.ts`. Modello delle due chiamate: skill `verify-risposta-contestazione`.
- **Completamento.** `pnpm -s test:e2e MISS-missing-points.spec.ts`. Modello delle regole: skill `verify-punti-mancanti`.
- **Errore.** `pnpm -s test:e2e D01-error-check.spec.ts`.
- **Previsione e fiducia.** `pnpm -s test:e2e T13-locked-prediction.spec.ts`.

## Gotchas

- Il voto è un lavoro del worker: aspetta il fatto sul server, non il testo nella pagina.
- «Non lo so» chiude la prova senza passare dal Reviewer.
