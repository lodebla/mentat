---
title: Sviluppo
lastUpdated: 2026-11-12
knowledge:
  - intent
  - observed
  - decision
sources:
  - "package.json | e65eb7c8b155d3aac6ff0a263da628119dbea06f | lines 10-17"
  - "compose.yaml | 0671511cdb28ad0282bc04b67a372c2915af302f | lines 1-64"
  - "vitest.config.ts | 5467a6656b8a7f8abf7850d9ac2ae38bd7444be5 | lines 1-11"
  - "tests/walking-skeleton.test.ts | 04198fbfbf7369ff48c6ae9dec182b5e4fc86cbe | lines 54-113"
  - "tests/e2e/project-creation.spec.ts | e1abab52f4a08141eb03763055cda89a8d6b34af | lines 1-100"
  - "tests/accounts.test.ts | 389967db82be8b80ab637b2e6420bdf2ad439526"
  - "packages/testing/src/index.ts | 807f34c23d0f1c30fca71ccbb0b11c1512d0ed88 | lines 17-153"
  - "apps/cli/src/index.ts | d8630ba1f1034938461b82f59b6ace34c842d5de | lines 97-205"
  - "apps/web/src/lib/config.ts | b3a02765609be9e3c2cd6b1aeb19128701d75982 | lines 1-72"
  - "apps/web/src/lib/auth.ts | 6f575002d0b7c33a00d25158834a32da77d56d77"
  - "apps/web/src/lib/email.ts | cb3d6c27b6e1eb73fa6989930614cd9560e4321f"
  - "apps/web/app/api/auth/config/route.ts | 8894d1cd3eb5c70ceb2c4ac519bf1f965a24d0c6"
  - "apps/web/app/api/auth/bootstrap/route.ts | 0c21de1bf81ba3e3a253ca73a928eb4d226d3ce1"
  - "apps/web/app/api/auth/login/route.ts | ff10e4651a028d8504adcb8a2b1201c520592970"
  - "apps/web/app/api/auth/register/route.ts | 6298d2cc86054810f195ef8883c0da1951e064b7"
  - "apps/web/app/api/auth/verify-email/route.ts | 89ca04bead976b9b6499d9d4ad6664eb37f3b392"
  - "apps/web/app/api/auth/password-reset-requests/route.ts | 7489070ef0a1df8ae6e6173b53ff48972ba85a3f"
  - "apps/web/app/api/auth/password-resets/route.ts | 04f820ecb8ab6f4a8ad37145ddd90e9926b578c0"
  - "apps/web/app/api/admin/accounts/route.ts | ee685c50c804134dc6cc110f7d9c4e4260b6deca"
  - "apps/web/app/admin/page.tsx | 372ed731d473c7128ffd7df9605b068275ebdcdb"
  - "apps/web/app/bootstrap/page.tsx | ab006d7ad4b8c40a7f0c6ba90830f8e6a401bba5"
  - "apps/web/app/register/page.tsx | 6d6a1b514bd4a57b77a47b48cecd5ef6f185d047"
  - "apps/web/app/page.tsx | e710a41b5ecc6968d7400555cba2dbca0575cfb5"
  - "apps/web/app/telemetry/page.tsx | af663a6e40993b779de75a79964fccc868ca6cbb"
  - "apps/web/app/telemetry-settings.tsx | 630b39960ef0a9cbf4987342e754247eac74085f"
  - "apps/web/app/api/telemetry/preferences/route.ts | a4a39399ba925267cc35cbcacdbc16b917bacdc8"
  - "apps/web/src/lib/telemetry.ts | 4b87fa08f534941331336ec45a9362bdc01ea592"
  - "apps/web/src/lib/runtime.ts | 2f2ed2d1d4d2a7851d7740f3ed4b958e2f3981dc"
  - "packages/db/src/schema.ts | a8706e7ccb77bff7c33fce36ff1855b538ded677 | lines 15-99"
  - "packages/db/migrations/0003_accounts_telemetry.sql | fea71042d64ffb4f98ae10a8e335d5121761671e"
  - "packages/contract/src/index.ts | d3fa59b0a5172d972d2c5d01de61f4a73143f744"
  - "packages/sdk/src/index.ts | e2f5d363dabcdf9177bab2724e9275b3ac9abf4c"
  - "packages/db/migrations/0002_accounts_auth.sql | 7db1d0278b4031efb5f32bae444809b77ba919c7 | lines 1-24"
---

# Sviluppo

## Avvio locale

Requisiti: Node.js 24+, pnpm 10, Docker Compose. Avviare l’intero stack (Postgres, migrazioni, app Node e worker) con:

