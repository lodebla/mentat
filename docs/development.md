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
  - "tests/walking-skeleton.test.ts | 727de2b672ebc15043257b6f66dcb1d54dbb729e"
  - "tests/e2e/project-creation.spec.ts | de256a137c93f2152d431c0e1490915776920dfe"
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
  - "packages/db/src/schema.ts | 1849de116384e0f21f372a2cb05daac9963eb308"
  - "packages/db/migrations/0002_accounts_auth.sql | 7db1d0278b4031efb5f32bae444809b77ba919c7 | lines 1-24"
  - "packages/db/src/index.ts | 9f38c8bafa6b7e1f75e3a15a8fdc6f1af7bb2735"
  - "packages/db/migrations/0003_public_event_delivery.sql | 3bdc973920f11179e5ae9119c33b703bcdb20b39"
  - "packages/contract/src/index.ts | b73b23ec7f4fa3d4254ada860e2380ecbee6b26c"
  - "packages/contract/src/index.test.ts | 0fac152b15f5bfb6a1aee0853c379874bdc84fde"
  - "packages/sdk/src/index.ts | 160742c009639cb48f41e2bd374679a11467d398"
  - "apps/web/src/lib/projects.ts | ea10b6769c2c8a7ab0d1132029558cdbacd39b94"
  - "apps/web/src/lib/project-events.ts | ecbf9595845c994c10128f65824150079e566adb"
  - "apps/web/src/lib/runtime.ts | 684fb4311b0ee6d69544bb43a241cc2e9c26156a"
  - "apps/web/app/page.tsx | 06c25572d50672df0f843b09aa85ae4fd745645a"
  - "apps/web/app/project-dashboard.tsx | c1066c66a29be801a57e48f40ce000193e6961ad"
  - "apps/web/app/api/projects/route.ts | 1fe6eae5fe7457c4c25540def456624c4e03e133"
  - "apps/web/app/api/projects/[projectId]/route.ts | 8943c87ff3d48a87c2ed2e5246d2569849080d1f"
  - "apps/web/app/api/projects/[projectId]/events/route.ts | 81dab12bd5d7409338a82508fc01edf1f4ef9813"
  - "apps/web/app/api/projects/[projectId]/events/history/route.ts | f0565ba6ce540d7037689b832392bb00766c2412"
  - "apps/worker/src/main.ts | c375d0ed0fbfd5e4a9941ac61998a08face78ec0"
  - ".scratch/mentat-fondamenta/issues/05-protocollo-pubblico-completo-e-riallineamento-sse.md | 268969396e628e1eda6032ece4251ba44bff489b"
  - ".scratch/mentat-mvp/issues/12-contratto-api-streaming-ripresa.md | 4810f94a4bd08b1a9e71fc05d29e27b3cf051f15"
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

## Protocollo pubblico di comandi, viste e flussi

`packages/contract/src` è la fonte condivisa degli schemi e dei tipi; `packages/sdk/src` li valida per ogni client pubblico. I ticket che aggiungono comandi, fatti o viste estendono questo contratto, senza introdurre ricevute, cursori o famiglie SSE parallele. Oggi il solo comando di progetto implementato è `POST /api/projects` (`create_project`); i route futuri sotto `/api/projects/{projectId}/commands/{tipo}` seguono le stesse regole.

### Comandi e ricevute

- Un client genera un `commandId` UUID v7 quando il learner agisce e conserva ID e payload per ripetere la richiesta dopo un esito di rete incerto. L’identità è univoca per learner; lo stesso ID con la stessa operazione e payload restituisce la ricevuta salvata senza ripetere effetti, mentre operazione o payload diversi restituiscono `409 command_id_reused`. Controllare prima la ricevuta idempotente, poi le versioni attese.
- Persistire in un’unica transazione comando, ricevuta, fatto e sequenza. L’accodamento del lavoro avviene dopo il commit; se l’invio alla coda fallisce, il client ripete lo stesso comando e l’API riaccoda il lavoro accettato.
- `200 completed` conferma un effetto già committato e include `commandId`, `projectId`, `refs` (mappa di nomi a UUID), `seq` e `completedAt`. `202 accepted` significa soltanto che il lavoro è stato acquisito: include `commandId`, `projectId`, `refs`, `seq`, `acceptedAt` e almeno `workId` o `evaluationRunId`; non contiene mai l’esito. La creazione progetto oggi restituisce `202 accepted` con `workId`.
- Il `seq` ordina i fatti confermati e serve da cursore di progetto; non è una precondizione globale dei comandi. Ogni comando verifica solo le versioni pertinenti alla propria operazione. La risposta POST non aggiorna la vista: il client conserva la ricevuta, ma mostra lo stato solo da snapshot o SSE.

| Caso | Risposta del protocollo |
| --- | --- |
| Stessa operazione, ID e payload | Ricevuta persistita, senza riesecuzione |
| Stesso ID, operazione o payload diversi | `409 command_id_reused` |
| Versione pertinente superata | `409 stale` con `currentVersion` e `snapshotUrl`; ricaricare lo snapshot prima di riprovare |
| Vincolo di dominio | `409 conflict` con `conflictType` e `factId`; il fatto confermato prevale sulla bozza |
| Progetto assente o non posseduto | `404 not_found`, senza dettagli che rivelino l’esistenza |
| Account in chiusura | `403 account_closing`, nessun commit |

