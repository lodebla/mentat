# Comandi della chat

Chi studia scrive `/` e sceglie un’attività. Alcuni comandi restano nel browser, altri chiedono una risposta al Tutor.

## Sub-features

- `comandi-menu`: il menu si apre con `/` e si usa dalla tastiera.
- `comandi-pratica`: `/practice` propone allenamento senza voto o prova valutata.
- `comandi-esempio`: `/example`, `/contrast`, `/challenge` e `/simplify` rispondono sul messaggio scelto.
- `comandi-privati`: `/verify` e `/recall` non inviano nulla al Tutor.

## How to get to it (user POV)

- Nella chat di studio scrivi `/`, oppure usa i pulsanti sotto un messaggio del Tutor.

## Driving it with Playwright

Preconditions: nessuna oltre a quelle comuni.

- **Menu.** `pnpm -s test:e2e H01-tutor-commands.spec.ts`.
- **Allenamento e prova.** `pnpm -s test:e2e H07-practice.spec.ts`. L’allenamento non crea un voto, la prova sì.
- **Pratica da capo a fondo.** `pnpm -s test:e2e NIGHTLY-pratica.spec.ts`. L’allenamento chiesto resta aperto anche se si disattivano quelli proposti; la prova usa una domanda diversa.
- **Allenarsi mentre il Tutor risponde.** `pnpm -s test:e2e A05-waiting-practice.spec.ts`.
- **Verificare una spiegazione.** `pnpm -s test:e2e D16-priorita.spec.ts`. L’attività resta privata.
- **Esempio.** `pnpm -s test:e2e H05-worked-example.spec.ts`. Il pannello mostra un caso diverso da quello dell’esercizio.
- **Attività private.** `pnpm -s test:e2e V01-verifica.spec.ts H09-richiamo.spec.ts`. Nessun messaggio nuovo nel database.

## Gotchas

- Le attività private si perdono ricaricando la pagina: è voluto.
- Durante una prova valutata i comandi che rivelano la soluzione sono disabilitati.
