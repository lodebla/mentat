---
lastUpdated: 2027-01-02
---

# Review (V03)

**Ripassi personali.** In «Metodo di studio» → «Memoria e collegamenti» vedi il calendario per ciascun formato del progetto. FSRS parte dalla configurazione standard. Cambia i pesi solo se il modello personale riduce l’errore medio sulle risposte successive di almeno il 2% e di almeno 0,005 in valore assoluto. Se il vantaggio si perde, torna allo standard. Il confronto riguarda la previsione del ricordo. Non dimostra che cambiare le date migliori la comprensione. Prima di rileggere prova a rispondere senza aiuti, poi verifica se sapresti usare la stessa regola con dati diversi.

Contano i richiami misurati dopo almeno 24 ore dal precedente. Per la stima servono almeno 100 casi su 10 obiettivi distinti, con almeno 5 successi e 5 errori. Le revisioni dello stesso obiettivo non aumentano quel numero di obiettivi. Per la verifica si riserva l’ultimo quinto dei casi, senza dividere risposte date nello stesso istante. Servono almeno 25 casi di verifica, con almeno 2 successi e 2 errori. Un voto ricevuto quando la verifica è già iniziata non entra nella stima. Un richiamo con voti precedenti ancora ignoti sulla stessa scheda non vale come previsione. I voti restano nella cronologia.

Una versione di un obiettivo con più formati di richiamo usa sempre lo standard e non contribuisce alla stima di un singolo formato. Non basta aver risposto in fretta o aver scelto «Facile». Le due date di un ripasso rinviato si riferiscono al calendario salvato con la scheda. Se interrompi il confronto, il Tutor non consegna un turno sperimentale ancora in corso: puoi riprovare senza partecipare.

Il ricordo a 90 giorni conta i richiami tra 80 e 100 giorni. Senza prova non si presume né successo né dimenticanza. Se hai segnalato di confondere due concetti negli ultimi 30 giorni, il piano può alternarli tra i ripassi già scelti; non aggiunge domande e non cambia le priorità del rientro.

**Dopo un completamento.** Un obiettivo superato completando una risposta «In parte» deve un ripasso intero dopo tre giorni, al livello richiesto (`COMPLETE_REVIEW_DAYS`). Una scadenza FSRS precedente resta valida. Un superamento successivo, non ottenuto a pezzi, estingue il debito.

**Ripasso rinviato.** Solo una relazione verificata da una persona prima dell’esercizio di applicazione può spostare un ripasso. Se la prova misura direttamente il passaggio, il criterio dà informazione sul livello, non un secondo voto, richiamo o aggiornamento Elo.

Se invece il passaggio è necessario con probabilità superiore al 90% ma non è misurato, Mentat usa il problema risolto come indizio. Gli ultimi due richiami del prerequisito devono essere riusciti. La risposta deve seguire il secondo richiamo e anche la correzione deve arrivare prima della scadenza ordinaria. A parità di orario conta l’ordine di consegna. Una risposta vuota o fuori tema non dimostra un errore.

