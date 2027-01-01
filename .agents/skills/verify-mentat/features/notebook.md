# Studiare i propri materiali

Chi studia apre un testo, segna un brano, aggiunge una nota e chiede spiegazioni sul passo scelto.

## Sub-features

- `notebook-leggi`: il testo importato si legge e si cerca.
- `notebook-nota`: una nota resta legata al brano.
- `notebook-chiedi`: il brano va al Tutor come citazione.
- `notebook-coperto`: si spiega il brano a fonte coperta.

## How to get to it (user POV)

- Dal progetto, scheda «Notebook».

## Driving it with Playwright

Preconditions: la spec importa da sé un testo breve.

- **Testi, note e Appunti.** `pnpm -s test:e2e NOTEBOOK.spec.ts`.
- **Spiegare a fonte coperta.** `pnpm -s test:e2e B07-notebook.spec.ts`. La spiegazione resta distinta dalla citazione.

## Gotchas

- Una nuova versione del testo può lasciare segni sulla versione vecchia.
- Una nota in scrittura non deve sparire con un clic su un altro segno.
