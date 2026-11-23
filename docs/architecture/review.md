---
lastUpdated: 2026-11-23
---

# Review (V03)

**Piano.** Ogni learner ha un piano del giorno, unico per tutti i progetti (`review_plans`, `reviews`; `packages/db/src/review-plan.ts`).
- Il piano è pigro: `GET /api/review-plan`, `set_review_duration` e `start_review` lo ricalcolano dai fatti correnti, sotto l'advisory lock `review-plan:<account>`.
- Il calcolo è puro (`composeReviewPlan` in `packages/engine/src/review-plan.ts`). L'ordine è quello di Fondamenta: prima le riconferme, poi il ritardo relativo decrescente, poi `targetId`. Le proposte sono raggruppate per progetto e restano entro `budget − già prenotato`.
- Una versione nuova nasce solo se cambiano giorno, budget, fuso o proposte. Il bisogno reale (`need`) viene salvato con ogni versione per le metriche, ma resta fuori dall'impronta e dalla vista.
- Una versione nuova sostituisce (`superseded`) solo le proposte non iniziate del giorno. Le righe dei giorni precedenti non vengono mai toccate.

**Sessione di review.** Una review avviata è una `learning_sessions` con `kind = 'review'` (`packages/db/src/review-sessions.ts`).
- `start_review` fa lo scambio atomico di sessione. Un esercizio aperto si lascia solo con `dontKnowExerciseId` («Non lo so»).
- L'avvio rivendica la proposta con `UPDATE … WHERE status = 'proposed'`; se la proposta è già superata risponde `409 stale`. Poi prenota la stima con `reserveReviewSeconds` (F14) e somministra il primo item pianificato che Exercises serve subito entro il tempo residuo. In review non si attende mai una preparazione.
- `next_review` passa all'item successivo. La review si chiude a fine piano (`plan_completed`) o quando nessun item idoneo entra nel tempo (`no_item_fits`).
- Il `node_id` della sessione segue il concetto corrente.
- Gli stati degli item (`current`, `evaluating`, `verified`, `not_measured`, `pending`, `not_done`) si calcolano in lettura dalle somministrazioni della sessione.
- Fatti emessi: `review_started`, `review_advanced`, `review_completed`. Lo snapshot espone `review`.

**Interfaccia.** `apps/web/app/review-session.tsx` mostra:
- prima dell'avvio: «Inizia la review · circa N min»;
- durante la review: «Review · N di M · circa X min» (X = stima degli item ancora da fare), la mappa ridotta con il concetto corrente, l'esercizio corrente e «Prossimo ripasso»;
- alla fine: «Review di oggi fatte», con gli obiettivi verificati, non misurati e non fatti, in parole;
- in ogni momento della review: «Riprendi la sessione su X».

**Cancellazione mirata.**
- La sessione cancellata porta con sé la sua review e i fatti `review_*`. Le review che offrivano di riprenderla perdono `resumeSession`.
- Il progetto cancellato esce dal `need` di ogni versione del piano.

# Oggi e sessione lampo (V04)

