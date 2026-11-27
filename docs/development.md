---
title: Sviluppo
lastUpdated: 2026-11-22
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
  - "package.json | e65eb7c8b155d3aac6ff0a263da628119dbea06f | lines 10-17"
  - "compose.yaml | 0671511cdb28ad0282bc04b67a372c2915af302f | lines 1-64"
  - "vitest.config.ts | 5467a6656b8a7f8abf7850d9ac2ae38bd7444be5 | lines 1-11"
  - "tests/walking-skeleton.test.ts | 727de2b672ebc15043257b6f66dcb1d54dbb729e"
  - "tests/e2e/project-creation.spec.ts | 71439e9c7cb56a1f41049e621f59314f0272c71c"
  - "tests/accounts.test.ts | 0fcd945c89038beb180f000df2f4af2178ef5bd9"
  - "packages/testing/src/index.ts | dae908519d768dfecebdc272589f213d83598e70"
  - "apps/cli/src/index.ts | ea559d6d590105738d2be65391acd64a41fd9de9"
  - "apps/web/src/lib/config.ts | b3a02765609be9e3c2cd6b1aeb19128701d75982 | lines 1-72"
  - "apps/web/src/lib/auth.ts | d01fd49cb409705d1991573d959e21b7102c081a"
  - "apps/web/src/lib/email.ts | cb3d6c27b6e1eb73fa6989930614cd9560e4321f"
  - "apps/web/app/api/auth/config/route.ts | 8894d1cd3eb5c70ceb2c4ac519bf1f965a24d0c6"
  - "apps/web/app/api/auth/bootstrap/route.ts | 0465a9083437db3c5a33eb5bbe783ac15d4b5936"
  - "apps/web/app/api/auth/login/route.ts | fcc8771ffa766d38e985a59eac81d1b78373fc91"
  - "apps/web/app/api/auth/register/route.ts | fe2e7777bf0e2969e72e37f21449d2de39d2589b"
  - "apps/web/app/api/auth/verify-email/route.ts | 89ca04bead976b9b6499d9d4ad6664eb37f3b392"
  - "apps/web/app/api/auth/password-reset-requests/route.ts | 7489070ef0a1df8ae6e6173b53ff48972ba85a3f"
  - "apps/web/app/api/auth/password-resets/route.ts | 223189c93465f19a1fb46d9ef8fdba89487f7ad2"
  - "apps/web/app/api/admin/accounts/route.ts | 227988981eaebaa55d608ca9907d8380a74af994"
  - "apps/web/app/admin/page.tsx | ccf5d32f1995e932985b1a8fa33191a935474562"
  - "packages/db/src/schema.ts | 2bc53895ff59fd3638bbae6d8bcc85c2034032cc"
  - "packages/db/migrations/0002_accounts_auth.sql | 7db1d0278b4031efb5f32bae444809b77ba919c7 | lines 1-24"
  - "packages/db/src/index.ts | 9f38c8bafa6b7e1f75e3a15a8fdc6f1af7bb2735"
  - "packages/db/migrations/0003_public_event_delivery.sql | 3bdc973920f11179e5ae9119c33b703bcdb20b39"
  - "packages/contract/src/index.ts | f2523a86fb660374c53779e104efb582f7537f05"
  - "packages/contract/src/index.test.ts | 0fac152b15f5bfb6a1aee0853c379874bdc84fde"
  - "packages/sdk/src/index.ts | 2e26258850d71480f9d3b47d08cb4907fee81950"
  - "apps/web/src/lib/projects.ts | ea10b6769c2c8a7ab0d1132029558cdbacd39b94"
  - "apps/web/src/lib/project-events.ts | ecbf9595845c994c10128f65824150079e566adb"
  - "apps/web/src/lib/runtime.ts | 684fb4311b0ee6d69544bb43a241cc2e9c26156a"
  - "apps/web/app/page.tsx | 3b43fe614a94ab70ae8e8f5efb060cec120e93a7"
  - "apps/web/app/project-dashboard.tsx | dc1d34243493c35482e2ca5211be503efcf5a3cc"
  - "apps/web/app/api/projects/route.ts | b8a5d2acd909d79e9f7bfa0e0012e1676b9ada6a"
  - "apps/web/app/api/projects/[projectId]/route.ts | 8943c87ff3d48a87c2ed2e5246d2569849080d1f"
  - "apps/web/app/api/projects/[projectId]/events/route.ts | 81dab12bd5d7409338a82508fc01edf1f4ef9813"
  - "apps/web/app/api/projects/[projectId]/events/history/route.ts | f0565ba6ce540d7037689b832392bb00766c2412"
  - "apps/worker/src/main.ts | 8f5286e08ea2ada70535719a3da3cd75dd136254"
  - ".scratch/mentat-fondamenta/issues/05-protocollo-pubblico-completo-e-riallineamento-sse.md | 268969396e628e1eda6032ece4251ba44bff489b"
  - ".scratch/mentat-mvp/issues/12-contratto-api-streaming-ripresa.md | 4810f94a4bd08b1a9e71fc05d29e27b3cf051f15"
  - "apps/web/app/account/page.tsx | ffe9f548565485ca39a5401b0f303de680ee0558"
  - "apps/web/app/api/account/password/route.ts | b1abbaf1903af37b0ad96629291b990a0a7fbf96"
  - "apps/web/app/api/account/security/route.ts | e220aaf09829db529889b71d20ac099dc909e607"
  - "apps/web/app/api/account/sessions/route.ts | ab5d4c284a2aee0796279774fb072c6884900bdf"
  - "apps/web/app/api/account/sessions/[sessionId]/route.ts | ee1653d16e84fcef7fddf09bbc492a9c23905e9c"
  - "apps/web/app/api/admin/accounts/[accountId]/route.ts | 6ddfb3a2c3de8a25fc7fe99aa9985cd0a3173607"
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

La disattivazione invalida gli accessi, impedisce il login e i nuovi lavori; la riattivazione non ripristina le sessioni precedenti. Non si eliminano progetti o dati di apprendimento e non si spostano le scadenze FSRS. I promemoria delle review (V06) non partono per un account con `deactivated_at` valorizzato.

Per una richiesta di cancellazione mirata dell’interessato, l’operatore imposta l’ID ricevuto in `PROJECT_ID` o `SESSION_ID` e usa soltanto l’ID:

```sh
docker compose exec -T app pnpm mentat erase --project "$PROJECT_ID"
docker compose exec -T app pnpm mentat erase --session "$SESSION_ID"
```

Il comando rimuove i dati e i derivati interessati, invalida i lavori pendenti, conserva il registro minimo per il restore e stampa solo l’esito. La cancellazione di una sessione elimina anche il relativo focus e le copie nelle viste storiche; i riferimenti alle evidenze cancellate nelle concessioni sopravvissute sono sostituiti dall'indicazione «supporto cancellato su richiesta», senza revocare le milestone. La cancellazione di un progetto rimuove anche le sue concessioni e i contenuti Git non più condivisi con altri progetti dell'account. Non cancella l’account e non aggiunge un’azione nell’interfaccia.

Per abilitare verifica e recupero email, configurare `MENTAT_SMTP_URL`, `MENTAT_SMTP_FROM` e `MENTAT_PUBLIC_URL` nell’ambiente Compose. URL e mittente SMTP devono essere configurati insieme e l’URL pubblico deve essere raggiungibile dal browser del destinatario. Bootstrap, account creati dall’amministratore e registrazione managed richiedono verifica prima del login; i link di verifica/reset sono monouso e scadono dopo 30 minuti. In `MENTAT_DEPLOYMENT_MODE=managed` SMTP e URL pubblico sono obbligatori, la registrazione è aperta e bootstrap/creazione del token iniziale sono disabilitati. Gli invii di registrazione e reset non rivelano se un’email è registrata.

Le stesse variabili, passate anche al servizio `worker`, abilitano i promemoria email delle review (V06): il learner li attiva da «Account» con ora e fuso, il worker li valuta all’avvio e ogni minuto. Limiti in `config/limits.json`: `reminders.maxPerDay` (default 1), `reminders.stopAfterUnanswered` (default 3), `reminders.retryAfterFailureMinutes` (default 15, attesa dopo un invio sicuramente fallito) e `significantPauseHours` (default 48). Senza SMTP lo studio funziona e «Amministrazione» → Diagnostica dice perché i promemoria sono disattivati.

I promemoria push (V08) non richiedono email: configurare per `web` e `worker` una coppia di chiavi VAPID P-256 in base64url (`MENTAT_PUSH_VAPID_PUBLIC_KEY`, chiave pubblica non compressa di 65 byte; `MENTAT_PUSH_VAPID_PRIVATE_KEY`, i 32 byte privati che la generano), il contatto dell’operatore `MENTAT_PUSH_SUBJECT` (`mailto:` o `https:`) e, facoltativo, `MENTAT_PUSH_ENDPOINT_ORIGINS`, origini esatte dei servizi push ammessi separate da virgole. Con la lista vuota è ammesso qualunque servizio push pubblico: ogni endpoint, alla registrazione e a ogni invio, passa comunque dai controlli di `@mentat/egress` (solo `https`, porta 443, indirizzi pubblici, nessun redirect), quindi una sottoscrizione non può far chiamare al worker un servizio interno. Le chiavi si generano per esempio con `node -e "const e=require('crypto').createECDH('prime256v1');e.generateKeys();console.log(e.getPublicKey('base64url'),e.getPrivateKey('base64url'))"`; chiavi non coerenti o un contatto non valido lasciano push spento e Diagnostica indica la variabile da correggere. Cambiare le chiavi invalida le sottoscrizioni esistenti: i servizi push rispondono 401/403, il promemoria di quel giorno risulta rifiutato in Diagnostica e i learner devono riattivare le notifiche push da «Account». Il learner concede il permesso del browser da «Account» → «Attiva le notifiche push» (serve HTTPS o `localhost`); senza configurazione l’app funziona e Diagnostica dice perché push non è disponibile.

### Account di prova e telemetria

Bootstrap, registrazione managed e creazione amministrativa raccolgono soltanto l’anno di nascita. La registrazione managed rifiuta chi non ha ancora compiuto 14 anni; Qualità e Contenuti non sono attivabili fino al 31 dicembre dell’anno in cui si compiono 18 anni. Da `/admin` l’amministratore può fissare `Account di prova` alla creazione: resta un normale learner con login, proprietà e accessi applicativi ordinari, ma la classificazione è immutabile e ne esclude i dati da Qualità, Contenuti e metriche. Non esistono token personali QA, endpoint di test o accessi diretti al worker; la preparazione ripetibile per CI usa il comando self-hosted:

```sh
docker compose exec -T app pnpm mentat create-test-account --email qa@example.test --password <password> --birth-year 1995 [--json]
```

Il comando riusa un account di prova esistente solo se anno e password corrispondono; rifiuta di convertire un account reale. Fornire una password dedicata tramite il canale di segreti usato per i test: CLI e argomenti di processo non sostituiscono la gestione sicura delle credenziali.

Prima dell’accesso alla home browser, admin e learner devono completare una scelta per i livelli di telemetria. Diagnostica e Qualità partono attive con opt-out, Contenuti parte disattivo; l’autorizzazione effettiva combina la scelta dell’istanza self-hosted con quella dell’account, mentre managed usa la scelta dell’account. Minorenni e account di prova non possono attivare Qualità o Contenuti. `/telemetry` mostra finalità, versione e destinazione configurata. Senza `MENTAT_TELEMETRY_DESTINATION` non si invia nulla. Per Diagnostica l'operatore imposta un URL HTTP(S) senza credenziali, query o frammento, ad esempio `https://monitor.example.test/v1/metrics`: un URL con solo origine usa `/v1/metrics`. La revoca invalida anche le copie in memoria; non cancella quanto già ricevuto dal collettore. Qualità non ha ancora una pipeline di esportazione. Limiti, campionamento, trasporto e responsabilità del collettore sono descritti in [Telemetria diagnostica](architecture/telemetry.md).

