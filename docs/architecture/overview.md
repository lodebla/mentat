---
title: Panoramica dell'architettura
lastUpdated: 2026-11-12
knowledge:
  - intent
  - decision
  - observed
sources:
  - "learning-harness-mvp-spec.md | 949fb2efea510f58b668a891428b348ec4ae6b50 | lines 2771-2808, 2954-3009"
  - ".scratch/mentat-mvp/specs.md | 13e0b96aca3f1706a2ba5f6c0ae369d506275256"
  - ".scratch/mentat-fondamenta/spec.md | 26adaa02513cfe8bd9b0ae1b01c76a16b0d48384 | lines 306-318"
  - ".scratch/mentat-mvp/issues/16-account-segreti-consensi-cancellazione.md | ea2f722b787b994f7762ba76066a0e546382e66e | lines 119-125"
  - "apps/web/src/lib/config.ts | b3a02765609be9e3c2cd6b1aeb19128701d75982"
  - "apps/web/src/lib/auth.ts | a3cf15a4317d5710a345d5ad496f930e2f9ccdd7"
  - "apps/web/app/api/admin/accounts/route.ts | d81113b64faf362040717738321a1b70342a1131"
  - "apps/web/app/api/projects/[projectId]/route.ts | bb79f0ab4509dcf8c082122b6bf0a33724fd07e1"
  - "apps/web/app/api/projects/[projectId]/events/route.ts | 2de3e97592be7674fdd5ea623f240ee83ae50e56"
  - "tests/accounts.test.ts | 8e8180e438a65187d7ac33daa1a6a612e7028b2e"
---

# Panoramica dell'architettura

Stato: F01 implementa monorepo, il percorso iniziale dei progetti, worker pg-boss e harness; F02 aggiunge account self-hosted/managed, verifica email configurabile e isolamento applicativo. I flussi pedagogici restano architettura prevista; dettagli di avvio e test in [Sviluppo](../development.md).

## Principio

L'LLM è il controller di un ambiente di apprendimento persistente, non il prodotto. Le regole pedagogiche (progresso, sblocchi, coda di review, FSRS, Elo) sono funzioni deterministiche dell'engine; il Tutor sceglie una delle cinque azioni (`ask`, `explain`, `artifact`, `exercise`, `next`) e il codice la valida ed esegue.

## Stack deciso

| Parte | Scelta |
| --- | --- |
| Linguaggio | TypeScript ovunque |
| Agent loop e modelli | pi-agent-core, pi-ai |
| Schemi | TypeBox |
| Web e API | Next.js come server Node in container |
| Database, code, job | Postgres con Drizzle; pg-boss |
| Memoria | `ts-fsrs@6.0.0` (FSRS-7), versione esatta; Node ≥24 |
| Padronanza interna | Elo `elo-v1` |
| Test | Vitest per engine e schemi, Playwright per i flussi |

## Struttura prevista

Monorepo: app `web` (interfaccia, API, loop del Tutor) e `worker` (lavori pg-boss, generatori, controlli); pacchetti `engine` (funzioni pure), `llm`, `db`, `contract` (API pubblica), `sdk`. La CLI `mentat` usa l'API pubblica.

## Ordine di costruzione

Una spec per fase di §16.12, ciascuna in `.scratch/<slug>/spec.md` ([catalogo](../../.scratch/mentat-mvp/specs.md)):

1. Fondamenta
2. Roadmap
3. Esercizi
4. Tutor
5. Repository e allegati
6. Review
7. Iterazione continua

Le dipendenze fra spec sono contratti incrementali, non blocchi sequenziali completi: i fatti per le metriche si registrano dal primo giorno.

## Seam di test

Decisione dell'autore: quattro seam soltanto.

1. **Engine:** funzioni pure con il tempo passato come parametro.
2. **API pubblica:** comandi POST con `commandId`, stream SSE per progetto e snapshot GET, con Postgres e worker reali.
3. **Browser:** pochi flussi Playwright su account di prova, con le simulazioni QA.
4. **CLI `mentat`.**

## Implementazione F01

`apps/web` valida il contratto TypeBox e usa `packages/sdk`; la creazione di un progetto è una ricevuta `accepted`, completata dal worker e confermata da SSE/snapshot. `packages/db` contiene schema Drizzle e migrazioni SQL incrementali. `apps/cli` emette il codice monouso iniziale. I test API ed e2e avviano web e worker reali con database temporanei Postgres.

Sostituti ammessi solo ai confini del sistema: provider controllato al confine di pi-ai, orologio iniettato, origini Git/HTTP e DNS locali di test, cattura di email e push. Nessun seam sul worker e nessun test degli interni.

## Implementazione F02

Gli account hanno ruoli amministratore e learner. Il bootstrap self-hosted richiede un codice monouso e si chiude dopo il primo account; l’amministratore gestisce gli account da una vista che espone solo metadati. Le autorizzazioni per proprietario valgono anche per API e SSE; non danno però protezione dai responsabili dell’host o del database, che possono leggere i dati. Email e password sono sempre richieste; nel self-hosted configurato lo username è un alias di login.

SMTP è facoltativo nel self-hosted e obbligatorio in modalità managed. Quando attivo, verifica dell’email e reset password usano link monouso; senza SMTP il login con password funziona e il recupero self-hosted usa la CLI. Variabili e procedure sono descritte in [Sviluppo](../development.md).
