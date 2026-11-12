---
title: Sviluppo
lastUpdated: 2026-11-15
knowledge:
  - intent
  - observed
  - decision
sources:
  - "package.json | 7c460f60009d3a9dee2e7f104ace7972e72f70e707a80b7b966a32b064e43be1 | lines 10-17"
  - "compose.yaml | 1859fb47bc684da04b30dc287a38ca0c34eddd11eabbd62c3d8b6f37931c4656 | lines 1-64"
  - "vitest.config.ts | e0b7db62f584c4a879f052b993e4d8b877a382f14886e436fb847743d76eec8a | lines 1-11"
  - "tests/walking-skeleton.test.ts | 1f8227a86642c16202c8571494f748c0072835c383d7f7acfd18770325490f6c | lines 54-113"
  - "tests/e2e/project-creation.spec.ts | 39c74873f06dbb2c002372f15441211952487e700d6f0c8844ecc60b61287108 | lines 1-100"
  - "tests/accounts.test.ts | dd3bd9211fec19aa0ba661fb68a97f2d8fe5c47c2e00440af6309ca0fd220d72"
  - "packages/testing/src/index.ts | 44fa521e7753d2718f028a06895108a7a36a5d9ed9aa61931260eadefa6c19c8 | lines 17-153"
  - "apps/cli/src/index.ts | 374d01a3a7f809493055d7e4456481898cf700cac0e3d1fd68981f61674554bd | lines 97-205"
  - "apps/web/src/lib/config.ts | ff63074dd2e735544121f43df3918e7f293a06641a4b302d73e533983bc071aa | lines 1-72"
  - "apps/web/src/lib/auth.ts | 275551a65dbfe5ec85b0332fc869871e1582c1d6149729db9f1aee6b276a51b3"
  - "apps/web/src/lib/email.ts | 4d9e2e596b24b95cf657ee08f4c29eb2a7c4ea3902fe11e4fbcf667923a1896f"
  - "apps/web/app/api/auth/config/route.ts | a0957f02d42e8b59200ad5df6a3fc0fc7074a88c79a25ede1299ae6519634ea7"
  - "apps/web/app/api/auth/bootstrap/route.ts | 200b036f065644b8cc7cc18035ae0daa08325cfc1ec505fe3f1d7e88e43e635e"
  - "apps/web/app/api/auth/login/route.ts | 6301dcdb122a3feaed738dcc0d4c9283078981e7a89c454d58af3c98f795c78d"
  - "apps/web/app/api/auth/register/route.ts | 7adfed7e698f7937450b605ee774ca9a10f2747dc1822a5686c5260f55ebf100"
  - "apps/web/app/api/auth/verify-email/route.ts | a3951454dd2e271abca7f64dd556e8c9d0230a87168ece89659e524ca1237112"
  - "apps/web/app/api/auth/password-reset-requests/route.ts | a4e4ebbd568da15e65d11db682ddbd77d56208962598cc9c753a097e248cfe4d"
  - "apps/web/app/api/auth/password-resets/route.ts | b2aafba59e6f9203ff0c341cf14d978e133593dd1445e9a70c0d7d9fd86b0a0b"
  - "apps/web/app/api/admin/accounts/route.ts | c443c77ce154668407610271d5037a94e304e72953012720b4fc2e0677e4b009"
  - "apps/web/app/admin/page.tsx | 5b5f38cceb575778b31f2d769490fb5b97c2d7611cc1ed1419c3c7a872d2cc37"
  - "apps/web/app/bootstrap/page.tsx | dad411489a0503112e01a5da260f1a5e1375cb1f59308333170c135485adbd68"
  - "apps/web/app/register/page.tsx | 06bf9f5188f635e846654b2b44e584d8d45793a9ed232aebe85d95adeec331c5"
  - "apps/web/app/page.tsx | 99d7df32f3a841337d41f790b5029ba8bf4797be610316dd6c4e7680e6a3be65"
  - "apps/web/app/telemetry/page.tsx | 1ec69861e4aa6034fb766d430d0bef13a6e5dc57f124b7d99b681d94883f629c"
  - "apps/web/app/telemetry-settings.tsx | a90a3cf06227712899ee09898ae4b18d0acc429eea56653daf3a75d117dfbdf3"
  - "apps/web/app/api/telemetry/preferences/route.ts | c4399caa9fff015113e30e27e0a65a465c1309c2be23f265e49cd19e4afb3908"
  - "apps/web/src/lib/telemetry.ts | 377dee3f1b8de1c5a494f206a31948aa7c75b5ca9e4df8a0522b87ceb8d991a1"
  - "apps/web/src/lib/runtime.ts | 1face8aaf46ad948561d399f196c53bd9db6aa6a26e782113d78171b21e58fe9"
  - "packages/db/src/schema.ts | 17b647da4c8b4cd1c0db82671eeb7808bb4d8f5013f0b817c6b1596c5ea5e18c | lines 15-99"
  - "packages/db/migrations/0004_accounts_telemetry.sql | 1fb34f4ea0339992c6962fc07dc0c14ca4455653af18d26a5c3e984dc59aa6f1"
  - "packages/contract/src/index.ts | 49892636e234a87f7933dcd6486a314ed02276d22b8e13312af5529564351703"
  - "packages/sdk/src/index.ts | 6e71c867660c3204e6c9732771855b2072bb6ea9dd54ab969b0f1fa010c868a7"
  - "packages/db/migrations/0002_accounts_auth.sql | 696a4e9f7d1153840b109ac0fc52dcb0a9ed403d9c7155c3e2a48db0c5e4ff8c | lines 1-24"
  - "packages/db/migrations/0003_account_security.sql | bb0f85e2e2742751ba4bd393e73dd28628a68add6afb512fb8b43fbd5e0b6e03"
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

