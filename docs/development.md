---
title: Sviluppo
lastUpdated: 2026-11-15
knowledge:
  - intent
  - observed
  - decision
sources:
  - "package.json | e65eb7c8b155d3aac6ff0a263da628119dbea06f | lines 10-17"
  - "compose.yaml | 0671511cdb28ad0282bc04b67a372c2915af302f | lines 1-64"
  - "vitest.config.ts | 5467a6656b8a7f8abf7850d9ac2ae38bd7444be5 | lines 1-11"
  - "tests/walking-skeleton.test.ts | fa7306a8b9b03bcfcb6d5aca75cabc3de3ae9c43 | lines 45-100"
  - "tests/e2e/project-creation.spec.ts | a8a11948e04b2569960c43a09a6d21a922f1ed76 | lines 1-98"
  - "tests/accounts.test.ts | 8e8180e438a65187d7ac33daa1a6a612e7028b2e"
  - "packages/testing/src/index.ts | 9a7fccc2cae0f7187350af82359ef779427d04fb | lines 17-153"
  - "apps/cli/src/index.ts | 0c5b897fdd646b4d9de5fa2a4f5ac716168c0e14 | lines 51-116"
  - "apps/web/src/lib/config.ts | b3a02765609be9e3c2cd6b1aeb19128701d75982 | lines 1-72"
  - "apps/web/src/lib/auth.ts | a3cf15a4317d5710a345d5ad496f930e2f9ccdd7"
  - "apps/web/src/lib/email.ts | cb3d6c27b6e1eb73fa6989930614cd9560e4321f"
  - "apps/web/app/api/auth/config/route.ts | 8894d1cd3eb5c70ceb2c4ac519bf1f965a24d0c6"
  - "apps/web/app/api/auth/bootstrap/route.ts | 8d4328fe0fa609e70cfcbc1dfb67b5415f84c5ef"
  - "apps/web/app/api/auth/login/route.ts | 69415b76c8b35714e68bae10ae5865ab3b7b4189"
  - "apps/web/app/api/auth/register/route.ts | fe2e7777bf0e2969e72e37f21449d2de39d2589b"
  - "apps/web/app/api/auth/verify-email/route.ts | 89ca04bead976b9b6499d9d4ad6664eb37f3b392"
  - "apps/web/app/api/auth/password-reset-requests/route.ts | 7489070ef0a1df8ae6e6173b53ff48972ba85a3f"
  - "apps/web/app/api/auth/password-resets/route.ts | 04f820ecb8ab6f4a8ad37145ddd90e9926b578c0"
  - "apps/web/app/api/admin/accounts/route.ts | d81113b64faf362040717738321a1b70342a1131"
  - "apps/web/app/admin/page.tsx | 7c2b0a975b5fbb6e01b932c53a026af46669cd33"
  - "packages/db/src/schema.ts | 73853efcb1a38ebbf5a89e3149aa8b48012e7853 | lines 15-74"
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

Il comando imposta una password temporanea, invalida tutte le sessioni e richiede al learner di sceglierne una nuova in `/account` prima di usare il resto dell’app. Il reset e ogni accesso con la password temporanea compaiono nella cronologia di sicurezza del learner; la CLI stampa la password temporanea nel terminale, da comunicare tramite un canale privato.

Per sospendere o riattivare un account self-hosted senza cancellarne i dati:

```sh
docker compose exec -T app pnpm mentat deactivate-account --email learner@example.test
docker compose exec -T app pnpm mentat reactivate-account --email learner@example.test
```

La disattivazione invalida gli accessi, impedisce il login e i nuovi lavori; la riattivazione non ripristina le sessioni precedenti. Non si eliminano progetti o dati di apprendimento e non si spostano le scadenze FSRS. Promemoria e pianificazione delle review non hanno ancora una persistenza in questo skeleton: i futuri consumatori devono escludere gli account con `deactivated_at` valorizzato.

Per abilitare verifica e recupero email, configurare `MENTAT_SMTP_URL`, `MENTAT_SMTP_FROM` e `MENTAT_PUBLIC_URL` nell’ambiente Compose. URL e mittente SMTP devono essere configurati insieme e l’URL pubblico deve essere raggiungibile dal browser del destinatario. Bootstrap, account creati dall’amministratore e registrazione managed richiedono verifica prima del login; i link di verifica/reset sono monouso e scadono dopo 30 minuti. In `MENTAT_DEPLOYMENT_MODE=managed` SMTP e URL pubblico sono obbligatori, la registrazione è aperta e bootstrap/creazione del token iniziale sono disabilitati. Gli invii di registrazione e reset non rivelano se un’email è registrata.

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
