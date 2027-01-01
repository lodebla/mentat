# Scegliere da dove partire

Chi studia guarda la mappa, può fare un pretest e apre un nodo.

## Sub-features

- `percorso-mappa`: i nodi e le loro dipendenze si leggono e si aprono.
- `percorso-pretest`: poche domande consigliano un punto di partenza, senza obbligo.
- `percorso-bozza`: obiettivi e capacità scritti prima della mappa si ritrovano dopo un ricaricamento, solo nello stesso account.
- `percorso-riserva`: si può entrare in un nodo bloccato, con i prerequisiti nominati.
- `percorso-modifica`: una modifica alla mappa si vede in anteprima prima di approvarla.

## How to get to it (user POV)

- Dal progetto, scheda «Roadmap».
- La proposta di pretest compare al primo ingresso e poi resta nel menu.

## Driving it with Playwright

Preconditions: nessuna oltre a quelle comuni.

- **Pretest.** `pnpm -s test:e2e R09-pretest.spec.ts`. Saltarlo lascia visibili i nodi disponibili.
- **Pretest in due schede.** `pnpm -s test:e2e FIXR9-assessment-events.spec.ts`.
- **Dal pretest allo studio.** `pnpm -s test:e2e R13-four-entries.spec.ts`.
- **Bozza degli obiettivi.** `pnpm -s test:e2e M01-performance-draft.spec.ts M01-project-account.spec.ts`.
- **Ingresso con riserva.** `pnpm -s test:e2e R07-node-access.spec.ts`.
- **Progetto archiviato altrove.** `pnpm -s test:e2e B11-archive-live.spec.ts`.
- **Mappa.** `pnpm -s test:e2e R05-roadmap.spec.ts QAF01-map-fit.spec.ts`.
- **Modifica confermata.** `pnpm -s test:e2e R10-patch-confirm.spec.ts`.

## Gotchas

- «Esercitabile», «accessibile» e «appreso» sono tre stati diversi.