Il comando imposta una password temporanea, invalida tutte le sessioni e richiede al learner di sceglierne una nuova in `/account` prima di usare il resto dell’app. Il reset e ogni accesso con la password temporanea compaiono nella cronologia di sicurezza del learner; la CLI stampa la password temporanea nel terminale, da comunicare tramite un canale privato.

Per sospendere o riattivare un account self-hosted senza cancellarne i dati:

```sh
docker compose exec -T app pnpm mentat deactivate-account --email learner@example.test
docker compose exec -T app pnpm mentat reactivate-account --email learner@example.test
```

La disattivazione invalida gli accessi, impedisce il login e i nuovi lavori; la riattivazione non ripristina le sessioni precedenti. Non si eliminano progetti o dati di apprendimento e non si spostano le scadenze FSRS. Promemoria e pianificazione delle review non hanno ancora una persistenza in questo skeleton: i futuri consumatori devono escludere gli account con `deactivated_at` valorizzato.

Per abilitare verifica e recupero email, configurare `MENTAT_SMTP_URL`, `MENTAT_SMTP_FROM` e `MENTAT_PUBLIC_URL` nell’ambiente Compose. URL e mittente SMTP devono essere configurati insieme e l’URL pubblico deve essere raggiungibile dal browser del destinatario. Bootstrap, account creati dall’amministratore e registrazione managed richiedono verifica prima del login; i link di verifica/reset sono monouso e scadono dopo 30 minuti. In `MENTAT_DEPLOYMENT_MODE=managed` SMTP e URL pubblico sono obbligatori, la registrazione è aperta e bootstrap/creazione del token iniziale sono disabilitati. Gli invii di registrazione e reset non rivelano se un’email è registrata.

### Account di prova e telemetria

Bootstrap, registrazione managed e creazione amministrativa raccolgono soltanto l’anno di nascita. La registrazione managed rifiuta chi non ha ancora compiuto 14 anni; Qualità e Contenuti non sono attivabili fino al 31 dicembre dell’anno in cui si compiono 18 anni. Da `/admin` l’amministratore può fissare `Account di prova` alla creazione: resta un normale learner con login, proprietà e accessi applicativi ordinari, ma la classificazione è immutabile e ne esclude i dati da Qualità, Contenuti e metriche. Non esistono token personali QA, endpoint di test o accessi diretti al worker; la preparazione ripetibile per CI usa il comando self-hosted:

```sh
docker compose exec -T app pnpm mentat create-test-account --email qa@example.test --password <password> --birth-year 1995 [--json]
```

Il comando riusa un account di prova esistente solo se anno e password corrispondono; rifiuta di convertire un account reale. Fornire una password dedicata tramite il canale di segreti usato per i test: CLI e argomenti di processo non sostituiscono la gestione sicura delle credenziali.

Prima dell’accesso alla home browser, admin e learner devono completare una scelta per i livelli di telemetria. Diagnostica e Qualità partono attive con opt-out, Contenuti parte disattivo; l’autorizzazione effettiva combina la scelta dell’istanza self-hosted con quella dell’account, mentre managed usa la scelta dell’account. Minorenni e account di prova non possono attivare Qualità o Contenuti; una revoca blocca subito i nuovi invii e resta distinta dalla cancellazione di copie telemetriche già raccolte, non disponibile in questo MVP senza pipeline di raccolta. `/telemetry` mostra finalità, versione e destinazione configurata. In assenza di `MENTAT_TELEMETRY_DESTINATION` mostra che non è configurata alcuna destinazione e che non si inviano dati; la pipeline di raccolta non è implementata in questo MVP. Simulazioni e vista tester appartengono a Iterazione continua.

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

Per l’account personale, `/account` mostra browser/dispositivo e ultimo utilizzo senza indirizzi IP completi, consente di revocare una singola sessione o tutte e registra i reset e gli accessi con password temporanea. Un cambio password mantiene la sessione corrente e chiude le altre. In self-hosted, `PATCH /api/admin/accounts/<accountId>` sospende o riattiva l’account; l’autenticazione API e il worker controllano lo stato attivo prima di autorizzare una sessione o completare un lavoro.

## Aggiungere un lavoro worker

Registrare nel comando uno stato di lavoro persistente e la sua identità prima dell’invio. Aggiungere il nome di coda e il dispatcher in `apps/web/src/lib/runtime.ts`, quindi il gestore idempotente in `apps/worker/src/main.ts`. Il gestore registra avvio, tentativi, esito e sequenza nella stessa transazione che conferma il fatto; una riconsegna non deve ripetere effetti già committati. L’app accoda anche i lavori accettati non ancora inviati dopo un riavvio. Verificare l’intero percorso dal comando API, non invocare il worker direttamente nel test.

## Aggiungere una migrazione

Aggiornare lo schema Drizzle in `packages/db/src/schema.ts` e aggiungere una migrazione SQL incrementale con prefisso numerico in `packages/db/migrations/`. Le migrazioni vengono applicate in ordine sotto advisory lock e registrate in `mentat_schema_migrations`; sono atomiche e non vanno riscritte dopo l’uso. Verificare `pnpm db:migrate` su un database temporaneo creato dal harness e includere la migrazione nei test API. Compose applica le migrazioni prima di avviare app e worker.