Il rinvio vale al massimo un ottavo dell’intervallo in ore intere, mai più di 48 ore. Non si somma e non cambia la stabilità. Se il primo richiamo misurato dopo l’uso fallisce, quel collegamento fra le due versioni degli obiettivi non concede altri rinvii. Un errore dopo un richiamo riuscito non smentisce quell’uso. Puoi [controllare le date](exercises.md) e contestare il voto della risposta. L’amministratore può [ritirare un singolo collegamento](../development.md#verifica-dei-legami-e-del-reviewer).

**Piano.**
Ogni learner ha un piano del giorno, unico per tutti i progetti (`review_plans`, `reviews`; `packages/db/src/review-plan.ts`).
- Il piano è pigro: `GET /api/review-plan`, `set_review_duration` e `start_review` lo ricalcolano dai fatti correnti, sotto l'advisory lock `review-plan:<account>`.
- Il calcolo è puro (`composeReviewPlan` in `packages/engine/src/review-plan.ts`).
  L'ordine è quello di Fondamenta: prima le riconferme, poi il ritardo relativo decrescente, poi `targetId`.
  Le proposte sono raggruppate per progetto e restano entro `budget − già prenotato`.
  Il piano mostra solo esercizi pronti da svolgere.
  Una preparazione conclusa dopo la lettura può rendere disponibile un altro ripasso al calcolo successivo.
- **Giorno del piano (TZ).**
  È il giorno di calendario nel fuso dell'account (`accounts.time_zone`, nome IANA; UTC finché è vuoto), unica fonte per piano e promemoria.
  Tutti i lettori e scrittori del giorno (piano, coda lampo e «Ripassa ancora», chiusura della sessione, migrazione della policy, avvio della review, distribuzione del rientro, «review prevista oggi» del Tutor, giorno «oggi» della lettura dei progressi) passano da `accountPlanDay` → `reviewPlanDay` (engine).
  Il fuso si imposta con `PUT /api/account/time-zone`: al primo accesso la shell web invia una volta il fuso del browser con `onlyIfUnset` (salvato solo se l'account non ne ha uno, quindi mai sopra la scelta del learner), già al primo render nel browser, e le letture del piano al caricamento della pagina («Oggi», sessione di review) attendono la risposta per al più 2 secondi (`BrowserTimeZoneSaved`): così il primo piano è datato nel fuso del learner, e una richiesta lenta, fallita o rifiutata non blocca il piano.
  Dal profilo («Account» → «Profilo e sicurezza» → «Fuso orario») il learner lo vede e lo cambia.
  Il server accetta solo nomi IANA che conoscono sia il runtime sia Postgres, salvati nella grafia canonica; un fuso salvato che il runtime non conosce più vale come UTC.
  La migrazione `0088_TZ_account_time_zone` porta sull'account i fusi dei promemoria che Postgres conosce, in qualunque maiuscola, salvati nella grafia di Postgres; mai un offset come `+09:00` (Postgres lo legge col segno opposto) né un nome sconosciuto.
  `UTC` (anche il default della vecchia colonna, indistinguibile da una scelta) e ogni altro valore lasciano l'account senza fuso, che prende quello del browser al primo accesso.
  Toglie poi la colonna dai promemoria.
- **Cambio di fuso.**
  Il giorno dell'ultimo piano resta il giorno del piano finché non è finito sia nel fuso in cui è stato calcolato sia nel fuso nuovo, cioè finché sta fra la data corrente nei due fusi (estremi inclusi); in quel tratto il piano tiene il suo fuso, quindi il cambio non crea una versione né un secondo piano per la stessa data.
  Poi vale la data nel fuso nuovo.
  Verso est il piano di oggi dura fino alla mezzanotte del fuso vecchio, quando il nuovo è già al giorno dopo; verso ovest dura fino alla mezzanotte del fuso nuovo.
  Nessuna data si ripete e nessuna si salta, tranne fra fusi distanti più di 24 ore (Kiritimati ↔ Pago Pago), dove si salta al più un giorno.
  Senza cambio è il semplice giorno di calendario; un orologio riportato indietro oltre il giorno del piano prende la propria data come prima.
- **Piano creato prima del fuso.**
  Un piano nato quando l'account non aveva ancora un fuso (primo accesso con l'invio del fuso fallito, o l'aggiornamento dell'istanza) è datato in UTC e segue la stessa regola: tiene la sua data UTC finché la regola del cambio non lo rilascia.
  Succede una volta per account.
- Una versione nuova nasce se cambiano giorno, budget, fuso o proposte, e sempre quando si apre un rientro (V-tickets: il rientro forza la ricomposizione, `review-plan.ts`, `reentry.isNew`).
  Il bisogno reale (`need`) viene salvato con ogni versione per le metriche, ma resta fuori dall'impronta e dalla vista.
- Una versione nuova sostituisce (`superseded`) solo le proposte non iniziate del giorno.
  Le righe dei giorni precedenti non vengono mai toccate.

**Sessione di review.**
Una review avviata è una `learning_sessions` con `kind = 'review'` (`packages/db/src/review-sessions.ts`).
- `start_review` fa lo scambio atomico di sessione.
  Un esercizio aperto si lascia solo con `dontKnowExerciseId` («Non lo so»).
- L'avvio rivendica la proposta con `UPDATE … WHERE status = 'proposed'`; se la proposta è già superata risponde `409 stale`.
  Poi prenota la stima con `reserveReviewSeconds` (F14) e somministra il primo item pianificato che Exercises serve subito entro il tempo residuo.
  In review non si attende mai una preparazione.
- `next_review` passa all'item successivo.
  La review si chiude a fine piano (`plan_completed`) o quando nessun item idoneo entra nel tempo (`no_item_fits`).
- Il `node_id` della sessione segue il concetto corrente.
- Gli stati degli item (`current`, `evaluating`, `verified`, `not_measured`, `pending`, `not_done`) si calcolano in lettura dalle somministrazioni della sessione.
- Fatti emessi: `review_started`, `review_advanced`, `review_completed`.
  Lo snapshot espone `review`.

**Interfaccia.**
`apps/web/app/review-session.tsx` mostra:
- prima dell'avvio: «Inizia il ripasso · circa N min»;
- durante la review: «Ripasso · N di M · circa X min» (X = stima degli item ancora da fare), la mappa ridotta con il nodo corrente, l'esercizio corrente e «Prossimo ripasso»;
- alla fine, «Ripasso di oggi fatto» distingue gli obiettivi verificati con una risposta corretta da quelli da riprendere (risposta errata o parziale), non misurati e non fatti;
- una risposta data dopo un chiarimento vale come pratica e compare tra i non misurati, anche quando è corretta;
- in ogni momento della review: «Riprendi la sessione su X».

**Cancellazione mirata.**
- La sessione cancellata porta con sé la sua review e i fatti `review_*`.
  Le review che offrivano di riprenderla perdono `resumeSession`.
- Il progetto cancellato esce dal `need` di ogni versione del piano.

# Oggi e sessione lampo (V04)

**Tre modi, una tabella.**
Ogni sessione di review è una riga di `reviews` con `mode`: `ordinary` (la proposta del piano, l'unica con un posto nel piano e nell'indice «una per progetto e giorno», l'unica che prenota budget), `quick` e `voluntary`.
`budget_seconds` e `budget_exceeded` dicono il tempo concesso e se lo supera; `parent_review_id` lega una prosecuzione alla sessione da cui nasce (una sola per sessione).

**Coda.**
`readReviewQueue` (`packages/db/src/review-plan.ts`) ricalcola il bisogno reale di tutti i progetti con `composeReviewPlan` a budget illimitato: stesso ordine del piano, nessun arretrato esposto.
Un target che una sessione di review avviata oggi, di qualunque modo, tiene ancora davanti alla sua posizione resta fuori dalla coda e dal piano ordinario; all'avanzamento, sotto il lock del progetto, un target mostrato o in valutazione in un'altra sessione di review del progetto è lasciato non fatto.

**Sessione lampo.**
`start_quick_review` (project command): `selectQuickReview` prende il progetto in testa alla coda, una o due review in ordine entro 120 s.
Una prima review che non entra non cede il posto a una più corta.
Richiesta su un altro progetto, o senza review idonea, risponde `outcome: 'no_eligible_review'` con `message` e nessun `refs`: nessuna prova, nessun evento, ricevuta salvata col comando.
La ricevuta si cerca prima di ogni lettura o scrittura (una ripetizione, anche un altro giorno, non scrive nulla); il piano del giorno si calcola dentro il comando solo se la sessione parte e il giorno non ne ha ancora uno.
Se Exercises non serve nessun item, un savepoint annulla l'intero tentativo (anche il «Non lo so» e il piano).
Una sessione lampo già aperta oggi si riapre, non si duplica.

**Prosecuzione.**
Le offerte di review (`start_quick_review`, `continue_review`) prendono prima, in ordine di ID, i lock dei progetti dell'account (`FOR NO KEY UPDATE`) e solo dopo quello del proprio progetto: due avvii sullo stesso istante in due progetti dello stesso account, quando il giorno non ha ancora un piano, si mettono in fila invece di bloccarsi a vicenda.
`continue_review { reviewSessionId }`: solo dopo una sessione completata del progetto, solo su scelta esplicita, `budgetExceeded: true` con `budgetNotice`, target già somministrati oggi esclusi, dimensione pari al budget del giorno (almeno la prima review).
Una sola prosecuzione per sessione (indice unico); la ripetizione la riapre o risponde `409 continuation_completed`.
Cancellando la sessione genitore, la prosecuzione perde `parentSessionId` anche nei suoi fatti.

**Fatti.**
`review_plan_versioned` (per progetto e versione del piano: i progetti con una proposta e quelli a cui la versione toglie la proposta del giorno, con quota vuota; pubblicato dopo la transazione del piano, sotto il lock del progetto, una volta sola; `review_plans.facts_published_at` segna la versione pubblicata, e ogni lettura successiva, anche un altro giorno, completa ciò che un arresto ha lasciato, col giorno della versione; le versioni scritte prima del segno, tranne l'ultima di ogni learner, sono segnate come pubblicate dalla migrazione 0054 senza fatti a posteriori), `review_session_started` (ordinaria e lampo), `review_continuation_started`.
Ordinaria, lampo e prosecuzione emettono anche `review_started` (la vista per SSE).
Il dato dei fatti di sessione è lo stesso `ReviewSessionSummary` di `GET /api/review-plan` → `sessions[]`.
I fatti `review_started`/`review_advanced`/`review_completed` scritti prima di V04, e la `review` delle istantanee salvate, non hanno `mode`: la lettura (`apps/web/src/lib/project-events.ts`) li legge come `ordinary`.

**Vista del piano.**
`GET /api/review-plan` espone `quickReviewAvailable`, `quickReviewProjectId`, `sessions[]` (tutte le modalità di oggi) ed `emptyReason` (`queue_empty` | `over_budget` | `no_exercises` | null), letto dalla coda attuale: review pronte ma nessuna entro il tempo del giorno, bisogno senza esercizi pronti, o coda vuota.
Per la lampo indica il progetto di una lampo aperta o il progetto in testa alla coda, anche se non ha una proposta ordinaria; a coda vuota indica un progetto attivo che possa spiegare l’esito.

**Interfaccia.**
`apps/web/app/today-plan.tsx`, in testa alla dashboard: piano per progetto, una scheda per proposta (da V11: titolo `Ripasso · <tema> · <n> nodi · ~<m> min`, poi «<n> ripassi», «Inizia» / «Riprendi» col nome accessibile dello stesso verbo, «Sessione lampo · 2 min» nella scheda del progetto in testa, «Non ora»), la lampo sotto il piano quando il progetto in testa non ha una scheda proposta visibile, sessioni aperte o in pausa (una sessione di review in pausa di oggi, di qualunque modo, si riprende col comando del suo modo, la prosecuzione tramite la sessione genitore; una rimasta aperta da un giorno precedente resta elencata con «Riprendi»; una sessione di studio in pausa ha «Riprendi», una attiva il link «Riprendi»), coda vuota, review più lunghe del tempo e mancanza di esercizi in parole.
«Inizia» e «Sessione lampo» portano alla sessione nel progetto (`#review-<projectId>`, con il focus).
Si rilegge quando la pagina torna visibile e quando un fatto di un progetto la muove; una lettura più vecchia arrivata dopo una più recente è scartata.
A fine sessione «Ripassa ancora» (descritto dall'avviso che supera il tempo); dopo una lampo o una prosecuzione il progetto offre ancora la propria review ordinaria del giorno.

# Aiuto e conversazione fra le prove (V05)

**Conversazione.**
Una sessione `review` accetta messaggi al Tutor fra una prova e l'altra; mentre una prova della sessione è aperta (risposta, valutazione o difficoltà in sospeso) `send_tutor_message` risponde 409 `exercise_answer_required`, salvo la richiesta esplicita di cambiare nodo (T18), che passa e lascia la review `started` con le voci residue non completate.
Il turno gira in modalità `review` (engine `judgeTutorResponse`): `exercise` e `next` sono respinti, `ask`/`explain`/`artifact` ammessi.
Nessun turno di ritorno dopo l'esito di una prova di review: la prova è del piano, non del Tutor.

**Contesto e ambito.**
Solo nei turni di review il contesto riceve `review` (la vista della sessione) e `prerequisiti_da_ripassare`, calcolati da `reviewConversationScope` (engine): prerequisiti diretti o indiretti dei concetti in piano, `learned`, con un target scaduto a `now` o da riconfermare.
Le azioni possono nominare il nodo attivo, i concetti in piano, quei prerequisiti e il concetto del target di «Spiegami di nuovo questo» (`otherConceptIds` di `runTutorAgent`).
Nei turni di studio `otherConceptIds` resta vuoto, qualunque intento porti il messaggio (FIXV05).
Nessuna conversazione produce evidenza, rating, avanzamento o completamento.

**«Spiegami di nuovo questo».**
Calcolata in lettura (`reviewExplainAgain`, `packages/db/src/review-explain-again.ts`) con `decideExplainAgain` sulla voce che «Prossimo ripasso» presenterebbe adesso (da `items[position]`, saltando quelle che la somministrazione salterebbe: vedi sotto), al `now` esplicito, solo se la review è `started` e nessuna prova della sessione è aperta.
All'avvio (ordinaria, lampo, prosecuzione) `beginReview` somministra la prima voce e, se merita l'offerta, annulla la somministrazione (savepoint) e lascia la review a `position` = quella voce, senza esercizio; «Prossimo ripasso» (`next_review`) somministra sempre la voce, ignorando l'offerta.
La scelta riusa `send_tutor_message` con `explainAgain` (validato sulla roadmap approvata).
La vista `ReviewSessionView.explainAgain` è facoltativa nello schema: i fatti `review_*` scritti prima di V05 restano leggibili; la vista corrente e `ReviewPlanView.sessions[].explainAgain` la portano sempre (`null` senza offerta).

**Prova e turno del Tutor (FIXV05).**
`firstServedItem` è il solo percorso delle voci: salta i target impegnati in un'altra sessione di review e le voci senza un esercizio idoneo che entri nel tempo rimasto.
La somministrazione lo usa con `administerExerciseInTransaction`, l'offerta con `reviewItemServable` (la stessa decisione di Exercises, in sola lettura).
Una prova di review che si apre chiude senza risposta i turni del Tutor ancora in corso (`supersedeActiveTutorTurns`, come per le somministrazioni differite): nessuna spiegazione è pubblicata a prova aperta, «Prossimo ripasso» non aspetta il Tutor e il messaggio del learner si può riprovare dopo la prova.

**Cancellazione mirata.**
`erase --session` di una sessione di review toglie anche turni, voci, tentativi e attività di studio della conversazione nata fra le prove (`tests/V05-review-help.test.ts`).

**Richiesta di studiare e ripresa (T21).**
In una sessione di review, oltre al cambio nodo, il codice prende la richiesta esplicita di studiare («Voglio studiare questo nodo», `isExplicitSessionChangeRequest` dell'engine, solo frasi intere): nessuna chiamata al provider, `next_step_proposed` con `learner_request`/`choose_node`, poi `next_node` e `activate_session`; la review resta `started` con le voci residue `pending`.
Nella UI la sezione «Passo richiesto» (`apps/web/app/review-next-step.tsx`) offre «Studia questo nodo» sul nodo della review e i nodi consigliati nello stato corrente (`recommendedNextNodes`, gli stessi che la mappa mostra «Consigliato»), non quelli del momento della proposta.
`reopenReview` usa la ripresa comune (`resumeTutorSession` con `kind: 'review'`): separatore, turni aperti chiusi, passo proposto prima della pausa non più proposto, messaggi in coda letti da un turno ordinario; nessun messaggio d'apertura del Tutor e nessuna nuova somministrazione: stessa sessione, stessa review, stesse attività (`tests/T21-acceptance.test.ts`).

# Studio effettivo e promemoria (V06)

**Studio effettivo.**
`study_activity_recorded` (fatto del progetto, `causedBy` = comando, scritto nella stessa transazione da `recordStudyActivity`, `packages/db/src/study-activity.ts`) per: risposta salvata (anche «Non lo so», review e lampo), chiarimento su un esercizio, messaggio al Tutor, interazione con un artefatto.
Login, letture, apertura di una sessione, retry e promemoria non scrivono nulla; la ripetizione di un comando non lo duplica.
`GET /api/account/study-activity` legge l’ultimo fatto fra i progetti dell’account; uno storico anteriore a V06 ricade sull’ultima risposta salvata.
La pausa è `classifyPause` (engine), soglia esclusiva `significantPauseHours` in `config/limits.json` (default 48), la stessa di `calculateReturnPlan`.

**Preferenze.**
`learner_reminder_preferences`, comando learner `set_reminder_preferences` (idempotente su `commandId`); disattivo di default, un solo canale, ora locale nel fuso dell'account (TZ: lo stesso del giorno del piano; un `timeZone` inviato col comando diventa il fuso dell'account, la preferenza non ne ha uno proprio).
Email è disponibile solo con SMTP configurato e indirizzo verificato; push (V08) solo con VAPID configurato e una sottoscrizione del learner.

**Push (V08).**
Configurazione `pushConfiguration` (`packages/db/src/push-configuration.ts`), letta allo stesso modo da web e worker: richiede una coppia P-256 coerente (la chiave privata genera la pubblica) e un contatto `mailto:`/`https:`, altrimenti push è spento e Diagnostica dice quale variabile correggere (`pushConfigurationProblem`).
`GET /api/push/configuration` dà disponibilità e chiave pubblica.
`learner_push_subscriptions` (una riga per learner) registra il permesso del browser (`default` | `granted` | `denied`) e, solo con permesso concesso e endpoint ammesso, la sottoscrizione; comando `set_push_subscription` (idempotente su `commandId`; in `learner_commands` resta solo lo SHA-256 di endpoint e chiavi), `subscription: null` la rimuove e disattiva il canale, mai con ripiego sull’email.
L’endpoint è scelto dal browser del learner: passa dai controlli di `@mentat/egress` (vedi `egress.md`) alla registrazione (`approvePushEndpoint`) e a ogni invio (`egressRequest`), con `MENTAT_PUSH_ENDPOINT_ORIGINS` come restrizione in più.
In «Account» il permesso si chiede solo su richiesta; il service worker `apps/web/public/push-worker.js` mostra la notifica e al clic apre l’app.
Il worker cifra il messaggio (aes128gcm, RFC 8291) e firma VAPID (ES256) con `node:crypto` prima di qualunque connessione (`apps/worker/src/web-push.ts`); l’endpoint non compare mai nei log.
Esito: risposta non 2xx o redirect del servizio push, oppure nessuna richiesta arrivata (connessione rifiutata, nome non risolto, configurazione assente) è un fallimento certo, riprovato dopo `retryAfterFailureMinutes`; 400, 401, 403, 413 e chiavi VAPID inutilizzabili sono rifiuti definitivi (`refused`: spendono il giorno, codice in Diagnostica); 404/410, endpoint non più ammesso o chiavi della sottoscrizione inutilizzabili rimuovono anche la sottoscrizione; timeout o connessione interrotta dopo la richiesta restano incerti.

**Invii.**
All’avvio e ogni minuto il worker registra in blocco il controllo dei learner che hanno disattivato il promemoria (nessun job) e accoda `review.reminder`, senza retry, per ogni learner che l’ha attivato.
La prima valutazione (`checkReminder`) è una transazione breve fuori dai posti del worker che registra il controllo e non prenota nulla; solo se c’è da inviare il job attende un posto generale (mai quello riservato agli interattivi), e lì `claimReminder` valuta di nuovo con i dati di quel momento, prenota e consegna: un arresto durante l’attesa non lascia prenotazioni e una disattivazione nel frattempo non invia.
Solo i job con un invio scrivono una riga `worker_executions`.
Sotto lock per learner applica `decideReminder` con la coda reale di `readReviewQueue` (le review che una lampo o una prosecuzione lasciata a metà trattiene contano ancora; solo quelle della review ordinaria avviata ne restano fuori), i limiti `reminders.maxPerDay` / `reminders.stopAfterUnanswered` / `reminders.retryAfterFailureMinutes` e il giorno locale, prenota `reminder_deliveries` (`sending` → `sent` | `failed` | `refused`, con il solo codice dell’errore in `failure_code`).
`failed` solo se il mancato invio è certo (risposta negativa del server, DNS, connessione rifiutata, timeout di connessione o di saluto, errore `ETLS` o `EAUTH`): libera il posto del giorno, riprovato dopo `retryAfterFailureMinutes`.
`refused` (solo push, vedi sopra) e un esito incerto (connessione chiusa o silenzio dopo l’invio, che lascia `sending`) spendono il posto del giorno ma non contano mai come «senza risposta»: al massimo un invio.
Timeout SMTP del worker: 10 s connessione, 10 s saluto, 10 minuti di silenzio (RFC 5321).
Contenuto: `reminderMessage` (engine), senza numeri, punti o streak; il piano «se… allora» si aggiungerà con V10.
Diagnostica: `GET /api/admin/diagnostics`, con i rifiuti push delle ultime 24 ore per codice.

# Piano «se… allora» (V10)

**Dati.**
`learner_return_plans` (una riga per learner dopo la presentazione o la scelta: `presented_at`, `decision` `saved` con `plan_text` o `declined` senza testo, oppure nessuna decisione; `packages/db/src/return-plans.ts`).
Nessuna riga = mai chiesto, come ogni account precedente a V10.
`GET /api/account/return-plan` → `{ prompt, decision, returnPlan }`: `prompt` vale true se il riquadro non è mai stato mostrato, nessuna scelta è fatta ed esiste una `learning_sessions` di tipo `study` dell'account.

**Una sola volta.**
Quando la vista di studio trova `prompt` true mostra il riquadro e invia `present_return_plan`, che registra `presented_at` (il primo vince; senza sessione di studio non registra nulla).
Da quel momento la domanda non torna in nessun progetto, scheda o sessione, anche senza scelta; il riquadro già sullo schermo accetta ancora «Salva» e «Non ora».
Il primo turno del Tutor aspetta: `useReturnPlanGate` trattiene `start_tutor` finché il riquadro non risulta non dovuto o il learner sceglie; se il server non risponde il Tutor parte.
Negli e2e il runner (`run-playwright.ts`) prepara un «Non ora» per ogni nuovo account, tranne nello spec V10.

**Comandi.**
`save_return_plan { text, reminder? }` (anche «Modifica» da «Oggi» e dalle impostazioni) e `decline_return_plan`, nel registro `learner_commands`.
Il testo diventa una riga: a capo e tabulazioni diventano spazi; caratteri di controllo e marcatori di direzione (U+202E e simili) danno 400.
Con `reminder` le preferenze passano da `applyReminderPreferences` nella stessa transazione: tutto o niente.
«Non ora» registra solo la prima scelta (409 `return_plan_already_decided` dopo); «Salva» si applica sempre.
Nessun messaggio in chat tocca il piano.
Il campo (`PlanField` in `apps/web/app/return-plan.tsx`, lo stesso nel riquadro, in «Oggi» e in Account) avvisa sotto di sé, legato con `aria-describedby`, che la frase comparirà nei promemoria, anche a schermo bloccato.

**Testo del learner.**
Solo in `plan_text`.
Nel registro dei comandi resta l'impronta HMAC-SHA256 del solo piano corrente, con la chiave dell'istanza (`instance_fingerprint_key`); ogni salvataggio sostituisce le impronte precedenti con `{"replaced": true}`, quindi un retry tardivo di un comando sostituito riceve 409 `command_id_reused`.
Nelle ricevute e nei log non c'è nulla.
Si cancella con l'account (cascata) o con `mentat erase --return-plan <account-id>`, che toglie il testo, non inventa una scelta (decisione vuota, domanda già fatta) e sostituisce le impronte con `{"erased": true}`; senza un piano salvato rifiuta e non cambia nulla.

**Promemoria e «Oggi».**
`claimReminder` legge il piano nella transazione della prenotazione e il worker lo ripete (`returnPlanSentence`) su email e push: una modifica vale dal promemoria successivo.
`GET /api/review-plan` espone `returnPlan`; `today-plan.tsx` lo mostra in una riga con «Modifica».
# Rientro dopo una pausa (V07)

**Rientro.**
Il primo calcolo del piano (`ensureReviewPlanInTransaction`, sotto il lock del learner) con l’ultima attività effettiva oltre `significantPauseHours` registra una riga `review_reentries` (unica per learner e attività di riferimento: refresh, retry, schede concorrenti, riavvio e giorni senza nuovo studio non ne creano un’altra) e una versione propria del piano (`trigger: 'reentry'`).
Senza studio precedente non c’è rientro.
Dopo il commit, sotto il lock del progetto, `publishReviewPlanFacts` pubblica `review_reentry_recorded` nel progetto dell’attività (mai su un progetto archiviato) e poi i fatti di versione (`reentryEventId` sulla versione del rientro; i fatti precedenti restano validi senza il campo).

**Composizione.**
Nel giorno del rientro il piano propone prima un richiamo scaduto per nodo, dando precedenza ai prerequisiti del nodo dell’ultima attività.
Se resta tempo, aggiunge gli altri richiami scaduti in ordine di coda, senza superare il tempo disponibile per la giornata.
Una prova di applicazione per riconfermare un obiettivo non sostituisce il richiamo e resta in coda.
Se manca il richiamo, il piano riserva il posto e chiede una sola preparazione di livello 2, senza suggerimenti e idonea a FSRS (`review_reentry_preparations`).
Se per lo stesso obiettivo, revisione e livello è già in preparazione un esercizio ordinario, il piano ne attende l’esito senza cambiarne il destinatario.
Al calcolo successivo usa l’esercizio se misura il richiamo, altrimenti richiede la prova mancante.
Una preparazione sospesa o fallita non produce esiti né altre richieste.
Memoria e scadenze non cambiano.

**Vista.**
`reentry` in `GET /api/review-plan`; «Oggi» mostra solo `orderReason` («Partendo da ciò che serve per Join.»), nessuna etichetta di rientro.

# Review residue dopo il campione (V09)

**Distribuzione.**
Nella stessa transazione che committa una valutazione (anche tardiva), `commitEvaluation` chiama `distributeReentryResiduals` (`packages/db/src/review-plan.ts`): se la somministrazione è un campione della review ordinaria del giorno dell'ultimo rientro, sotto il lock del learner (dopo quello del progetto, come nelle offerte) l'engine (`distributeReentryReviews`) mette le altre review dovute dei concetti valutati nei `reentryHorizonDays` giorni (`config/limits.json`, default 7) dopo il giorno dell'esito, ciascuna nel primo giorno la cui capienza (budget unico meno le review ordinarie che le scadenze attuali vi portano, di ogni progetto) la contiene; l'eccesso resta in coda oltre l'orizzonte.
Un voto tardivo in un giorno già coperto dalla versione precedente fa partire l'orizzonte da quel giorno: non ritira i residui del giorno né la priorità.
Entrano nel calcolo solo i richiami misurati e non contestati, senza chiarimenti.
Una risposta fuori tema non sposta gli altri obiettivi e non assegna priorità al nodo, neppure se arriva con giorni di ritardo dopo un richiamo misurato.
I target campionati non sono residui; un residuo senza item pronto non occupa budget.
Una versione nuova (`review_reentry_distributions`, righe per progetto in `review_reentry_distribution_items`) solo se cambia; vale l'ultima.
Fatto `review_reentry_distributed` per progetto, pubblicato dal worker dopo il commit con `publishReviewPlanFacts` (dopo il fatto del rientro); se un arresto lo impedisce, lo pubblica la lettura successiva del piano.

**Piano.**
`reentryDistributionOnDay`: un residuo non entra nel piano prima del suo giorno, l'eccesso non entra durante l'orizzonte; nei giorni dell'orizzonte i concetti di un campione `fail`/`partial` vengono per primi e le versioni portano `reentryEventId` (`review_plans.reentry_id`), quella che apre il giorno con `trigger: 'reentry_distribution'`.
La coda della lampo e delle offerte non trattiene i residui.
Un campione del rientro la cui valutazione è in `error`, finché è l'ultima somministrazione del target, non viene riproposto nel giorno del rientro né nel successivo (la risposta resta recuperabile con «Riprova»); dopo torna dovuto come ogni target.
Le altre valutazioni in `error` non tolgono il target dalla coda.
Memoria, `dueAt` ed evidenze non cambiano.

# Il ritorno presentato come una review ordinaria (V11)

**Scheda.**
In «Oggi» ogni review proposta è una scheda con il titolo ordinario `Ripasso · <tema> · <n> nodi · ~<m> min` (`reviewCardTitle`: nodi distinti degli item, stima arrotondata per eccesso), anche il giorno di un rientro: nessuna etichetta, giorni trascorsi, review perse o debito.
Nel corpo il numero di ripassi («<n> ripassi», V04) e, solo nel progetto di riferimento, `reentry.orderReason`.
Comandi: «Inizia», «Sessione lampo» (nella scheda del progetto in testa alla coda; altrimenti il pulsante resta sotto il piano) e «Non ora».

**«Non ora».**
Stato della sola visita (`notNowKey(planDay, projectId)` in `project-dashboard.tsx`, `todayCards`): nasconde la scheda e la proposta nel pannello del progetto, senza comandi né fatti; versione del piano, giorni, scadenze e completamenti non cambiano.
Il totale «Piano di oggi» conta le sole schede visibili; la «Sessione lampo» resta disponibile sotto il piano.
Il focus resta sull'intestazione «Oggi» e una regione `status` lo dice in parole.
Un nuovo caricamento della pagina è una nuova visita.
Una review già iniziata non si nasconde.

**Studio raggiungibile.**
In «Sessioni aperte o in pausa» una sessione di studio in pausa ha «Riprendi» (`studySessionControl`): il cambio di focus ordinario (come «Riprendi nodo»); solo a cambio confermato la pagina va a `#project-<id>` e il focus passa al link «Riprendi» della stessa riga.
Una sessione attiva ha il link «Riprendi» (nome accessibile «Riprendi lo studio di <tema>»).

**Conclusione.**
`GET /api/review-plan` espone `distributedReviews`: per progetto, i concetti che l'ultima distribuzione V09 dell'ultimo rientro mette entro l'orizzonte (`conceptIds`) e quelli lasciati in coda oltre (`deferredConceptIds`); presente il giorno del rientro e il giorno in cui un voto tardivo distribuisce, vuoto negli altri.
Un solo accesso a `review_reentries` per lettura (`planReentryViews`).
«Ripasso di oggi fatto» di una review ordinaria lo dice in parole (`distributionSentences`: «Gli altri ripassi di Repliche arrivano nei prossimi giorni…», «Altri ripassi di … restano in coda…»), senza dichiarare ricordato un nodo; nel giorno di un voto tardivo le stesse frasi stanno nel pannello del progetto.
«Riprendi la sessione su …» sta nella regione della conclusione.
# Adesione, copertura e ritorno nella lettura personale (I18)

La lettura personale (`readProgressReading`, `packages/db/src/progress-reading.ts`) porta `reviews: { adherence, coverage, days, return }`, calcolato dall'engine (`review-adherence.ts`) senza fatti nuovi; se questa parte fallisce vale `null` e il resto della lettura resta servito.
**Piano storico:** per progetto e giorno (nel fuso del piano) la riga `reviews` ordinaria non `superseded`: quella avviata, o l'ultima proposta del giorno; le versioni successive superano solo le proposte del proprio giorno.
Completata = somministrazione `evaluated` nella sessione di quella review; `pending`/`error` e le proposte di oggi non ancora avviate restano a parte (`unmeasured`).
**Bisogno reale:** dalla storia della memoria, non dai piani: le scadenze FSRS dopo ogni osservazione valida (`memoryDueEpisodes`, ricostruzione sul prefisso con l'algoritmo attuale) e le riconferme dei target appresi rivisti da una versione della roadmap (`reviewNeeds`); una nuova revisione o la rimozione chiude il bisogno.
Un periodo aperto si legge fino a ora.
**Ritorno:** del learner, su tutti i suoi progetti: i fatti `session_switched` e gli `study_activity_recorded` dopo almeno un'ora senza attività, blocchi di 24 h e di 7 giorni dalla prima sessione.
Indici in `0069_I18_review_reading.sql`.

# Memoria e piano nella vista tester (I19)

`GET /api/projects/:id/tester/memory` (`readTesterMemory`, `packages/db/src/tester-memory.ts`; SDK `getTesterMemory`; pannello `apps/web/app/tester-memory.tsx`, letto solo su «Mostra») serve al titolare con la vista tester abilitata e accesa, in uno snapshot REPEATABLE READ di sola lettura (`inTesterSnapshot`): per target della roadmap approvata la memoria FSRS attuale (`target_memory_states`), le istantanee della revisione (`memory_snapshots`) e la quota del progetto nell'ultimo piano del learner con motivo (`due`/`needs_verification`) e versione, senza scadenza: il giorno del piano non è la scadenza della memoria.
Per risposta: difficoltà Elo dell'item salvata con la previsione, difficoltà FSRS dell'istantanea scritta dalla sua valutazione, difficoltà percepita.
Confronto `easy-recall-v1` (engine `compareEasyRecall`): ogni risposta che FSRS conta è abbinata alla successiva dello stesso target; veloce = consegna − somministrazione ≤ `fastAnswerDurationFactor` × durata stimata dell'item (`config/limits.json`, default 0,5), oppure ≤ `fastAnswerSeconds` (default 30) solo se l'item non ha stima, dichiarato su ogni osservazione (`fastBasis`, `fastLimitSeconds`); ogni osservazione conserva livello, tipo d'esercizio e versione della policy FSRS dell'evidenza, e le fasce di giorni `[from, to)` sono separate per livello e policy; differenza solo dove ci sono entrambi i gruppi, e sotto `minSample` (5) risposte in un gruppo la fascia è dichiarata «campione piccolo».
Esclusi per motivo: le risposte che FSRS non conta (`invalid_evidence`, `after_clarification`, `not_measured`, dalla regola della ricostruzione `uncountedMemoryObservation`), la coppia che scavalca una di esse (`uncounted_answer_between`), `no_next_recall`, `revision_changed`, `no_comparable_interval`.
`basedOn` è l'istantanea in vigore prima della valutazione del richiamo.
Elenchi alle 100 voci più recenti con `…Truncated`; i conteggi leggono tutto lo storico.
Indici `0075_I19_tester_memory.sql`.

# Account disattivato (V12)

La disattivazione cambia solo `accounts.deactivated_at` (e revoca le sessioni): piani storici, fatti, istantanee, piano «se… allora», preferenze e sottoscrizione push restano.
Mentre l'account è disattivato non si calcola nessun piano (`ensureReviewPlanInTransaction` legge l'account con `FOR SHARE` prima del lock del piano e restituisce la versione corrente), non si pubblicano fatti né richieste di esercizi del piano (`underLiveProject` ricontrolla l'account sotto il lock del progetto; `publishReviewPlanFacts` lascia il resto non pubblicato) e non si prenota nessun promemoria (`claimReminder`, nello slot subito prima dell'invio, legge l'account con `FOR SHARE`; un invio fallito è ritentato solo da una nuova valutazione).
La disattivazione aspetta un calcolo, una pubblicazione o una prenotazione in corso.
Alla riattivazione la prima lettura pubblica intatto ciò che era rimasto e la pianificazione riparte dalle scadenze originali: oltre la pausa significativa è un rientro (V07), senza evidenze sintetiche.

# Conservazione, export e cancellazione (V13)

I dati di review sono dati pedagogici persistenti: la ritenzione tecnica (F19, `applyTechnicalRetention`) tocca solo i contenuti tecnici di `provider_attempts`, quindi piani, proposte, rientri, istantanee FSRS, attività, piano «se… allora» e preferenze restano leggibili ed esportabili oltre i 90 giorni; la telemetria non è mai la loro fonte.
L'export personale (F22, `data-export-categories.ts`) li porta in `review_plans` (ogni versione con le proposte per progetto, anche superate, e le sessioni scelte: `ordinary`, `quick`, `voluntary` con `parentReviewId`), `review_budgets`, `review_reentries` (campioni e distribuzioni con le voci), `memory_snapshots` più `review_policies` (ogni politica citata con la configurazione completa), `study_activity`, `return_plan`, `preferences`, `reminders`.
La cancellazione dell'account (F23) li elimina in cascata con le sottoscrizioni push e i job dei promemoria; ogni tabella ha una FK verso l'account o il progetto, quindi un risultato tardivo non ricrea nulla.
`mentat erase --project` toglie il progetto anche dai dati tenuti con l'account o con un altro progetto (`need` dei piani, `priority_concepts` delle distribuzioni); `mentat erase --return-plan` il solo piano «se… allora».
Elenco per tabella: `decisions/V13.md`.
