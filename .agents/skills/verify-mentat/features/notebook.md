# Studiare i propri materiali

Chi studia apre un testo, segna un brano, aggiunge una nota e chiede spiegazioni sul passo scelto.

## Sub-features

- `notebook-leggi`: il testo importato si legge e si cerca.
- `notebook-nota`: una nota resta legata al brano.
- `notebook-chiedi`: il brano va al Tutor come citazione.
- `notebook-coperto`: si spiega il brano a fonte coperta.
- `notebook-figure`: le figure della pagina cercata arrivano al Tutor, mai in un altro progetto.
- `notebook-segni`: un segno ambiguo si ricollega solo dove dice la persona.
- `notebook-lezione`: una lezione breve segue i brani scelti e la rilettura non vale come tentativo.
- `notebook-web`: la ricerca sul web parte solo con le parole approvate.

## How to get to it (user POV)

- Dal progetto, scheda «Notebook».

## Driving it with Playwright

Preconditions: la spec importa da sé un testo breve.

- **Testi, note e Appunti.** `pnpm -s test:e2e NOTEBOOK.spec.ts`.
- **Spiegare a fonte coperta.** `pnpm -s test:e2e B07-notebook.spec.ts`. La spiegazione resta distinta dalla citazione.
- **Figure delle fonti.** `pnpm -s test:e2e N01.spec.ts`. La lettura di una scansione richiede Tesseract con `ita` e `eng`.
- **Segni ripetuti e ritorno al messaggio.** `pnpm -s test:e2e N02.spec.ts N03.spec.ts`.
- **Richiamo e rilettura.** `pnpm -s test:e2e N04.spec.ts`. Una spiegazione non risponde alla prova aperta.
- **Bozza e figure degli Appunti.** `pnpm -s test:e2e N05.spec.ts`. Due schede non si scambiano la figura 1.
- **Note e risultati del Tutor.** `pnpm -s test:e2e N06.spec.ts`.
- **Lezione sui brani.** `pnpm -s test:e2e D17-lezione.spec.ts D17-telefono.spec.ts D17-autonoma.spec.ts D17-riallineamento.spec.ts`.
- **Ricerca sul web.** `pnpm -s test:e2e W01.spec.ts WEBSEARCH.spec.ts`.

## Gotchas

- Una nuova versione del testo può lasciare segni sulla versione vecchia.
- Una nota in scrittura non deve sparire con un clic su un altro segno.