Gli schemi per i casi sono già in `@mentat/contract`; oggi il percorso di creazione implementa l’idempotenza e `command_id_reused`, mentre i nuovi handler devono applicare anche le versioni e gli esiti pertinenti al proprio dominio.

### Snapshot e storico

- `GET /api/projects` restituisce riepiloghi con `asOfSeq`; `GET /api/projects/{projectId}` restituisce lo snapshot corrente con `asOfSeq`. La query SQL che legge vista e ultima sequenza è una singola lettura MVCC coerente. Il primo render server di `/` usa lo stesso riepilogo del progetto, non uno stato duplicato lato browser.
- Dopo il primo snapshot, aprire il flusso con `after=<asOfSeq>`. Così ogni fatto committato fra GET e apertura SSE resta recuperabile.
- `GET /api/projects/{projectId}/events/history?before=<seq>&limit=<n>` legge i fatti autoritativi, non l’indice temporaneo di consegna. `before` è esclusivo; `limit` predefinito 50, massimo 100. Ogni pagina restituisce eventi in ordine crescente di `seq`; `nextBefore` è la sequenza più vecchia della pagina se esistono fatti precedenti, altrimenti `null`. Passarlo come `before` per la pagina precedente.

### SSE confermati, provvisori e di controllo

Aprire un solo `EventSource` per progetto e scheda su `GET /api/projects/{projectId}/events?after=<asOfSeq>&protocol=1`, autenticato con il cookie di sessione e autorizzato sul proprietario. `after` serve all’apertura iniziale; nelle riconnessioni automatiche prevale `Last-Event-ID`. La disconnessione non annulla il lavoro server-side. Dopo `resync`, il client chiude il flusso, legge un nuovo snapshot e lo riapre dal nuovo `asOfSeq`.

| Famiglia | Involucro e trasporto | Regola |
| --- | --- | --- |
| Fatto confermato | SSE `id: <seq>`, `event: <type>`; dati `{ v, seq, eventId, projectId, sessionId?, type, occurredAt, recordedAt, causedBy?, refs, data }` | `type` è un fatto al passato registrato in `ProjectEventSchema`; `refs` identifica gli oggetti. `data` è la vista completa e corrente dell’oggetto da sostituire, non una patch/diff. Ogni variante associa il fatto al proprio schema di vista. |
| Aggiornamento provvisorio | SSE `event: provisional`, senza `id`; `kind`, `projectId`, `afterSeq` e `turnId`/posizione o `workId` | `tutor_delta`, `tutor_retracted`, `turn_snapshot`, `provider_busy` (con `waitSeconds`) e `work_progress` (con `elapsedSeconds`) non sono fatti e non avanzano il cursore. |
| Controllo | `resync`, `client_outdated`, `closed`; `retry: 3000` e commento ping `: ping` ogni 15 secondi | Cursore scaduto/sconosciuto, buco nell’indice o tipo sconosciuto richiedono `resync`; una versione/protocollo incompatibile richiede `client_outdated`. `closed` termina la connessione senza ripresa. |

`causedBy`, quando presente, è il `commandId` che ha causato il fatto. Un provvisorio non può sostituire il fatto: quando il lavoro è confermato, il client aggiorna la vista dal fatto/SSE oppure, in caso di riallineamento, dallo snapshot. I tipi e le viste sono versionati in `contract`; aggiungere una variante al contratto aggiorna anche l’elenco usato dall’SDK per ascoltare i nomi di evento.

### Indice di consegna e recupero multi-istanza

`project_events` contiene i fatti autoritativi e non viene usata la ricevuta POST come sorgente dello stato. `project_event_deliveries` conserva solo metadati (`projectId`, `seq`, `eventId`, tipo, riferimenti e `recordedAt`), con FK al fatto e inserimento atomico tramite trigger; non ne copia il contenuto. Il trigger invia anche `NOTIFY` PostgreSQL nella transazione: le istanze API in ascolto svegliano i flussi dopo il commit. Il polling breve resta un ripiego per le notifiche perse. Questo consente più istanze senza broker aggiuntivo.

L’indice di consegna ha conservazione iniziale di sette giorni e può essere cancellato senza perdere lo storico dei fatti. Se il cursore non è più disponibile o la sequenza presenta un buco, il flusso emette `resync`; il client rifà snapshot e sottoscrizione. La cronologia paginabile continua a leggere i fatti autoritativi anche quando l’indice è scaduto. L’endpoint elimina le righe d’indice scadute all’apertura di un flusso.

### Estendere il protocollo

Quando un ticket introduce un nuovo comando, il suo route confronta tipo e payload del comando idempotente prima dei controlli di versione, verifica ownership, salva il fatto e la ricevuta nel confine atomico e riusa gli schemi degli esiti qui sopra. Un nuovo fatto si aggiunge alla union `ProjectEventSchema` con il proprio tipo discriminante e la vista corrente tipizzata; il registro alimenta anche gli event listener SDK. Un nuovo stream provvisorio o di controllo estende la relativa union senza assegnare un ID SSE ai dati non confermati. La vista web e ogni scheda specchio consumano il client SDK e aggiornano soltanto da snapshot o fatti.

Le forme di envelope sono condivise per i ticket successivi, ma le viste oltre la creazione progetto e l’emissione di provvisori/controlli per sessioni, valutazioni e account vengono implementate dai rispettivi ticket: non dedurre che l’attuale endpoint progetto le emetta già.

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