Contenuti (I13) è preparato e inviato dal worker, che riceve la stessa `MENTAT_TELEMETRY_DESTINATION` e `MENTAT_DEPLOYMENT_MODE`: l'endpoint è l'origine della destinazione con `/v1/content`, ogni `contentTelemetryIntervalSeconds` di `config/limits.json` (300 di default). `MENTAT_GIT_INTERNAL_HOSTS` va dato anche all'app, che classifica come privata una sorgente su host interno o in cartella locale già all'accettazione dell'importazione. Formato, esclusioni e limiti in `docs/architecture/telemetry.md`.

Qualità (I14) segue lo stesso schema: endpoint `/v1/quality`, ogni `qualityTelemetryIntervalSeconds` di `config/limits.json` (300 di default), un report aggregato dell'istanza per periodo in cui ogni gruppo ha almeno `qualityMinimumLearners` learner distinti (5 di default; sotto soglia non parte nulla), pseudonimi casuali per i target dei progetti sensibili e nuovi a ogni report per gli item.

### Conservazione tecnica

Il worker applica la scadenza all'avvio e poi ogni giorno. L'operatore può applicarla subito con `docker compose exec -T app pnpm mentat retention apply`: il risultato JSON riporta soltanto il numero aggregato `expiredAttempts`, senza identificativi o contenuti. I contenuti tecnici degli attempt conclusi scadono dopo 90 giorni; un output grezzo necessario a un lavoro ancora aperto rimane fino alla sua conclusione. Le misure di invocazione e i fatti, le risposte, le evidenze, le ricevute e i piani pedagogici restano dati del prodotto per la durata dell'account. La copia telemetrica Diagnostica è separata, dipende dalle preferenze e non è necessaria alla registrazione autoritativa: i tentativi successivi conservano la creazione e la scadenza originarie a 90 giorni. Il collettore esterno deve applicare la stessa scadenza.

Dopo la scadenza dei log tecnici le letture pedagogiche (lettura personale a periodo fisso, Elo e memoria del tester, `memory?atSeq`, export) restano identiche: nessuna legge i contenuti che la retention azzera. Unica eccezione voluta, dalla telemetria: una contestazione ancora in attesa di revisione umana la cui copia Contenuti scade (90 giorni, I16) esce dalla coda come `referenceStatus: 'excluded'` con `referenceStatusReason: 'copy_expired'` (nella vista dell'esercizio, con la frase in parole, e nell'export), mai come esclusione decisa; il resto della lettura non cambia. Le superfici operative dicono quando il registro manca invece di mostrare vuoti: nella vista operazioni (I12) ogni lavoro, turno e ciclo porta `technicalDetails` (`available`, `expired` «registro tecnico non disponibile», `none` se non ha invocato alcun modello). Regola: voce conclusa e ultima invocazione terminata da più di 90 giorni; è vicina ma non identica a quella della retention, che decide dalle tabelle di ciascun ruolo (vedi `decisions/I22.md`). La traccia del turno (I21) ha `expired`.

### Cancellazione dell'account

Da «Account» il learner chiede la cancellazione con password e conferma (dopo la proposta di export): l'account è bloccato subito (sessioni, login, comandi, SSE con `closed`/`account_closing`, lavori e risultati tardivi del Tutor trattenuti) e cancellato dal worker dopo `accountDeletionGraceDays` (`config/limits.json`, 7), in una sola transazione; «Cancella subito» lo cancella ora. Fino alla scadenza il learner annulla dalla pagina di accesso con il codice monouso di annullamento, mostrato una sola volta nella ricevuta e inviato per email se c'è SMTP (nessun limite di tentativi; nel database solo il suo hash), oppure, in ripiego, con la password sotto il limite del login; l'amministratore self-hosted chiede e annulla da `/api/admin/accounts/:id/deletion`. Il registro minimo si legge con `pnpm mentat deletion-log --json` (identificativi casuali, tipo e data) e scade dopo 90 giorni più il periodo di attesa con la retention. Cancellato l'ultimo amministratore, configurazione e chiavi restano e il bootstrap riapre con un nuovo codice.

Per cambiare la porta host: `MENTAT_PORT=3417 docker compose up --build`; Compose conserva account, progetti e lavori nel volume Postgres. `docker compose down` conserva il volume; `docker compose down -v` lo elimina.

## Credenziali cifrate e backup

Le API key d’istanza si gestiscono da `/admin` o dalla CLI; OAuth ChatGPT e token Git personali si gestiscono da `/account` e sono sempre filtrati per l’account autenticato. Il flusso ChatGPT è l’autorizzazione ufficiale “Sign in with ChatGPT”; non inserire token OAuth manualmente. API, SDK, UI e CLI restituiscono soltanto metadati. La CLI legge i valori d’istanza da stdin, mai dagli argomenti:

```sh
printf '%s' "$OPENAI_API_KEY" | docker compose exec -T app pnpm mentat credentials set-instance --kind provider_api_key --provider openai --secret-stdin
printf '%s' "$LOCAL_PROVIDER_URL" | docker compose exec -T app pnpm mentat credentials set-instance --kind provider_endpoint --provider openai-compatible --conditions-summary 'Condizioni non note' --secret-stdin
docker compose exec -T app pnpm mentat credentials list-instance
docker compose exec -T app pnpm mentat credentials disconnect-instance --id <credential-id>
```

La chiave master è esterna a Postgres, salvata con permessi `0600` nel volume Compose separato `mentat-keyring`. `MENTAT_MASTER_KEY_FILE` indica il percorso condiviso da app e worker; si può montare e fornire un file preesistente allo stesso percorso. La prima chiave si genera solo se il file manca e non esistono credenziali cifrate. Il dump (`mentat dump`, sotto) contiene ciphertext e metadati, non la chiave.

Il backup deve conservare separatamente dump e volume/file della chiave master, della stessa istanza. Per un restore su un’altra macchina ripristina entrambi prima di usare le credenziali; un dump senza file di chiave si avvia in stato bloccato (`missing` o `unreadable`) e non genera una chiave sostitutiva. Da `/admin` o dall’host, `docker compose exec -T app pnpm mentat secrets status` mostra lo stato; ripristina il file dal backup e usa `secrets recover --reload`. Se il file è irrecuperabile, soltanto l’azione esplicita `secrets recover --discard --confirm=DISCARD_CREDENTIALS` elimina le credenziali e crea una nuova chiave, senza toccare progetti o dati pedagogici. Una chiave `wrong` non è una singola credenziale corrotta: il valore di controllo la distingue dalla corruzione autenticata di un singolo ciphertext.

Avvia la rotazione con `docker compose exec -T app pnpm mentat secrets rotate` oppure da `/admin`; il worker ricifra batch limitati usando la nuova chiave per le scritture e mantenendo le vecchie chiavi leggibili. I job ripetuti sono sicuri e app e worker riaccodano una rotazione interrotta all’avvio. Verifica `secrets status` finché `rotationInProgress` è falso prima di archiviare il file della chiave; durante una rotazione il keyring deve restare insieme al dump.

Scollegare ChatGPT elimina subito il segreto locale e tenta la revoca presso OpenAI; se la revoca remota non riesce, revoca anche la sessione dal servizio. Scollegare un token Git lo elimina da Mentat; revocalo anche sul servizio Git.

### Backup, restore e registro delle cancellazioni