```sh
docker compose up --build
```

Aprire `http://localhost:3000/bootstrap`. In modalità self-hosted (default), il primo account richiede un codice monouso creato dall’operatore:

```sh
docker compose exec -T app pnpm mentat bootstrap-token
```

Il codice scade dopo 15 minuti e si usa una volta; dopo il primo account il bootstrap è chiuso. Il primo account è amministratore e learner, e da `/admin` crea gli altri account. Email e password sono sempre obbligatorie; `MENTAT_ALLOW_USERNAMES=true` abilita nel solo self-hosted lo username come identificativo alternativo di login.

Senza SMTP (default self-hosted), l’accesso con password funziona ma l’email resta non verificata; la pagina di login indica il recupero via host:

```sh
docker compose exec -T app pnpm mentat reset-password --email learner@example.test
```

Il comando sostituisce la password, invalida le sessioni esistenti e stampa la nuova password nel terminale: comunicarla al learner tramite un canale privato. Non inserire credenziali in log condivisi o ticket.

Per abilitare verifica e recupero email, configurare `MENTAT_SMTP_URL`, `MENTAT_SMTP_FROM` e `MENTAT_PUBLIC_URL` nell’ambiente Compose. URL e mittente SMTP devono essere configurati insieme e l’URL pubblico deve essere raggiungibile dal browser del destinatario. Bootstrap, account creati dall’amministratore e registrazione managed richiedono verifica prima del login; i link di verifica/reset sono monouso e scadono dopo 30 minuti. In `MENTAT_DEPLOYMENT_MODE=managed` SMTP e URL pubblico sono obbligatori, la registrazione è aperta e bootstrap/creazione del token iniziale sono disabilitati. Gli invii di registrazione e reset non rivelano se un’email è registrata.

### Account di prova e telemetria

Bootstrap, registrazione managed e creazione amministrativa raccolgono soltanto l’anno di nascita. La registrazione managed rifiuta chi non ha ancora compiuto 14 anni; Qualità e Contenuti non sono attivabili fino al 31 dicembre dell’anno in cui si compiono 18 anni. Da `/admin` l’amministratore può fissare `Account di prova` alla creazione: resta un normale learner con login, proprietà e accessi applicativi ordinari, ma la classificazione è immutabile e ne esclude i dati da Qualità, Contenuti e metriche. Non esistono token personali QA, endpoint di test o accessi diretti al worker; la preparazione ripetibile per CI usa il comando self-hosted:

```sh
docker compose exec -T app pnpm mentat create-test-account --email qa@example.test --password <password> --birth-year 1995 [--json]
```

Il comando riusa un account di prova esistente solo se anno e password corrispondono; rifiuta di convertire un account reale. Fornire una password dedicata tramite il canale di segreti usato per i test: CLI e argomenti di processo non sostituiscono la gestione sicura delle credenziali.

Prima dell’accesso alla home browser, admin e learner devono completare una scelta per i livelli di telemetria. Diagnostica e Qualità partono attive con opt-out, Contenuti parte disattivo; l’autorizzazione effettiva combina la scelta dell’istanza self-hosted con quella dell’account, mentre managed usa la scelta dell’account. Minorenni e account di prova non possono attivare Qualità o Contenuti; una revoca blocca subito nuovi invii. `/telemetry` mostra finalità, versione e destinazione configurata. In assenza di `MENTAT_TELEMETRY_DESTINATION` mostra che non è configurata alcuna destinazione e che non si inviano dati; la pipeline di raccolta non è implementata in questo MVP. Simulazioni e vista tester appartengono a Iterazione continua.

Per cambiare la porta host: `MENTAT_PORT=3417 docker compose up --build`; Compose conserva account, progetti e lavori nel volume Postgres. `docker compose down` conserva il volume; `docker compose down -v` lo elimina.

I confini amministrativi sono applicativi: l’amministratore non ha viste applicative sui progetti e sui contenuti degli altri learner. Chi controlla host o database può leggere tutti i dati di Postgres; l’isolamento non è una barriera contro l’operatore dell’istanza.

Per sviluppare l’interfaccia fuori da Compose, installare le dipendenze con `pnpm install --frozen-lockfile`, avviare Postgres e impostare `DATABASE_URL`, applicare le migrazioni con `pnpm db:migrate`, quindi avviare `pnpm dev` e `pnpm --filter @mentat/worker start` in due terminali. Fuori da Compose si usano le stesse variabili di configurazione; il server rifiuta una configurazione managed senza SMTP.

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
