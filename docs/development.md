---
title: Sviluppo
lastUpdated: 2026-11-12
knowledge:
  - intent
  - observed
  - decision
sources:
  - "package.json | e65eb7c8b155d3aac6ff0a263da628119dbea06f | lines 10-17"
  - "compose.yaml | a181e4b7eb00963f98fe542b0b4ede152ad766d0 | lines 1-59"
  - "vitest.config.ts | 5467a6656b8a7f8abf7850d9ac2ae38bd7444be5 | lines 1-11"
  - "tests/walking-skeleton.test.ts | a0e97c6bcc5217a75f66b885456e95e95928fbef | lines 45-100"
  - "tests/e2e/project-creation.spec.ts | e0df718001c9efa89a3b7fcbd1dfd7b922b72f67 | lines 1-78"
  - "packages/testing/src/index.ts | b758f332ea49da7948f64cfba2da6d5398079b24 | lines 39-204"
  - "apps/cli/src/index.ts | c0d7e6ab7ed30d6364e1e5023392b98c557b2a03 | lines 1-53"
---

# Sviluppo

## Avvio locale

Requisiti: Node.js 24+, pnpm 10, Docker Compose. Avviare l’intero stack (Postgres, migrazioni, app Node e worker) con:

```sh
docker compose up --build
```

Aprire `http://localhost:3000/bootstrap`. Nel self-hosted il primo account richiede il codice monouso creato dall’operatore:

```sh
docker compose exec -T app pnpm mentat bootstrap-token
```

Il codice scade dopo 15 minuti e si usa una volta; bootstrap accetta email e password e crea una sessione `HttpOnly`, `Secure`, `SameSite=Strict`. Dopo il primo account, la registrazione è chiusa. Per cambiare la porta host: `MENTAT_PORT=3417 docker compose up --build`; Compose conserva account, progetti e lavori nel volume Postgres. `docker compose down` conserva il volume; `docker compose down -v` lo elimina.

Per sviluppare l’interfaccia fuori da Compose, installare le dipendenze con `pnpm install --frozen-lockfile`, avviare Postgres e impostare `DATABASE_URL`, applicare le migrazioni con `pnpm db:migrate`, quindi avviare `pnpm dev` e `pnpm --filter @mentat/worker start` in due terminali.

## Comandi e seam di test

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm test:e2e
```

- `pnpm test` usa Vitest: funzioni pure dell’engine e percorso API/CLI attraverso HTTP reale, Postgres reale e worker pg-boss reale.
- `pnpm test:e2e` avvia app e worker reali e prova il flusso browser con Playwright. Installare Chromium prima del primo avvio con `pnpm exec playwright install chromium` (CI usa `--with-deps`).
- `@mentat/testing` offre lo stesso harness per API, CLI e Playwright. Richiede `MENTAT_TEST_DATABASE_URL`, una URL amministrativa Postgres (ad esempio `postgres://postgres:postgres@127.0.0.1:5432/postgres`). Ogni harness crea un database PostgreSQL univoco (PID del processo e UUID), applica le migrazioni e lo elimina alla chiusura; non usa mai il database amministrativo per i test. Porte assegnate da `0` e directory Next distinte isolano processi paralleli sulla stessa sandbox.
- Il clock di test si passa a `createTestEnvironment({ clock })`; il valore viene fissato per i processi web, worker e CLI. In produzione viene usato l’orologio di sistema.
- Un test CLI standalone usa `createTestEnvironment({ startWeb: false, startWorker: false })` e `environment.runCli(...)`. Il test API usa il client SDK e cookie di sessione, non query private al database.

## Estendere il contratto pubblico

1. Aggiungere tipi e schemi TypeBox in `packages/contract/src`; includere campi, stati ed eventi nel contratto tipizzato e rifiutare proprietà inattese.
2. Aggiungere il metodo in `packages/sdk/src`. La vista browser e le CLI che inviano comandi pubblici usano lo stesso client e gli schemi condivisi; `mentat bootstrap-token` resta un comando operatore locale e non offre un percorso anonimo alternativo.
3. Implementare il route handler Next in `apps/web/app/api`; autenticare la sessione, controllare la proprietà e persistere comando, ricevuta, fatto e sequenza nella stessa transazione.
4. La vista browser in `apps/web/app` applica gli oggetti solo da snapshot o eventi SSE. Dare ai controlli un nome accessibile e mostrare gli stati in parole; non trattare la ricevuta `accepted` come completamento.
5. Aggiungere verifiche al seam API pubblica (Postgres e worker reali) e al flusso Playwright se cambia la vista. Non testare query o gestori interni.

## Aggiungere un lavoro worker

Registrare nel comando uno stato di lavoro persistente e la sua identità prima dell’invio. Aggiungere il nome di coda e il dispatcher in `apps/web/src/lib/runtime.ts`, quindi il gestore idempotente in `apps/worker/src/main.ts`. Il gestore registra avvio, tentativi, esito e sequenza nella stessa transazione che conferma il fatto; una riconsegna non deve ripetere effetti già committati. L’app accoda anche i lavori accettati non ancora inviati dopo un riavvio. Verificare l’intero percorso dal comando API, non invocare il worker direttamente nel test.

## Aggiungere una migrazione

Aggiornare lo schema Drizzle in `packages/db/src/schema.ts` e aggiungere una migrazione SQL incrementale con prefisso numerico in `packages/db/migrations/`. Le migrazioni vengono applicate in ordine sotto advisory lock e registrate in `mentat_schema_migrations`; sono atomiche e non vanno riscritte dopo l’uso. Verificare `pnpm db:migrate` su un database temporaneo creato dal harness e includere la migrazione nei test API. Compose applica le migrazioni prima di avviare app e worker.