**Tre modi, una tabella.** Ogni sessione di review è una riga di `reviews` con `mode`: `ordinary` (la proposta del piano, l'unica con un posto nel piano e nell'indice «una per progetto e giorno», l'unica che prenota budget), `quick` e `voluntary`. `budget_seconds` e `budget_exceeded` dicono il tempo concesso e se lo supera; `parent_review_id` lega una prosecuzione alla sessione da cui nasce (una sola per sessione).

**Coda.** `readReviewQueue` (`packages/db/src/review-plan.ts`) ricalcola il bisogno reale di tutti i progetti con `composeReviewPlan` a budget illimitato: stesso ordine del piano, nessun arretrato esposto. Un target che una review ordinaria avviata oggi tiene ancora davanti alla sua posizione resta fuori.

**Sessione lampo.** `start_quick_review` (project command): `selectQuickReview` prende il progetto in testa alla coda, una o due review in ordine entro 120 s. Una prima review che non entra non cede il posto a una più corta. Richiesta su un altro progetto, o senza review idonea, risponde `outcome: 'no_eligible_review'` con `message` e nessun `refs`: nessuna prova, nessun evento, ricevuta salvata col comando. Se Exercises non serve nessun item, un savepoint annulla l'intero tentativo (anche il «Non lo so»). Una sessione lampo già aperta oggi si riapre, non si duplica.

**Prosecuzione.** `continue_review { reviewSessionId }`: solo dopo una sessione completata del progetto, solo su scelta esplicita, `budgetExceeded: true` con `budgetNotice`, target già somministrati oggi esclusi, dimensione pari al budget del giorno (almeno la prima review). Una sola prosecuzione per sessione (indice unico); la ripetizione la riapre o risponde `409 continuation_completed`.

**Fatti.** `review_plan_versioned` (per progetto e versione del piano; pubblicato dopo la transazione del piano, sotto il lock del progetto, una volta sola: ogni lettura successiva completa ciò che un crash ha lasciato), `review_session_started` (ordinaria e lampo), `review_continuation_started`. Ordinaria, lampo e prosecuzione emettono anche `review_started` (la vista per SSE). Il dato dei fatti di sessione è lo stesso `ReviewSessionSummary` di `GET /api/review-plan` → `sessions[]`.

**Vista del piano.** `GET /api/review-plan` espone `quickReviewAvailable`, `quickReviewProjectId`, `sessions[]` (tutte le modalità di oggi) ed `emptyReason` (`queue_empty` | `no_exercises` | null). Per la lampo indica il progetto di una lampo aperta o il progetto in testa alla coda, anche se non ha una proposta ordinaria; a coda vuota indica un progetto attivo che possa spiegare l’esito.

**Interfaccia.** `apps/web/app/today-plan.tsx`, in testa alla dashboard: piano per progetto (review, minuti, «Inizia» / «Riprendi»), «Sessione lampo · 2 min» sul progetto in testa, sessioni aperte o sospese con link, coda vuota e mancanza di esercizi in parole. «Inizia» e «Sessione lampo» portano alla sessione nel progetto (`#review-<projectId>`, con il focus). Si rilegge quando la pagina torna visibile e quando un fatto di un progetto la muove. A fine sessione «Ripassa ancora» (descritto dall'avviso che supera il tempo).

# Studio effettivo e promemoria (V06)

**Studio effettivo.** `study_activity_recorded` (fatto del progetto, `causedBy` = comando, scritto nella stessa transazione da `recordStudyActivity`, `packages/db/src/study-activity.ts`) per: risposta salvata (anche «Non lo so», review e lampo), chiarimento su un esercizio, messaggio al Tutor, interazione con un artefatto. Login, letture, apertura di una sessione, retry e promemoria non scrivono nulla; la ripetizione di un comando non lo duplica. `GET /api/account/study-activity` legge l’ultimo fatto fra i progetti dell’account; uno storico anteriore a V06 ricade sull’ultima risposta salvata. La pausa è `classifyPause` (engine), soglia esclusiva `significantPauseHours` in `config/limits.json` (default 48), la stessa di `calculateReturnPlan`.

**Preferenze.** `learner_reminder_preferences`, comando learner `set_reminder_preferences` (idempotente su `commandId`); disattivo di default, un solo canale, ora locale nel fuso del learner. Email è disponibile solo con SMTP configurato e indirizzo verificato; push (V08) solo con VAPID configurato e una sottoscrizione del learner.

**Push (V08).** Configurazione `pushConfiguration` (`packages/db/src/push-configuration.ts`), letta allo stesso modo da web e worker: richiede una coppia P-256 coerente (la chiave privata genera la pubblica) e un contatto `mailto:`/`https:`, altrimenti push è spento e Diagnostica dice quale variabile correggere (`pushConfigurationProblem`). `GET /api/push/configuration` dà disponibilità e chiave pubblica. `learner_push_subscriptions` (una riga per learner) registra il permesso del browser (`default` | `granted` | `denied`) e, solo con permesso concesso e endpoint ammesso, la sottoscrizione; comando `set_push_subscription` (idempotente su `commandId`; in `learner_commands` resta solo lo SHA-256 di endpoint e chiavi), `subscription: null` la rimuove e disattiva il canale, mai con ripiego sull’email. L’endpoint è scelto dal browser del learner: passa dai controlli di `@mentat/egress` (vedi `egress.md`) alla registrazione (`approvePushEndpoint`) e a ogni invio (`egressRequest`), con `MENTAT_PUSH_ENDPOINT_ORIGINS` come restrizione in più. In «Account» il permesso si chiede solo su richiesta; il service worker `apps/web/public/push-worker.js` mostra la notifica e al clic apre l’app. Il worker cifra il messaggio (aes128gcm, RFC 8291) e firma VAPID (ES256) con `node:crypto` prima di qualunque connessione (`apps/worker/src/web-push.ts`); l’endpoint non compare mai nei log. Esito: risposta non 2xx o redirect del servizio push, oppure nessuna richiesta arrivata (connessione rifiutata, nome non risolto, configurazione assente) è un fallimento certo, riprovato dopo `retryAfterFailureMinutes`; 400, 401, 403, 413 e chiavi VAPID inutilizzabili sono rifiuti definitivi (`refused`: spendono il giorno, codice in Diagnostica); 404/410, endpoint non più ammesso o chiavi della sottoscrizione inutilizzabili rimuovono anche la sottoscrizione; timeout o connessione interrotta dopo la richiesta restano incerti.

**Invii.** All’avvio e ogni minuto il worker registra in blocco il controllo dei learner che hanno disattivato il promemoria (nessun job) e accoda `review.reminder`, senza retry, per ogni learner che l’ha attivato. La prima valutazione (`checkReminder`) è una transazione breve fuori dai posti del worker che registra il controllo e non prenota nulla; solo se c’è da inviare il job attende un posto generale (mai quello riservato agli interattivi), e lì `claimReminder` valuta di nuovo con i dati di quel momento, prenota e consegna: un arresto durante l’attesa non lascia prenotazioni e una disattivazione nel frattempo non invia. Solo i job con un invio scrivono una riga `worker_executions`. Sotto lock per learner applica `decideReminder` con la coda reale di `readReviewQueue`, i limiti `reminders.maxPerDay` / `reminders.stopAfterUnanswered` / `reminders.retryAfterFailureMinutes` e il giorno locale, prenota `reminder_deliveries` (`sending` → `sent` | `failed` | `refused`, con il solo codice dell’errore in `failure_code`). `failed` solo se il mancato invio è certo (risposta negativa del server, DNS, connessione rifiutata, timeout di connessione o di saluto, errore `ETLS` o `EAUTH`): libera il posto del giorno, riprovato dopo `retryAfterFailureMinutes`. `refused` (solo push, vedi sopra) e un esito incerto (connessione chiusa o silenzio dopo l’invio, che lascia `sending`) spendono il posto del giorno ma non contano mai come «senza risposta»: al massimo un invio. Timeout SMTP del worker: 10 s connessione, 10 s saluto, 10 minuti di silenzio (RFC 5321). Contenuto: `reminderMessage` (engine), senza numeri, punti o streak; il piano «se… allora» si aggiungerà con V10. Diagnostica: `GET /api/admin/diagnostics`, con i rifiuti push delle ultime 24 ore per codice.