I backup si fanno e si ripristinano solo con la CLI, su un volume che app e worker non montano (qui `./backups` dell'host), con permessi `0600`. `--no-deps` evita che ogni comando avvii anche il servizio `update`:

```sh
docker compose run --rm --no-deps -v "$PWD/backups:/backups" app pnpm mentat dump --output /backups/mentat-$(date +%F).dump
docker compose stop app worker
docker compose run --rm --no-deps -v "$PWD/backups:/backups" app pnpm mentat restore --input /backups/<dump> --latest-backup /backups/<backup più recente> --json
docker compose up -d
```

La scadenza dei backup va pianificata ogni giorno sull'host (per esempio con cron), insieme al dump:

```sh
docker compose run --rm --no-deps -v "$PWD/backups:/backups" app pnpm mentat backups expire --dir /backups
```

Un dump è un unico file: una riga di formato, un'intestazione JSON (istante di creazione dall'orologio dell'istanza, versione, migrazioni applicate, registro minimo delle cancellazioni, dimensione e sha256 del database) e il database in formato custom di `pg_dump`, non cifrato (contiene il vault cifrato e gli hash delle password: va custodito come il database). Il registro minimo è `deletion_events` (identificativi casuali, tipo, data; per le cancellazioni di account lo sha256 dell'id dell'account, mai l'id; l'id casuale di ogni credenziale personale rimossa, mai il segreto) più le richieste di cancellazione account ancora pendenti, le richieste di rimozione telemetrica con gli identificativi pseudonimi delle copie e le decisioni sulla telemetria (livello, acceso o spento, istante; l'account solo come sha256 del suo id, mai l'autore). La chiave master non è mai nel dump: conservarla a parte.

`mentat restore` (a servizi fermi: rifiuta se all'inizio o prima dello scambio il database è ancora in uso) controlla l'intero file prima di toccare qualcosa: un dump troncato, alterato, di una versione più nuova o più vecchio di 90 giorni (dalla data nel dump, con l'orologio dell'istanza; nessuna opzione lo forza) esce con codice ≠ 0 e lascia intatto il database attivo. Poi ripristina in un database temporaneo, applica le migrazioni mancanti, unisce il registro del dump, quello del database attivo (letto all'inizio e di nuovo subito prima dello scambio, così le cancellazioni avvenute nel frattempo non si perdono) e quello del backup più recente indicato con `--latest-backup`, e prima di rendere disponibili i dati: ricancella gli account cancellati (ritrovati dallo sha256 dell'id), ribloccando le richieste pendenti e onorando gli annullamenti; riapplica `erase` di progetti e sessioni e la cancellazione degli allegati; elimina le credenziali personali scollegate dopo il dump; riporta le decisioni sulla telemetria prese dopo il dump, quindi un consenso revocato resta spento e le copie Contenuti in attesa restano ritirate senza testo; ritira di nuovo le copie telemetriche di cui è stata chiesta la rimozione (le richieste restano con lo stato più avanzato, mai `confirmed`); chiude tutte le sessioni (tutti rifanno l'accesso); applica le scadenze (allegati archiviati, link e archivi di export mancanti, conservazione tecnica, registro). Solo allora il database temporaneo prende il posto di quello di `DATABASE_URL`, con le due rinomine in un'unica transazione. Un restore interrotto (Ctrl-C, arresto del container, crash) non lascia dati fuori dal registro: i file temporanei in chiaro sono rimossi anche sui segnali, e il successivo `mentat restore` o `mentat update` elimina il database temporaneo rimasto (`mentat_restore_*`) e, se il database attivo manca, rimette al suo posto quello accantonato (`mentat_replaced_*`). `mentat backups expire` rimuove anche la cartella di lavoro di un `mentat dump` interrotto (`.<nome>.mentat-work-*`, dopo un giorno). Su un'altra macchina servono il dump e, separatamente, il file della chiave: senza chiave l'app parte con le credenziali bloccate (vedi sopra).

Scadenza dei backup e rimozione attiva sono cose diverse. La rimozione attiva (cancellazione dell'account, `erase`, allegati scaduti, rimozione delle copie telemetriche) agisce subito sui sistemi attivi e resta nel registro per 90 + 7 giorni, così ogni restore la riapplica. La scadenza dei backup è la conservazione dei file di dump: al massimo 90 giorni dalla creazione, applicata da `mentat backups expire` (da pianificare ogni giorno); un dump più vecchio non viene comunque ripristinato. Fino alla scadenza un vecchio dump contiene ancora i dati rimossi, che non tornano disponibili perché il restore applica il registro. Limiti dichiarati: se sono perduti il database attivo e tutti i registri più recenti (cioè tutti i backup più recenti del dump da ripristinare), le cancellazioni avvenute dopo quel dump non sono recuperabili dal solo dump vecchio e i dati corrispondenti ricompaiono, per questo il restore va sempre fatto indicando il backup più recente disponibile; una password cambiata dopo il dump torna quella del dump (le sessioni sono comunque tutte chiuse); il primo aggiornamento da una versione precedente a F24 non è protetto dall'heartbeat, perché quelle versioni non lo scrivono.

## OAuth ChatGPT personale e informativa provider

In `/account`, ogni learner avvia il flusso OAuth ufficiale e incolla l’URL finale di reindirizzamento se il provider non completa il callback automaticamente. L’istanza conserva un `ext_agent_host_id` stabile; i token sono cifrati nel vault. Ogni richiesta di modello usa esclusivamente l’OAuth del richiedente: i rinnovi sono serializzati per account. L’amministratore non può collegare un abbonamento consumer per un altro account; i modelli Claude usano solo API key.

`/account` mostra l’ultimo stato provider osservato (disconnesso, sconosciuto, disponibile, occupato, quota esaurita o ricollegamento richiesto), non una disponibilità in tempo reale. Un’ora di nuovo tentativo è mostrata soltanto se il provider ha restituito `Retry-After`; Mentat non inventa finestre o reset di quota. Le condizioni dichiarate per un endpoint personalizzato sono visibili in `/admin` o nei metadati CLI; se il campo è vuoto, le condizioni sono non note.

L’informativa per ruolo mostra provider, API, modello, stato di compatibilità, condizioni dell’endpoint e categorie di dati previste. Le risposte aperte valutate da un provider restano bloccate finché l’account non prende visione dell’informativa Reviewer corrente (`428 provider_disclosure_required`); il controllo viene ripetuto prima di ogni nuovo invio e di un retry esplicito. Una modifica di modello, condizioni o credenziale dell'endpoint richiede una nuova presa visione; anche una rotazione della cifratura dell'endpoint la invalida cautelativamente. Questa registrazione è separata dalla telemetria e non è un suo consenso. In managed, chi rilascia una modifica di provider o sub-responsabile deve aggiornare `disclosurePolicyVersion` in `packages/db/src/provider-disclosures.ts` prima di abilitarla; Mentat non rileva automaticamente cambiamenti esterni dei provider.

I test di integrazione usano endpoint locali controllati e un confine OAuth iniettato: non contattano OpenAI. Il collegamento effettivo, lo scambio e la revoca dei token, la disponibilità dei limiti e gli header di quota possono essere verificati solo con un account/provider reale; non sono attestati dai test automatici.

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
- `pnpm test:e2e` esegue ogni file `tests/e2e/*.spec.ts` in sequenza con un harness isolato (database, app, worker e codice bootstrap dedicati), così ciascun flusso browser è autosufficiente. Installare Chromium prima del primo avvio con `pnpm exec playwright install chromium` (CI usa `--with-deps`).
  Per diagnosticare una o più spec senza eseguire la suite intera: `pnpm test:e2e tests/e2e/B12-erasure-live.spec.ts` (si possono passare più percorsi o nomi di file).
  Se una spec richiede un harness dedicato o server/provider locali, avviarli in `test.beforeAll` e chiuderli in `test.afterAll`; anche preparazione CLI e fixture Git vanno negli hook. Il budget del singolo test resta dedicato al flusso browser, senza aumentare i timeout.
  La suite browser e Vitest compilano ciascuna una sola build Next di produzione per esecuzione, riutilizzata da tutti i web server del proprio worktree. Database e keyring restano isolati; la build appartiene al runner/global setup, che la rimuove anche alla terminazione, non ai singoli harness.
- `@mentat/testing` offre lo stesso harness per API, CLI e Playwright. Richiede `MENTAT_TEST_DATABASE_URL`, una URL amministrativa Postgres (ad esempio `postgres://postgres:postgres@127.0.0.1:5432/postgres`). Ogni harness crea un database PostgreSQL univoco (PID del processo e UUID), applica le migrazioni e lo elimina alla chiusura; non usa mai il database amministrativo per i test. Porte assegnate da `0`, database e keyring dedicati isolano processi paralleli sulla stessa sandbox.
- `@mentat/testing` offre lo stesso harness per API, CLI e Playwright. Richiede `MENTAT_TEST_DATABASE_URL`, una URL amministrativa Postgres (ad esempio `postgres://postgres:postgres@127.0.0.1:5432/postgres`). Ogni harness crea un database PostgreSQL univoco (PID del processo e UUID), applica le migrazioni e lo elimina alla chiusura; non usa mai il database amministrativo per i test. Porte assegnate da `0` e directory Next distinte isolano processi paralleli sulla stessa sandbox.
- Il clock di test si passa a `createTestEnvironment({ clock })`; il valore viene fissato per i processi web, worker e CLI. In produzione viene usato l’orologio di sistema.
- Un test CLI standalone usa `createTestEnvironment({ startWeb: false, startWorker: false })` e `environment.runCli(...)`. Il test API usa il client SDK e cookie di sessione, non query private al database.

## Protocollo pubblico di comandi, viste e flussi

`packages/contract/src` è la fonte condivisa degli schemi e dei tipi; `packages/sdk/src` li valida per ogni client pubblico. I ticket che aggiungono comandi, fatti o viste estendono questo contratto, senza introdurre ricevute, cursori o famiglie SSE parallele. I comandi di progetto implementati sono `POST /api/projects` (`create_project`) e `POST /api/projects/{projectId}/commands/activate_session`.

`create_project` riceve `topic` e `goal` con `expectedKnowledge` e `expectedCapabilities`, le risposte alle due domande iniziali; i fatti SSE e lo snapshot di `GET /api/projects/{projectId}` conservano entrambi i campi. La ricevuta `202 accepted` resta soltanto una conferma del comando e non contiene lo stato del progetto.

`propose_performances` avvia una proposta del Tutor a partire dagli obiettivi e dalle eventuali risposte diagnostiche; il risultato o l'errore arriva come fatto e nello snapshot, non nella ricevuta. `confirm_performances` salva la selezione con `expectedVersion`: lo stesso comando è idempotente e una versione superata richiede il riallineamento. Il vincolo di due–cinque riguarda esclusivamente la proposta, non la selezione del learner. Diagnosi e punto di partenza stimato sono contesto della generazione, non evidenza o progresso.
I controlli delle prestazioni restano disabilitati finché il progetto non è `ready`; la vista annuncia la preparazione, senza inviare comandi destinati al conflitto `project_not_ready`.


`generate_roadmap` acquisisce la versione delle prestazioni confermate e avvia il generatore configurato per `roadmap_generator`. La proposta e i suoi avvisi arrivano da snapshot e SSE; una richiesta di modifica avvia una nuova generazione sulla proposta precedente. `approve_roadmap` richiede la versione corrente, rivalida la struttura e conferma atomicamente proposta, prestazioni e avvisi. Le correzioni sono limitate a tre per ciclo; `roadmapRestarts` abilita al massimo una ripartenza con budget proprio. Gli output ricevuti e i contatori sopravvivono alla riconsegna, senza generare esercizi.
`request_roadmap_patch` richiede una modifica a una roadmap approvata con la versione di base; una revisione indica anche la versione della patch corrente. Il lavoro usa lo stesso recupero e budget del generatore roadmap. Snapshot e fatti riportano le operazioni, gli effetti e la struttura risultante calcolati dall'engine: la richiesta non applica la patch e non modifica la roadmap approvata.
`set_search_exclusion` salva la preferenza del progetto «Escludi dalla ricerca dagli altri progetti»; snapshot e fatto `project_search_exclusion_changed` riportano `excludeFromOtherProjectsSearch`. Il filtro è responsabilità del consumatore Tutor, non della persistenza Roadmap.

La mappa usa `layoutRoadmapMap` per disporre il grafo approvato e individuare archi transitivi nascosti nel solo disegno; il dettaglio legge tutti i prerequisiti e le proiezioni pedagogiche dallo snapshot, non dagli archi visibili.


`prepare_exercise` richiede un target della roadmap approvata e il livello: la ricevuta conferma solo l'accettazione. Snapshot ed eventi distinguono preparazione in corso, ammissione nel pool, `hold` e guasto; un nuovo tentativo richiede un nuovo comando. Generatore e risolutore richiedono configurazioni di modelli distinti; il risolutore riceve soltanto il testo e le opzioni senza soluzione. La traccia conservata comprende input, feedback, controlli e decisione: `validated` indica il processo completato, non una garanzia di verità.

`activate_session` riceve `commandId`, `expectedActivationVersion` e `nodeId`; per riprendere una sessione sospesa accetta anche `sessionId`. La versione è verificata sotto lock del progetto: nella stessa transazione il focus precedente viene sospeso, la destinazione attivata o ripresa, la versione incrementata e `session_switched` registrato. Un esercizio senza risposta blocca il cambio con `409 conflict`; una versione superata restituisce `409 stale` con lo snapshot da ricaricare. Lo snapshot include focus attivo e sospeso con le attività strutturate e i loro ID; le valutazioni tardive restano associate alla sessione d’origine e non cambiano il focus.
Per una roadmap approvata `activate_session` accetta `access: recommendation` oppure `learner_request`: quest'ultimo rappresenta «Prosegui comunque». Le concessioni dell'engine e le motivazioni `RelaxedUnlock` sono conservate insieme al cambio di focus; `focus.availability` e `focus.access` sono riportati sia nello snapshot sia in `session_switched`. Un'apertura non crea evidenze sui prerequisiti. Le classificazioni del pretest non sono ancora persistite; l'allineamento delle revisioni delle evidenze a stringhe arbitrarie appartiene a E05.

La vista di studio avvia una sessione vuota con `start_tutor` e invia testo con `send_tutor_message`: entrambi richiedono `commandId`, `sessionId` e `expectedActivationVersion`; il secondo conserva il testo UTF-8 originale. Serve una configurazione Tutor e la presa visione dell'informativa corrente. Il turno gira nell'API con pi-agent-core, senza acquisire posti worker; le chiamate e il costo osservato o stimato restano attribuiti al `modelConfigId`. `conversation_updated` contiene la conversazione della sessione interessata, lo snapshot quella attiva; `tutor_delta` e `turn_snapshot` sono provvisori e non avanzano il cursore. La chiusura della scheda non termina la sessione. Le azioni pedagogiche di questo percorso sono `ask`, `explain` ed `exercise`; una scelta non impedisce l'inserimento libero.

I turni Tutor hanno possesso esclusivo tramite lock advisory PostgreSQL su connessioni dedicate dell'API. Al riavvio, i turni accettati ripartono; quelli interrotti senza output completo diventano falliti e richiedono un nuovo messaggio esplicito (nessun reinvio automatico dall'esito incerto). Un'azione già validata viene salvata nell'attempt prima della conferma e recuperata senza un'altra invocazione. I fatti tardivi restano nella sessione d'origine; soltanto quelli della sessione attiva sostituiscono la conversazione visibile. Gli attempt Tutor conclusi partecipano alla scadenza tecnica di 90 giorni e, per accesso subscription, allo stato personale del provider; la chat distingue ricollegamento richiesto, quota esaurita e provider occupato.

Il recupero durevole comprende anche l'azione Tutor `exercise`: azione, voce di conversazione e somministrazione vengono confermate nella stessa transazione, senza ripetere una somministrazione già completata. L'evento `exercise_administered` mantiene come causa il comando Tutor originale; non viene emessa una seconda ricevuta di somministrazione.

Il Tutor può leggere nodi con `read_node`: il risultato è contestuale al progetto e non cambia il progresso. Il limite è cinque letture per turno, quindici con repository importato; `tutor_reads` annuncia le letture provvisorie e la conversazione conserva un riepilogo espandibile. `tutorCorrections` in `config/limits.json` fissa il numero di risposte respinte prima del guasto (default tre). `retry_tutor` riprende dal contesto salvato senza reinserire il messaggio del learner.
`tutorPartialSaveMs` in `config/limits.json` controlla il checkpoint del testo provvisorio (default 1000 ms): il buffer viene salvato in ordine, senza scrivere per token, e svuotato prima della validazione finale. Solo `presentation.message` di uno strumento riconosciuto e ammesso entra nel flusso; testo libero, artefatti e riferimenti al codice non sono provvisori. I ritiri vengono consegnati anche se correzione e commit terminano fra due poll SSE; il fatto finale sostituisce il provvisorio. La riconnessione recupera prima i fatti e poi uno snapshot assoluto del turno ancora aperto, senza avanzare il cursore per i provvisori. I delta hanno posizione UTF-16 e i client ignorano le duplicazioni. Le live region della conversazione contengono soltanto messaggi completi e cambi di stato.

### Diagrammi e grafici fissi

`presentation.artifacts` riceve richieste `{ type: 'diagram' | 'chart', goal }`. Il messaggio del Tutor e i lavori si salvano insieme; la chat resta disponibile mentre il worker usa il ruolo `artifact_generator`. Il suo strumento `submit_artifact` restituisce `{ type, source, semanticSummary }`, con JSON Vega-Lite serializzato in `source` per i grafici. Solo il sorgente accettato e l'SVG controllato raggiungono snapshot e storico; il risultato sostituisce il segnaposto nel messaggio originario. Tre chiamate complessive per artefatto, poi nota e solo testo.

`packages/artifacts` contiene policy, controllo delle espressioni compilate ed esecuzione Vega con interprete e loader senza caricamenti. Pele 1.13.0 è fissata identica in web e worker; le sole classi di tema sono `highlight`, `muted`, `warning`. I controlli girano in un figlio Node usa-e-getta con 256 MB, code-generation disabilitata e SIGKILL dopo 15 secondi. `config/limits.json` configura i limiti `diagram`, `chart` e `chartMaxCalculatedRows`. `mentat capabilities --json` e l'API amministrativa riportano `staticArtifacts` con il motivo se il controllo isolato non parte.

Il server emette CSP con nonce per gli script di Next, senza `unsafe-eval` né script inline non autorizzati; in sviluppo React segnala che alcune funzioni di debug basate su eval non sono disponibili. Le descrizioni e «Controllato che funzioni, non che sia corretto» accompagnano ogni artefatto. Verifica mirata: `pnpm exec vitest run tests/T06-acceptance.test.ts packages/artifacts/src` e `pnpm test:e2e tests/e2e/T06-artifacts.spec.ts`.

`artifact` con `{ type: 'interactive_chart', goal }` crea un `static_artifacts` di tipo `interactive_chart` (stesso lavoro, ruolo `artifact_generator` e controlli del figlio isolato). Il generatore scrive Vega-Lite con da 1 a 3 `params` legati a slider (`range`) o menu (`select`); checkbox, selezioni e legami alle scale sono respinti. `validateInteractiveChart` (`packages/artifacts/src/chart-runtime.ts`) esegue il campione deterministico di `chart-sample.ts`, controlla gli stati rotti in ogni stato e confronta le firme dei soli mark dei dati (assi e legende non contano: il dominio delle scale va fissato). Dopo tre tentativi falliti si prova il grafico fisso con lo stesso obiettivo (altri tre tentativi, contatore `attempts` fino a 6), poi il solo testo, sempre con nota. La misura `artifact_checked` registra numero di stati e `compileMs/parseMs/statesMs/renderMs`; l'esito dichiara solo «supera il campione deterministico».

Nel browser `openInteractiveChart` ricalcola con lo stesso compilatore e interprete, senza chiamare il modello. I valori scelti passano da `record_artifact_interaction` (`{ artifactId, values }`) e diventano `artifact_events` con `chart_id`; lo snapshot espone `values` e `version` dell'ultimo evento, e quindi anche il contesto del Tutor, mai evidenza. Verifica mirata: `pnpm exec vitest run tests/T08-acceptance.test.ts tests/T08-interactive-chart.test.ts packages/artifacts/src` e `pnpm test:e2e tests/e2e/T08-interactive-chart.spec.ts`.

`artifact` con `{ type: 'predict', question, options, reveal }` (2–5 opzioni distinte; `reveal` = `{ text, artifacts?, chart? }`) pubblica un `tutor_blocks` di tipo `predict` nella stessa transazione del messaggio; diagrammi, grafici fissi e grafico interattivo del reveal sono `static_artifacts` con `block_id` e `reveal_index`, generati e controllati come gli altri. Finché non c'è la prima scelta lo snapshot (e quindi anche `conversation_updated` e la storia degli eventi) contiene solo domanda e opzioni: né testo del risultato, né gli artefatti (nemmeno il loro stato), e `record_artifact_interaction` sui loro identificativi risponde 404. La scelta è `record_artifact_interaction` con `{ artifactId, choice }` (opzione contata da 1): diventa l'`ArtifactEvent` `prediction_chosen` (versione 1, indice univoco parziale nel database); lo stesso `choice` con un altro `commandId` risponde con la stessa versione senza nuovo evento, una scelta diversa risponde `409 prediction_locked`. Dopo la scelta lo snapshot aggiunge `choice`, `version` e `reveal` (con i visuali o la loro nota di ripiego) e la `semanticSummary` comprende scelta e testo del risultato. Il Tutor vede `choice`/`version` solo nel contesto successivo, mai come evidenza. La UI (`PredictBlock` in `apps/web/app/tutor-block.tsx`) mostra il blocco bloccato solo dopo la conferma del server e non salva stati locali. Verifica mirata: `pnpm exec vitest run tests/T13-acceptance.test.ts tests/T13-predict.test.ts packages/llm/src/tutor-tools.test.ts` e `pnpm test:e2e tests/e2e/T13-locked-prediction.spec.ts`.

Ogni visuale del reveal mostra, dopo la scelta, anche le citazioni dalla copia (`codeRefs` della richiesta, G12) con `CodeCitations`, come i visuali fuori dai blocchi. `EntryArtifacts` (`apps/web/app/tutor-block.tsx`) è l'unico punto che sceglie come mostrare gli artefatti di una voce Tutor: la conversazione e il pannello «Spiegami di nuovo questo» del pretest/test-out lo usano entrambi, perciò una `predict` (o `steps`, `compare`, un visuale) in risposta a quella richiesta si sceglie e si blocca nel pannello da cui è stata chiesta, senza aprire prove né produrre evidenze. Prove: `pnpm test:e2e tests/e2e/FIXT13-reveal-citations.spec.ts` e `pnpm test:e2e tests/e2e/FIXT13-explain-again-predict.spec.ts`.

Un guasto del provider lascia una voce pedagogica «risposta interrotta» attenuata e ammette una sola ripetizione automatica, distinta dalle correzioni. Le letture confermate sono salvate sul turno e riusate anche da `retry_tutor`. I rifiuti certi mostrano un `provider_busy` provvisorio associato al `turnId` e attendono al massimo 60 secondi complessivi; gli errori di account, quota e configurazione hanno messaggi distinti nello snapshot. Il testo delle interruzioni rimane nella conversazione dopo la scadenza dei contenuti tecnici degli attempt.

Alla ripartenza dell'API un turno con output pedagogico valido conservato in `provider_attempts.raw_output` completa il commit senza invocare il provider né creare un'interruzione. Un'invocazione rimasta `sending` senza output diventa invece `uncertain`: conserva il checkpoint come voce pedagogica e richiede un nuovo comando esplicito. Il lock advisory per sessione impedisce invocazioni concorrenti anche nel passaggio fra turni; un'azione già confermata non viene ripetuta.

Il giro di «La domanda non è chiara» (`ask_exercise_clarification`, `runClarificationTutor` in `packages/llm/src/clarification-agent.ts`, eseguito dal processo web in `apps/web/src/lib/exercise-clarification.ts`) non è un turno della conversazione: nessuna voce, nessun turno, nessuna coda, nessuna evidenza. Al modello è offerto il solo `explain`; `ask`, `artifact`, `exercise`, `next` o più chiamate nella stessa risposta non vengono eseguite e tornano al Tutor con il motivo (`blocked_in_clarification`, `multiple_calls`), nel budget di correzioni del giro (esaurito il quale solo quel giro è `failed`, e il learner può chiederne un altro). Il contesto è `learnerItem` (testo, opzioni senza `correct`/`distractorRationale`, niente `hints`, `referenceAnswer`, criteri, `acceptedAnswers`, `correctOptionId`), la domanda e i giri già spiegati; la bozza non vi entra. I giri sono senza tetto e non toccano il conteggio degli `explain` ordinari. L'esito successivo porta `dopoChiarimento` nel contesto del turno Tutor di ritorno (T09). Conteggio e testi dei giri sono dati pedagogici dell'item (`exercise_clarifications`, cancellati con sessione/progetto), mai campi di log o misure operative. Verifica mirata: `pnpm exec vitest run tests/T11-acceptance.test.ts tests/T11-clarification-round.test.ts tests/T11-learner-item.test.ts` e `pnpm test:e2e tests/e2e/T11-clarification-round.spec.ts`.

`send_tutor_message` restituisce subito `200 completed`, con `refs.entryId`, `refs.turnId` e sequenza del messaggio. Durante un turno il log conserva `delivery: queued`; alla conclusione non-exercise tutti i messaggi disponibili passano insieme al turno successivo, nell'ordine delle sequenze server. Non entrano nel contesto dell'invocazione già aperta. Un guasto li lascia in coda fino a `retry_tutor` o a un nuovo messaggio; un esercizio li trattiene fino al primo turno dopo il suo esito/guasto. `replyToEntryId` collega soltanto il primo messaggio successivo a una `ask`, mai quelli che la precedono.

`rephrase_tutor_entry` («↻ Riformula», T15) richiede `commandId`, `sessionId`, `expectedActivationVersion`, `entryId` (un messaggio non interrotto del Tutor della stessa sessione, altrimenti `404`) e `choice` (`shorter`, `example`, `diagram`, `detailed`; altro valore `400`, quindi «mostrami il codice» resta della lettura repository). Riusa la meccanica di `send_tutor_message`: registra un messaggio dell'utente con il testo `↻ <scelta>` («più breve», «con un esempio», «con un diagramma», «più dettagliata») e le colonne `tutor_entries.rephrase_of`, `rephrase_choice`, `rephrase_at` (migrazione `0032_T15_rephrase.sql`; `rephrase_at` è l'ora del comando, dal clock iniettato), ed è accodato dietro un turno in corso come ogni messaggio. Durante un esercizio, o mentre il Tutor ne sta preparando uno, è rifiutato con `409 exercise_answer_required` e non aggiunge nulla: ↻ non è una via di aiuto alternativa; durante la preparazione di un artefatto resta ammesso. Il turno che risponde (`readRephraseIntent`: l'ultimo messaggio consegnato è una scelta senza risposta) è in `rephrase` per l'ingranaggio di `judgeTutorResponse`, che ammette solo `explain` (`blocked_in_rephrase`); la spiegazione porta `rephraseOf` verso l'originale, che resta identico, e non entra nel conteggio delle `explain` ordinarie consecutive. «Con un diagramma» è una normale `explain` con `presentation.artifacts` di tipo `diagram`, cioè il percorso reale `requestStaticArtifacts`. Il contesto del Tutor riceve `richiesta_riformulazione: { scelta, messaggioOriginale }` e, se nella finestra c'è almeno una scelta, `riformulazioni_recenti: { giorni, scelte: { <etichetta>: n } }`, contate dal codice sulle scelte dell'account in tutti i progetti, quella in corso inclusa. Lo snapshot espone `rephraseOf` (messaggi di scelta e spiegazioni) e `choice` (solo scelte). La finestra è `rephraseWindowDays` in `config/limits.json` (default 30, intero ≥ 1; `createTestEnvironment({ rephraseWindowDays })`). Nella UI il controllo ↻ («Riformula», menu con le quattro forme) è sempre visibile sotto l'ultimo messaggio del Tutor, anche su telefono, e compare sui precedenti con mouse o focus (opacità, mai `display:none`); sparisce durante un esercizio.

`stop_turn` richiede `commandId`, `sessionId`, `turnId` e `expectedActivationVersion`. Compete col commit dell'azione sotto lo stesso lock progetto: il primo commit prevale. Lo stop conserva il checkpoint come «risposta interrotta · fermata da te», interrompe l'invocazione e avvia l'eventuale coda; un turno concluso restituisce «turno già concluso», senza nuovo fatto. Il controllo «Ferma» accanto al composer e la scorciatoia Alt+. riguardano solo il Tutor. Invii da tastiera durante un'altra richiesta pendente non sono ignorati.

Nei progetti con copia repository corrente il registro aggiunge `list_files({ path, pattern? })`, `read_file({ path, startLine?, endLine? })` e `search_code({ query, regex?, path? })`. Tutti condividono il tetto di 15 letture, non chiudono il turno e passano risultati delimitati al solo provider configurato; le fonti repository in `tutor_reads` hanno prefisso `repository:`. `createRepositoryReader` in `@mentat/db` è l'adattatore comune, filtrato per account, progetto non archiviato e copia corrente: mostra esclusioni e alias, limita le letture a 300 righe e la ricerca pg_trgm a 50 risultati sui soli file canonici.

Gli stessi tre strumenti leggono anche la cartella `allegati/` con gli allegati **attivi** del progetto (G14), anche senza repository: `createRepositoryReader` espone `hasSources()` (copia o allegati attivi, decide se gli strumenti si offrono), `available()` (solo la copia: governa budget e prompt del repository) e `activeAttachments()` (elenco passato come `attachments` al contesto di Tutor, generatore Roadmap, generatore e risolutore degli esercizi). Con soli allegati il tetto per turno resta 5 (15 solo con una copia). Una citazione di allegato è `{ path, kind, startLine, endLine, content, source: { sourceKind: 'attachment', attachmentId, digest, derivation: 'quoted_passage' } }` senza `snapshotId`; negli item del pool lo stesso `source` sta in ogni `codeExcerpts`, e un item che cita solo allegati si ancora a quell'identità invece che a uno snapshot. Gli item già ammessi non cambiano mai: l'allegato entra solo nelle generazioni successive.

`send_tutor_message` accetta `attachments: [{ name, contentBase64 }]`: messaggio e file sono accettati nella stessa transazione (anche se il messaggio va in coda) o rifiutati insieme con 422 `attachment_refused` (`file`, `reason`). `decideAttachments` in `@mentat/engine` applica testo UTF-8 senza byte nulli e i limiti `attachments` di `config/limits.json` (1 MB per file, 10 per messaggio, 20 MB attivi per progetto). I byte stanno in `repository_contents` (indice pg_trgm condiviso), i metadati in `project_attachments` con percorso `allegati/…` e stato `active|archived|deleted`; lo snapshot espone `attachments` e il fatto permanente `hadAttachments` solo dopo il primo allegato, e `contentUrl` restituisce l'originale esatto. Chi crea derivati di un allegato usa `AttachmentSourceRef` con lo stesso `attachmentId` e la propria `derivation`.

Il generatore Roadmap usa lo stesso registro e conserva i risultati delle letture nelle tracce `provider_attempts`, senza consumare le correzioni delle proposte. Un primo import in corso, fallito o annullato blocca la roadmap dal codice. `referenceFacts` verifica file, cartelle e righe prima della validazione Roadmap e dell'approvazione; riferimenti errati rientrano nei budget ordinari di correzione e ripartenza prima del ripiego finale con avvisi. La proiezione `repository_contents.search_text` e il suo indice sono eliminati insieme al contenuto dalla cancellazione mirata del progetto; cancellare una sessione elimina letture e tracce del turno senza eliminare la copia condivisa dal progetto.

`RepositoryReader.resolveReferences` verifica ricorsivamente `codeRefs` e `codeRef` nelle strutture validate, restituendo soltanto citazioni prese dalla copia (percorso, snapshot, intervallo e contenuto) oppure un errore correggibile. Presentazioni e richieste di artefatti passano dallo stesso controllo; `submit_artifact` ammette riferimenti facoltativi, verificati prima del commit del risultato. I blocchi tour non sono ancora eseguibili: il risolutore è già indipendente dalla posizione del riferimento.

Le citazioni sono dati pubblici della conversazione in `tutor_entries.citations` e `static_artifacts.citations`, non estratti dei log tecnici: compaiono solo nei fatti confermati e vengono cancellate con la sessione o il progetto, comprese le copie negli eventi. Il display elimina il solo BOM iniziale e il CR a fine riga, conserva gli spazi e la numerazione originale. Il collegamento apre `/projects/{projectId}/repository?path=...`, lettura autenticata della copia corrente; il frammento nella conversazione resta quello conservato. Prove mirate: `pnpm exec vitest run tests/G12-acceptance.test.ts` e `pnpm test:e2e tests/e2e/G12-citations.spec.ts`.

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

- `GET /api/projects` restituisce riepiloghi con `asOfSeq`; `GET /api/projects/{projectId}` restituisce lo snapshot corrente con `asOfSeq` e focus attivo/sospeso, comprese le attività strutturate. La query SQL che legge vista, focus e ultima sequenza è una singola lettura MVCC coerente. Il primo render server di `/` usa lo stesso riepilogo del progetto, non uno stato duplicato lato browser.
- Dopo il primo snapshot, aprire il flusso con `after=<asOfSeq>`. Così ogni fatto committato fra GET e apertura SSE resta recuperabile.
- `GET /api/projects/{projectId}/events/history?before=<seq>&limit=<n>` legge i fatti autoritativi, non l’indice temporaneo di consegna. `before` è esclusivo; `limit` predefinito 50, massimo 100. Ogni pagina restituisce eventi in ordine crescente di `seq`; `nextBefore` è la sequenza più vecchia della pagina se esistono fatti precedenti, altrimenti `null`. Passarlo come `before` per la pagina precedente.

### SSE confermati, provvisori e di controllo

Aprire un solo `EventSource` per progetto e scheda su `GET /api/projects/{projectId}/events?after=<asOfSeq>&protocol=1`, autenticato con il cookie di sessione e autorizzato sul proprietario. `after` serve all’apertura iniziale; nelle riconnessioni automatiche prevale `Last-Event-ID`. La disconnessione non annulla il lavoro server-side. Dopo `resync`, il client chiude il flusso, legge un nuovo snapshot e lo riapre dal nuovo `asOfSeq`.

| Famiglia | Involucro e trasporto | Regola |
| --- | --- | --- |
| Fatto confermato | SSE `id: <seq>`, `event: <type>`; dati `{ v, seq, eventId, projectId, sessionId?, type, occurredAt, recordedAt, causedBy?, refs, data }` | `type` è un fatto al passato registrato in `ProjectEventSchema`; `refs` identifica gli oggetti. `data` è la vista completa e corrente dell’oggetto da sostituire, non una patch/diff. Ogni variante associa il fatto al proprio schema di vista. |
| Aggiornamento provvisorio | SSE `event: provisional`, senza `id`; `kind`, `projectId`, `afterSeq` e `turnId`/posizione o `workId`/posizione | `tutor_delta`, `tutor_retracted`, `turn_snapshot`, `tutor_reads` (fonti lette nel turno), `work_delta`, `work_retracted`, `work_snapshot`, `work_interrupted`, `provider_busy` (con `waitSeconds`) e `work_progress` (con `elapsedSeconds`) non sono fatti e non avanzano il cursore. |
| Controllo | `resync`, `client_outdated`, `closed`; `retry: 3000` e commento ping `: ping` ogni 15 secondi | Cursore scaduto/sconosciuto, buco nell’indice o tipo sconosciuto richiedono `resync`; una versione/protocollo incompatibile richiede `client_outdated`. `closed` termina la connessione senza ripresa. |

`causedBy`, quando presente, è il `commandId` che ha causato il fatto. Un provvisorio non può sostituire il fatto: quando il lavoro è confermato, il client aggiorna la vista dal fatto/SSE oppure, in caso di riallineamento, dallo snapshot. Un delta non ancora persistito non è recuperabile; alla riconnessione il producer invia uno snapshot del testo salvato, e un'interruzione conserva soltanto l'ultimo testo persistito. I tipi e le viste sono versionati in `contract`; aggiungere una variante al contratto aggiorna anche l’elenco usato dall’SDK per ascoltare i nomi di evento.

`session_switched` usa `ProjectSessionFocusSchema` come vista completa: versione, sessione attiva e sessioni sospese con gli esercizi conservati. L’esito di un esercizio completato su una sessione sospesa viene invece pubblicato sul suo `sessionId`; il client rilegge lo snapshot e non riattiva quel focus.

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

### Archiviazione, ritiro e cancellazione

`POST /api/projects/{projectId}/commands/archive` è un comando idempotente: la ricevuta dichiara che i dati restano conservati e sono esclusi dall’uso ordinario. Gli elenchi, gli snapshot, lo storico e le nuove connessioni SSE non includono progetti archiviati nelle letture ordinarie; elenco, snapshot e storico ammettono la scelta esplicita `includeArchived=true`.

`object_lifecycle_events` è un registro append-only e senza contenuti: conserva solo progetto, tipo e ID dell’oggetto, transizione, ID comando e data, così un restore può riapplicare lo stato. Le transizioni ripetute nello stesso stato non aggiungono righe. L’archiviazione non riscrive fatti, risposte o identità pedagogiche.

Non confondere le operazioni: archiviare conserva i dati ma li esclude dall’uso ordinario; ritirare un item del pool lo esclude da nuove somministrazioni senza cancellare lo storico; cancellare rimuove dati e derivati secondo l’operazione esplicita di cancellazione. L’azione di archiviazione si presenta come «Archivia» o «Rimuovi dalla vista», mai come cancellazione definitiva.

La vista tester usa `GET` e `PATCH /api/account/tester-view`, autenticati con il cookie della sessione e vincolati all'account di quella sessione. Solo l'amministratore self-hosted può cambiare `testerViewEnabled` tramite `PATCH /api/admin/accounts/<accountId>`; l'abilitazione non concede accesso ai dati. La vista è inattiva per default: le risposte inattive contengono solo stato, e il pannello arriva soltanto dopo l'attivazione del titolare. Un eventuale `accountId` nella query deve coincidere con quello della sessione; un altro identificativo riceve 404. POST, snapshot e SSE ordinari non aggiungono diagnostica, e la vista non dipende dalla telemetria esterna.

Per l’account personale, `/account` mostra browser/dispositivo e ultimo utilizzo senza indirizzi IP completi, consente di revocare una singola sessione o tutte e registra i reset e gli accessi con password temporanea. Un cambio password mantiene la sessione corrente e chiude le altre. In self-hosted, `PATCH /api/admin/accounts/<accountId>` sospende o riattiva l’account; l’autenticazione API e il worker controllano lo stato attivo prima di autorizzare una sessione o completare un lavoro.

## Aggiungere un lavoro worker

Registrare nel comando uno stato di lavoro persistente e la sua identità prima dell’invio. Aggiungere il nome di coda e il dispatcher in `apps/web/src/lib/runtime.ts`, quindi il gestore idempotente in `apps/worker/src/main.ts`. Il gestore registra avvio, tentativi, esito e sequenza nella stessa transazione che conferma il fatto; una riconsegna non deve ripetere effetti già committati. L’app accoda anche i lavori accettati non ancora inviati dopo un riavvio. Verificare l’intero percorso dal comando API, non invocare il worker direttamente nel test.

La coda si sceglie per `work_type` (`queueForWorkType` in `packages/db`): un nuovo tipo non rientra in `dispatchPending` di `create_project`. I lavori di valutazione reclamano e inseriscono il messaggio pg-boss nella stessa transazione; rinnovano il token di possesso a ogni acquisizione e confermano il risultato solo se token, ciclo e versione coincidono; vedi `docs/architecture/assessment-commit.md`. Chi estende il worker ai test di crash usa `environment.killWorkers()` e `environment.startWorker()`.

## Fermare, aggiornare e riprendere

Prima di aggiornare l’istanza prendere un dump con `mentat dump` (sopra) e usare il fermo completo: `docker compose pull && docker compose down && docker compose up -d`; i volumi (`mentat-data`, `mentat-keyring`, `mentat-exports`) restano. Il servizio Compose `update` esegue `mentat update` prima di app e worker, che partono solo se termina con successo: applica le migrazioni sotto lo stesso advisory lock di `pnpm db:migrate` (un secondo aggiornamento concorrente attende e non trova nulla da applicare), rifiuta se un processo di un'altra versione ha un heartbeat in `runtime_heartbeats` più recente di 30 secondi, rifiuta uno schema più nuovo della versione (il downgrade passa soltanto da `mentat restore` del dump preso prima dell'aggiornamento), verifica che file della chiave e archivi di export siano rimasti intatti. Non prende alcun backup (`backup: "not_performed"`) e non esegue la suite dei modelli: segnala `modelsReverificationRequired`, da seguire con `mentat models verify`. Web app e worker con uno schema più vecchio attendono l'aggiornamento senza dichiararsi pronti (`/ready` 503); con uno schema più nuovo escono con errore. La app riceve `SIGTERM`/`SIGINT`, registra `WEB_DRAINING`, resta raggiungibile per un secondo per smaltire i controlli operativi, poi chiude le connessioni e le risorse. Durante il drain `/health` continua a rispondere `200` finché il processo è vivo, `/ready` risponde `503` e le richieste che modificano `/api/...` ricevono `503 server_draining`. Gli SSE attivi ricevono `closed` con `reason: server_shutdown`; alla riconnessione il browser legge uno snapshot e riapre il flusso dal suo `asOfSeq`.

Il worker registra `WORKER_DRAINING`, interrompe il dispatcher e chiede a pg-boss di completare i lavori attivi con un limite di 60 secondi. Compose concede 70 secondi al worker e 20 alla app prima dell’arresto forzato. Un arresto forzato lascia i lavori recuperabili: gli attempt `sending` diventano `uncertain` (nessuna evidenza parziale e nessun rilancio automatico quando vietato dal ruolo); gli output `received` riprendono la validazione/commit senza una nuova richiesta provider; il lavoro già completato riusa il commit e non riapplica evidenze o progresso. Risposte e difficoltà già persistite si riprendono dallo snapshot. Un comando browser senza ricevuta conserva in storage locale payload e `commandId`; il retry dopo il riavvio riusa quell’identità, così un commit già avvenuto restituisce la stessa ricevuta.

Per controllare una verifica di modello interrotta o ripresa, usare `docker compose exec -T app pnpm mentat models status --id <verification-id>` oppure `GET /api/models/verify/<verification-id>`. Attesi nei log: `WEB_DRAINING`/`WORKER_DRAINING` al segnale e i rispettivi `WEB_READY`/`WORKER_READY` dopo il riavvio.

## Salute e stato operativo

`/health` risponde `ok` finché il processo web vive; `/ready` risponde `ready` solo con database raggiungibile e schema uguale alle migrazioni della build, altrimenti 503 `not ready`. Nessuno dei due richiede autenticazione e nessuno dice altro oltre a questo. Compose usa `/ready` come healthcheck della app; il worker ha un healthcheck sul proprio heartbeat (`MENTAT_HEARTBEAT_FILE`, toccato a ogni heartbeat scritto nel database, sano se più recente di 30 secondi).

Lo stato operativo aggregato si legge da `/admin` (regione «Stato operativo», pulsante «Aggiorna lo stato»), da `GET /api/admin/status` (solo amministratore) e da `docker compose exec -T app pnpm mentat status` (in parole) o `mentat status --json` (lo stesso oggetto dell'API). Interpretazione:

- **Stato complessivo** `ready` (pronto), `degraded` (serve le richieste ma una parte non funziona: worker non attivo, un ruolo provider degradato, chiave master non pronta), `not_ready` (database irraggiungibile o schema diverso dalla build). Le capacità disattivate non degradano lo stato: disattivano la sola funzione, con il motivo.
- **Database**: raggiungibile o no; schema `compatible`, `older` (in attesa di `mentat update`), `newer` (questa versione non lo serve: si torna indietro solo con `mentat restore`), con migrazioni applicate e attese.
- **Worker**: dalla tabella `runtime_heartbeats` (app web e worker scrivono un heartbeat ogni 10 secondi, rimosso all'arresto ordinato). `running` (attivo) se un worker ha un heartbeat più recente di 30 secondi; `stale` (fermo, heartbeat scaduto) se restano solo heartbeat scaduti, cioè un processo terminato senza arresto ordinato; `stopped` (fermo) se non ce ne sono. Un processo appena ucciso resta fresco fino a 30 secondi.
- **Code**: lavori in attesa per tipo (`work_type` dei lavori di progetto, `data_export`, `model_verification`) con l'età del più vecchio; lavori del worker falliti e invocazioni provider dall'esito incerto (richiesta partita, risposta ignota).
- **Provider** per ruolo: `ok`, `degraded` (l'ultima invocazione reale della configurazione attiva è un guasto del provider, o l'ultima verifica è fallita senza invocazioni riuscite dopo), `not_configured`; con l'ultima verifica e l'ultimo errore, scritto da Mentat dalla classe del guasto e dallo stato HTTP, mai il testo del provider.
- **Chiave master**: stato della chiave e numero di credenziali cifrate; con la chiave assente, illeggibile o errata l'app si avvia, le funzioni che usano le credenziali sono elencate come bloccate e il motivo indica `mentat secrets recover --reload` o `mentat secrets recover --discard --confirm=DISCARD_CREDENTIALS`.
- **Build** (versione, commit, sorgente senza credenziali nell'URL) e **Capacità** (disponibile o disattivata, con motivo).

La vista contiene solo conteggi, stati, versioni e istanti: nessun identificativo di learner o progetto, email, argomento, risposta, prompt, progresso, esportazione, diagnostica individuale o credenziale. Non è la vista operativa del tester (I12).

All'avvio app e worker controllano prima build e limiti (`MENTAT_BUILD_INFO_FILE`, `MENTAT_LIMITS_FILE`): un file mancante o invalido è un errore fatale che nomina il file, con uscita 1. Un database irraggiungibile fa attendere con attese crescenti (1, 2, 4… fino a 30 secondi, nel log «nuovo tentativo tra N s»); credenziali del database rifiutate sono un errore fatale. Un guasto che termina il processo lo fa ripartire Compose (`restart: unless-stopped`); il worker riprende i lavori come in «Fermare, aggiornare e riprendere».

Prima di aprire l'istanza ad altri learner: `mentat status` in stato `ready`, con worker attivo e chiave master pronta; ogni ruolo usato configurato e verificato (`mentat models verify`); backup di dump e chiave master provato con un restore; SMTP configurato se servono reset della password ed email; `MENTAT_PUBLIC_URL` e HTTPS davanti all'app. Restano da fare, e non risultano da nessun controllo di Mentat: una revisione di sicurezza indipendente, una valutazione di conformità normativa dell'istanza e una prova con uno screen reader vero; i test automatici controllano solo nomi accessibili, tastiera e stati detti in parole.

## Aggiungere una migrazione

Aggiornare lo schema Drizzle in `packages/db/src/schema.ts` e aggiungere una migrazione SQL incrementale con prefisso numerico in `packages/db/migrations/`. Le migrazioni vengono applicate in ordine sotto advisory lock e registrate in `mentat_schema_migrations`; sono atomiche e non vanno riscritte dopo l’uso. Verificare `pnpm db:migrate` su un database temporaneo creato dal harness e includere la migrazione nei test API. Compose applica le migrazioni con il servizio `update` (`mentat update`) prima di avviare app e worker.

## Verificare un provider

Un operatore self-hosted collega prima le credenziali d’istanza con `mentat credentials set-instance`; API key ed endpoint sono letti da stdin e restano cifrati nel vault. `mentat models configure --request-json '<configurazione TypeBox>'` collega gli ID delle credenziali a un ruolo e salva una configurazione immutabile, identificata dal contenuto e dalla versione di pi-ai. `mentat models list` mostra solo metadati sicuri.

La sostituzione di un endpoint crea una nuova versione cifrata e una nuova configurazione sperimentale per ogni ruolo che lo usa: la verifica precedente non vale per il nuovo server. Le configurazioni storiche conservano il riferimento alla versione precedente dell'endpoint.

La verifica è esplicita: `mentat models verify [ruolo] [--model-config-id <id>]` accoda la verifica approvata dall’operatore per il ruolo indicato; senza ruolo, accoda una verifica per ciascun ruolo configurato. Non parte all’avvio né viene annullata dalla disconnessione del client. `mentat models status --id <verification-id>` legge lo snapshot. Le API amministrative corrispondenti sono `POST /api/models/configurations`, `GET /api/models/configurations`, `POST /api/models/verify` (con `approved: true`) e `GET /api/models/verify/<verification-id>`. `POST /api/models/verify` accetta opzionalmente `projectId`, soltanto per un progetto dell’amministratore, per trasmettere la preview operativa del lavoro nel flusso di progetto. La preview usa `workId`, non una voce Tutor; `failed` e `uncertain` rendono recuperabile `interruptedResponse` nello snapshot amministrativo. Le configurazioni e gli snapshot non contengono ID delle credenziali; il raw output resta soltanto nell’archivio interno degli attempt.

Il worker crea l’attempt persistito prima della richiesta pi-ai, disattiva i retry SDK e conserva risposta grezza e usage prima della validazione. Il testo parziale viene salvato nell’attempt circa ogni secondo e non ottiene una sequenza di progetto. Una disconnessione del client non passa un segnale di cancellazione al provider. Le risposte con rifiuto certo sono riprogrammate secondo `waitAfterRejection`; i contatori di ruolo derivano dagli attempt persistiti, così una ripartenza non ripete un esito `uncertain`.

### Revisioni di prompt e regole e gate delle modifiche

Ogni ruolo ha una revisione dei prompt e dei contratti degli strumenti (`ROLE_PROMPT_REVISIONS` in `packages/llm/src/prompt-revisions.ts`; per il Tutor anche `TUTOR_RULES_REVISION`, le regole del loop; per il Reviewer `REVIEWER_PROMPT_VERSION`). Chi cambia ciò che il modello di un ruolo legge o deve rispondere incrementa la revisione del ruolo; il file elenca i moduli coperti da ciascuna. `tests/T25-prompt-revision-hashes.test.ts` lega ogni revisione all'hash dei testi e degli schemi di quei moduli (per le regole, dell'intero `packages/engine/src/tutor-turn.ts`): un testo cambiato senza revisione nuova lo fa fallire, con il messaggio di cosa fare; la revisione nuova si registra con il suo hash, mai cambiando un hash già registrato. La revisione entra nel `modelConfigId` (tranne quella del Reviewer, registrata su ogni sua verifica): all'avvio web e worker portano la configurazione attiva del ruolo sotto la revisione nuova, con un identificativo nuovo e lo stato sperimentale («da riverificare»); le informative provider già accettate restano valide. Il Reviewer torna sperimentale all'avvio quando la sua ultima verifica conclusa è stata fatta con un'altra versione del prompt. Le configurazioni salvate prima di T25 conservano il loro stato solo finché la revisione del ruolo è quella iniziale (`T25_BASE_REVISIONS`). Web e worker si aggiornano insieme: con versioni miste ogni avvio riporterebbe il ruolo sulla propria revisione.

`mentat models revisions` stampa le revisioni correnti (JSON per ruolo). `mentat models gate --base-revisions-json '<JSON di models revisions sul ramo base>'` confronta con la base: sono pertinenti i ruoli con revisione diversa, e per ciascuno serve un esito valido (`adatto` o `limitato`) dell'ultima verifica conclusa della configurazione attiva sotto la revisione proposta. Il rapporto JSON (`status: open | blocked`, `roles[].requirement: satisfied | missing | stale | failed`) va su stdout; con il gate bloccato l'uscita è 1. Il gate legge soltanto il database dell'istanza su cui si è verificato: non avvia verifiche, non legge credenziali, non chiama provider; senza ruoli pertinenti non apre nemmeno il database. La suite con modelli reali resta da lanciare con approvazione o `mentat models verify <ruolo>`; i test deterministici restano quelli della CI.

## Distribuzione e capacità

L'immagine usa Node 24 e include Git; app e worker condividono la stessa immagine. Per una build rilasciabile passare il commit effettivo, e per un fork il proprio repository:

```sh
MENTAT_SOURCE_COMMIT="$(git rev-parse HEAD)" \
MENTAT_SOURCE_URL="https://example.org/organizzazione/fork" docker compose build
docker compose up -d
docker compose exec -T app pnpm mentat build-info
docker compose exec -T app pnpm mentat capabilities --json
```

Senza `MENTAT_SOURCE_COMMIT` la build dichiara `unknown`, non un commit inventato. Il file `/app/build-info.json` contiene URL, commit e versione; `MENTAT_LEARN_REPOSITORY_URL` sovrascrive l'URL per l'istanza. `GET /api/admin/capabilities` richiede un amministratore self-hosted e, come la CLI, indica disponibilità e motivo delle funzioni disattivate. `MENTAT_GIT_INTERNAL_HOSTS` contiene host Git interni precisi separati da virgole, eventualmente con porta: sono trattati come fonti private.
La lista è vuota per default e autorizza solo l'host e la porta indicati, non la rete interna in generale. Prima di ogni importazione remota l'interfaccia mostra i provider e i ruoli configurati; se l'informativa non è disponibile l'importazione dalla pagina resta bloccata. Le fonti intranet rimangono private anche senza token e i futuri esportatori del livello Contenuti devono escluderle.

Gli import Git interrotti sono rimessi in coda dal worker mantenendo la stessa identità di lavoro, con un solo tentativo attivo alla volta; i temporanei dei tentativi precedenti vengono rimossi prima del nuovo tentativo. Un redirect verso un altro host richiede una scelta esplicita dell'utente.

`POST /api/projects/{projectId}/commands/cancel_repository_import` riceve un `commandId` e conferma atomicamente l'annullamento; il worker interrompe la connessione Git e scarta gli eventuali risultati tardivi. La cronologia usa il fatto `repository_import_cancelled`, distinto dai resoconti delle copie, mentre `work_progress` è solo provvisorio. La futura chiusura account deve chiamare `invalidateAccountRepositoryImports` nella propria transazione prima della cancellazione dei dati.

«Aggiorna» (G17) è `POST /api/projects/{projectId}/commands/update_repository` con `commandId` e `reference` facoltativo: senza `reference` il worker legge il commit a cui punta ora il riferimento della fonte, con `reference` passa al riferimento scelto dal learner. Il progetto non cambia commit senza questo comando.
- È una riga di `repository_imports` con `purpose = 'update'` e lo stesso lavoro `import_repository`: una sola importazione o un solo aggiornamento attivo per fonte, altrimenti 409 `repository_import_in_progress`; senza fonte 409 `repository_source_missing`.
- Esiti:
  - stesso commit: `up_to_date`, «Già aggiornato.», nessuna copia;
  - commit diverso, anche dopo un force push o un tag spostato: una nuova copia della stessa fonte, con il messaggio «`main`: da `a1b2c3d` a `e4f5a6b`»;
  - riferimento sparito: errore `reference_missing`, con i riferimenti pubblicati ora, e la copia corrente resta.
- Lo snapshot espone l'ultimo aggiornamento in `repositoryUpdate`; `repositoryImport` resta la prima importazione. I fatti sono `repository_update_accepted`, `repository_update_completed` e `repository_update_failed`.
- Nella transazione che installa la copia, sotto il lock del progetto, tutti i target dei concetti con `codeRefs` della roadmap approvata ricevono una nuova revisione da riconfermare (`renewCodeLinkedTargets` nel motore, `renewCodeLinkedRevisions` nel db).
  - Restano invariati `learned`, gli accessi e le evidenze.
  - Gli item delle revisioni superate sono ritirati con `revision_changed` e rigenerati.
- «Applica» invia `set_search_exclusion { commandId, excludedPaths }`, distinto dalla preferenza fra progetti. Il worker interattivo reimporta lo SHA della copia corrente senza seguire uno spostamento del branch; soltanto la riuscita cambia le esclusioni effettive. La copia precedente e le revisioni dei target restano intatte.
- `repositorySource.snapshot.changeReport` (anche nel fatto `repository_update_completed`) conserva l'ID della copia precedente e gli esiti del confronto di percorsi e righe. `GET …/repository/report?snapshotId=…` permette di consultare i resoconti immutabili della fonte. I riferimenti spostati o rinominati seguono la copia; la rilettura di quelli cambiati o cancellati può aggiungere solo riferimenti verificati. Il generatore può suggerire una patch, che resta inattiva fino al comando di conferma.
- Gli artefatti con citazioni non più valide restano leggibili nello storico come ritirati. Il worker crea un altro artefatto per lo stesso scopo, con `replacesArtifactId` e citazioni dalla nuova copia; non modifica il disegno originale o la sua interazione.

Per un repository privato, il client collega prima il token personale al progetto tramite `PUT /api/account/git-credentials`, con `sourceId` uguale all'ID del progetto prima della prima importazione e all'ID della fonte successivamente; `origin` è l'origine HTTPS esatta. Il comando `import_repository` indica `private: true`, anche quando riprende dopo la scelta di un riferimento. La credenziale è cifrata nel vault, non nel comando o nella cronologia; il worker la usa soltanto per il protocollo Git sull'origine collegata. Il campo `private` sulla fonte identifica contenuto riservato. `DELETE /api/account/git-credentials/{sourceId}` è idempotente, elimina la credenziale e invalida atomicamente l'eventuale importazione privata attiva; fonte e copia già pubblicate restano disponibili. Il learner deve revocare il token anche presso il servizio Git.

La futura importazione di cartelle locali può montare un'unica radice nel solo worker, in sola lettura, con `MENTAT_REPOSITORY_ROOT=/percorso docker compose -f compose.yaml -f compose.local-repositories.yaml up`; deve applicare l'isolamento per sottocartella prima di abilitare la funzione. I dati internet dei grafici (T22) li scarica solo il worker: `MENTAT_CHART_DATA_ENABLED=false` li disattiva, `MENTAT_CHART_DATA_HOSTS=uno.example,due.example` ne limita i siti; senza lista resta valido qualsiasi host HTTPS pubblico. Ogni redirect riapplica la policy e i controlli di rete condivisi (vedi `docs/architecture/egress.md`).
Per abilitare le cartelle locali in self-hosting usare `MENTAT_REPOSITORY_ROOT=/percorso docker compose -f compose.yaml -f compose.local-repositories.yaml up`. La radice è montata in sola lettura nel solo worker; l'app riceve soltanto l'indicazione che la funzione è abilitata. Creare una sottocartella con il nome utente di ogni learner: gli account senza nome utente non possono usare questa funzione. Il worker rifiuta i percorsi che escono dalla cartella dell'account, usa un bare temporaneo senza configurazione del repository e importa il branch attivo o il commit di HEAD staccato. Le fonti locali sono private. Per i dati dei grafici valgono `MENTAT_CHART_DATA_ENABLED` e `MENTAT_CHART_DATA_HOSTS`; si consiglia anche un firewall di uscita sul solo container del worker (solo `443` verso Internet, nessuna rete interna) come seconda difesa.

Il worker richiede Linux con `/proc` e mantiene aperto un descrittore per ogni file oggetto Git durante l'importazione: dimensionare il limite dei file aperti per i repository con molti oggetti sciolti. Repository basati su alternates o su un file `.git` di worktree collegato non sono supportati.

I valori iniziali reversibili sono in `config/limits.json`: timeout di silenzio per modelli e Git, dimensione e numero dei file importati, ripartenze roadmap e posti worker. Il percorso predefinito è relativo all'installazione, non alla directory di avvio; Compose usa `/app/config/limits.json`. Per cambiarli montare lo stesso file JSON completo in sola lettura nell'app e in tutti i worker e impostare `MENTAT_LIMITS_FILE` al percorso nel container. Una configurazione incompleta o incoerente è rifiutata all'avvio.

Postgres e dati applicativi risiedono nel volume `mentat-data`; la chiave master è nel volume separato `mentat-keyring`, escluso dal dump. Il worker usa spazio temporaneo effimero nel container; non usarlo per dati da conservare. I backup richiedono dump e keyring separati, conservati al massimo 90 giorni; seguire la procedura di cancellazione e ripristino prima di riaprire l'istanza. `down` conserva i volumi, `down -v` li elimina.

Le esportazioni personali (F22) sono file ZIP nel volume `mentat-exports`, montato in `/var/lib/mentat/exports` sia nell'app sia in tutti i worker (`MENTAT_EXPORT_DIR`; fuori da Compose il valore predefinito è lo stesso percorso, che deve essere scrivibile e condiviso). La directory contiene solo `<exportId>.zip`: il worker cancella ogni file che non appartiene a un'esportazione ancora scaricabile o in preparazione, alla scadenza del link (`dataExportLinkDays` in `config/limits.json`, 7 giorni), quando una nuova richiesta sostituisce l'archivio pronto (al più un archivio per account) o dopo una cancellazione mirata. Il volume va quindi dimensionato su un archivio per account attivo. Non includerla nei backup: un restore non deve far tornare archivi scaduti.

Dietro un proxy TLS usare HTTP/2 fra browser e proxy per permettere più schede, disabilitare buffering e cache per SSE e lasciare un timeout di lettura superiore ai ping. `nginx.conf.example` mostra una configurazione nginx da adattare a dominio e certificati; l'app invia anche `X-Accel-Buffering: no`. Non pubblicare direttamente la porta applicativa su una rete non fidata. È consigliato limitare l'uscita del worker con un firewall.

Pele è fissato a `1.13.0` per web e worker; verificare il changelog prima di aggiornarlo. Il processo di controllo del worker ha heap V8 di 256 MB, vieta generazione di codice da stringhe e viene terminato dopo 15 secondi: dimensionare la memoria del container includendo il processo figlio. Questi limiti non sostituiscono un limite di memoria del container.

Il codice non ha ancora una licenza: tutti i diritti sono riservati.
L'operatore self-hosted può leggere i soli aggregati di costo con `docker compose exec -T app pnpm mentat measurements costs`. `spentUsd` somma importi comunicati dai provider e stime a consumo; `subscriptionEquivalentUsd` è un equivalente a consumo, non un addebito. `byProvenance` e `withoutKnownCost` distinguono le chiamate senza costo noto. Gli importi sono in USD, senza conversioni o costi infrastrutturali; la risposta non contiene modelli, richieste o contenuti individuali.

Consumo per sessione e ruolo (I09): `GET /api/projects/:id/costs` (solo il titolare; `readProjectCosts` in `packages/db/src/session-costs.ts`, regole pure in `packages/engine/src/session-costs.ts`) legge le invocazioni già registrate (`provider_attempts`, `context_summary_attempts`) e le aggrega per sessione e ruolo. Ogni chiamata sta sotto una sola provenienza (`provider_reported`, `catalog_estimate`, `subscription_equivalent`, `not_executed`, `unavailable`, `unknown`) e conserva modello, versione di pi-ai e modalità di accesso. `knownTotalUsd` somma importi comunicati e stime a consumo; `null` se nessuna chiamata ha un costo noto; l'abbonamento è a parte in `subscriptionEquivalentUsd` («equivalente a consumo», non una spesa); `callsWithoutKnownCost` conta `unknown` e `unavailable`, che non diventano mai zero. I token di cache restano separati da input e output. Le chiamate senza sessione (pool, roadmap, proposte) stanno in `outsideSessions`; il pannello «Consumo» (`apps/web/app/costs-reading.tsx`) le mostra a parte. Nessuna conversione di valuta, costo dell'infrastruttura, tetto o allarme. La colonna `context_summary_attempts.session_id` (migrazione `0040`) lega i riassunti alla sessione e se ne va con essa nell'erase.

Dashboard personale (I11): `GET /api/account/dashboard[?projectId=<id>]` (solo il titolare; `readPersonalDashboard` in `packages/db/src/personal-dashboard.ts`, regole pure in `packages/engine/src/personal-dashboard.ts`) aggiunge alla lettura personale le aree Esperienza (difficoltà percepita, interruzioni, richieste di proseguire, «Riformula» e segnalazioni: segnali, mai penalità), Reviewer (esiti, contestazioni, errori del Reviewer e guasti tecnici senza voto, mai `fail`), Affidabilità (errori irrisolti, contenuti sospesi, validità di artefatti e riferimenti al codice, le 100 voci più recenti) e Prestazioni e costi (le latenze di I12 con `readLatencies`, totali per ruolo con `summariseCalls`). L'attesa di valutazione parte dalla chiusura dell'autovalutazione, mai dalla risposta. Nessun fatto nuovo: tutto è letto alla richiesta, anche sugli storici precedenti.

`docker compose exec -T app pnpm mentat measurements jobs` restituisce conteggi per tipo, occupazione, attesa e durate medie; nessun contenuto o identificativo individuale. `worker_executions` conserva per ogni consegna identità lavoro e ciclo, tipo, priorità (`1` interattivo, `-1` background), accodamento, acquisizione, posto, avvio, fine ed esito. La prima acquisizione può precedere l'avvio effettivo in attesa di un posto. Un riavvio marca interrotte le consegne la cui connessione PostgreSQL è scomparsa. Queste misure sono di prodotto e non dipendono dal consenso alla telemetria.
Il campo `repositoryImports` conta separatamente gli arresti per limite di contenuto, limite di trasferimento e silenzio del server, senza percorsi o contenuti del repository. `repositoryMaxTransferBytes` in `config/limits.json` cambia il tetto dei byte ricevuti.
`compactionThresholdEntries` in `config/limits.json` (default 60, intero ≥ 2) è il numero di voci non riassunte oltre il quale il turno del Tutor le compatta: le più vecchie diventano un riassunto `context_summaries` (ruolo `continuity_summary`, generato fuori transazione, una ripetizione automatica, nessun tetto di lunghezza) e restano nel log, nello snapshot e nella cronologia. Una domanda del Tutor senza risposta non viene mai riassunta. Il riassunto di chat per i generatori di esercizi si genera alla preparazione, solo se ci sono messaggi nuovi. Gli allegati sono citati per nome e ID dal codice; se un allegato citato viene archiviato o cancellato il riassunto è invalidato (`invalidateSummariesForAttachments` per G15/G16, più una verifica a ogni lettura) e il contesto usa `[allegato archiviato: nome]` o `[allegato cancellato: nome]`. `createTestEnvironment({ compactionThresholdEntries })` imposta la soglia nei test.
Cambio di nodo (T14): `activate_session` accetta `dontKnowExerciseId` per «Rispondo “Non lo so” e cambio nodo»: nella stessa transazione del cambio registra la sola risposta esplicita all'esercizio aperto della sessione che si lascia (difficoltà percepita saltata, valutazione accodata dopo il commit); senza di esso un esercizio senza risposta fa ancora rifiutare il cambio con `exercise_answer_required`. La risposta e il cambio hanno cause distinte (la cancellazione mirata ritrova i fatti di un comando dalla causa). Il cambio lascia, nella stessa transazione, una richiesta durevole del riassunto di continuità (`continuity_summary_requests`, `kind` `continuity`, ruolo `continuity_summary`); dopo il commit la route la soddisfa fuori transazione senza farsi attendere né far fallire il cambio, e se il processo termina prima la soddisfa il turno del Tutor che riprende la sessione (`settleContinuity`, sotto il lock del riassunto: chi arriva dopo trova la richiesta chiusa). Una richiesta non soddisfatta si chiude con i tentativi falliti in `context_summary_attempts`; scartata per un allegato archiviato resta aperta. Il Tutor riceve il riassunto come `riassunto_continuita`.

Il worker usa per default quattro posti, di cui uno riservato agli interattivi: `MENTAT_WORKER_SLOTS` e `MENTAT_WORKER_RESERVED_INTERACTIVE` li cambiano nell'ambiente del worker o di Compose; la riserva deve essere non negativa e minore del totale. Tutti i worker collegati allo stesso database devono usare gli stessi valori. Creazione progetto e valutazione sono interattive; importazione repository, verifica modello e rotazione credenziali sono background. Gli interattivi in attesa precedono nuovi background, senza interrompere quelli già avviati. Il runtime Tutor nell'API non acquisisce posti worker.

### «Impara Mentat» e verifica di release

I processi leggono il file di build all'avvio: se manca o non è valido, app e worker non partono. Un commit vuoto o `unknown` (immagine costruita senza `MENTAT_SOURCE_COMMIT`) vale «build senza commit»; un commit non vuoto che non sia un identificatore completo è un errore di configurazione (`503 configuration_error`). I test avviano gli ambienti con un file di build senza commit, salvo `MENTAT_BUILD_INFO_FILE` impostato dal test.

`GET /api/learn-mentat` indica URL (con l'eventuale sovrascrittura `MENTAT_LEARN_REPOSITORY_URL`), commit, versione e, per una build senza commit, il tag `v<versione>` proposto: la proposta non verifica che il tag esista, se manca l'importazione ordinaria elenca i riferimenti disponibili. `POST /api/learn-mentat/projects` crea il progetto «Impara Mentat» già pronto e accetta, nella stessa transazione, la prima importazione con le regole di fonte, rete, token e redirect di `import_repository`: con commit il riferimento è il commit della build e `url`/`ref` sono rifiutati; senza commit sono obbligatori. Lo snapshot espone `learnMentat: { follow: 'installed_version' | 'manual' }` solo su questo progetto (tabella `learn_mentat_projects`); l'aggiornamento automatico e il passaggio a `manual` sono del ticket G20. Il progetto non contiene contenuti del learner nella tabella dedicata.

**Seguire la versione installata (G20).** A ogni avvio, prima di consegnare qualsiasi import, il worker registra la build che ha letto (tabella `installed_mentat_build`: URL effettivo dopo `MENTAT_LEARN_REPOSITORY_URL`, commit, versione, `problem` se la build ha un commit ma non si può seguire: URL non importabile o commit non valido) e decide con una sola query quali «Impara Mentat» seguono la versione installata e studiano un altro commit o un altro URL (upgrade, downgrade, sovrascrittura dell'amministratore) su una fonte libera. Gli aggiornamenti G17 di quei progetti si accettano poi in background, mentre il worker serve già le code, uno per progetto e ricontrollato sotto i lock (idempotente se più worker partono con la stessa build), e sono lavori di background (`repository_imports.automatic`: coda `repository.import`, priorità −1, mai sui posti riservati all'interattivo); «Riprova» e «Segui la versione installata» chiesti dal learner restano interattivi. Confronto, riconferma, ritiri e somministrazioni fissate sono quelli di «Aggiorna». Una fonte con un import attivo all'avvio non riceve nulla (né import concorrente né coda); un aggiornamento fallito non si ripete fino all'avvio successivo o a «Riprova». Lo snapshot espone `learnMentat: { follow, installedVersion, installedCommit, studiedVersion, studiedCommit, notice }` (con una build senza commit solo `follow`): `notice` è `updated` («Impara Mentat è passato alla versione X: N riferimenti cambiati», al singolare per 1, con `reportSnapshotId` per `getRepositoryImportReport`), `behind` («Stai studiando la versione Y; è installata la X», «Riprova», mai mentre un aggiornamento è in corso), `manual` («Il progetto non segue più la versione installata», «Segui la versione installata») o `unfollowable` («Non si può seguire la versione installata X: …», senza azione). La versione studiata è quella della build che ha prodotto la copia corrente (`repository_snapshots.build_version`). `POST /api/projects/:id/commands/follow_installed_version { commandId }` riattiva il seguito e aggiorna alla build registrata (409 `repository_import_in_progress` con fonte occupata, 503 `configuration_error` per una build che non si può seguire); `update_repository { commandId, reference?, url? }` con `reference` o `url` (quest'ultimo solo per «Impara Mentat», fonte pubblica) disattiva il seguito. Nei test, `environment.restart({ learnRepositoryUrl })` riavvia i processi con la sovrascrittura (`null` la toglie).

La verifica «Mentat spiega Mentat» di ogni release usa un account di prova (`create-test-account`; per una fonte locale l'account deve avere uno username) e il modello reale configurato per il ruolo `roadmap_generator`:

```sh
printf '%s' "$QA_PASSWORD" | docker compose exec -T app pnpm mentat verify-release \
  --base-url "$MENTAT_PUBLIC_URL" --email qa@example.test --password-stdin \
  --commit "$(git rev-parse HEAD)" --model real --output release-verification.json
```

Il comando accede come account di prova (altri account sono rifiutati), controlla che l'istanza installata abbia esattamente il commit indicato, crea un nuovo progetto «Impara Mentat», attende l'importazione di quel commit, conferma una prestazione, genera la roadmap, rifiuta avvisi bloccanti e roadmap senza riferimenti al codice, e la approva: l'approvazione riverifica ogni riferimento pubblicato sulla copia del progetto. `--model real|controlled` è obbligatorio e dichiara se il generatore è un modello reale o un provider controllato: solo `real` può dare `releaseVerified: true`. L'esito JSON (stdout e `--output`) riporta release, commit, versione, configurazione del modello (ruolo, provider, API, accesso, modello, `modelConfigId`; mai credenziali o endpoint), esito e conteggi; un errore riporta soltanto fase e codice (`account`, `build`, `import`, `generation`, `validation`, `references`), mai messaggi o diagnostica del provider. Il modello riportato è quello che la generazione ha registrato all'avvio del proprio lavoro (non la configurazione letta prima), altrimenti la fase `generation` fallisce con `model_unidentified`. Un file `--output` preesistente è sostituito subito da un esito `interrupted`, prima ancora di attendere la password; nessun progetto o esito di una verifica precedente è riusato, e il codice di uscita è 0 solo con una roadmap valida. Quale passo della procedura di rilascio lo esegua e se blocchi la pubblicazione resta una scelta operativa: il rilascio deve accettare solo un esito con `releaseVerified: true` e `release.commit` uguale al commit pubblicato. Verifica automatica con provider controllato: `pnpm exec vitest run tests/G10-release-verification.test.ts`; con un modello reale non è eseguita dai test.

