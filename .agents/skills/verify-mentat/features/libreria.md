# Riusare un materiale

Chi studia salva un grafico o una spiegazione del Tutor e lo collega a un obiettivo di un altro progetto.

## Sub-features

- `libreria-salva`: si salva solo la versione confermata, con un titolo da ritrovare.
- `libreria-collega`: un materiale si collega solo a un obiettivo della stessa voce.
- `libreria-ritira`: scollegare ferma le risposte che lo usano. La copia già in chat resta.
- `laboratorio-scelte`: le scelte fatte in un laboratorio precedono la domanda al Tutor e si salvano in Appunti.

## How to get to it (user POV)

- Dal menu del materiale nella chat, «Salva in libreria».
- Dal progetto, apri la libreria e scegli l’obiettivo.

## Driving it with Playwright

Preconditions: nessuna oltre a quelle comuni.

- **Salvare, filtrare, collegare.** `pnpm -s test:e2e LIBRARY.spec.ts`.
- **Scelte del laboratorio.** `pnpm -s test:e2e L02.spec.ts`.
- **Animazioni e tocco.** `pnpm -s test:e2e HTMLLAB.spec.ts`.

Il ritiro durante una risposta è nelle prove `tests/LIBRARY.test.ts` e nel modello `verify-permessi-libreria`.

## Gotchas

- Dopo «La libreria è cambiata», «Riprova» usa i collegamenti attuali.
- Scollegare e ricollegare lo stesso materiale dà un permesso nuovo.
