# Telemetria Diagnostica

L'operatore configura `MENTAT_TELEMETRY_DESTINATION`, già mostrata nell'informativa, con il proprio endpoint OTLP/HTTP JSON metrics.
HTTP è ammesso per un collettore locale; per reti non fidate usare HTTPS.
L'URL non ammette credenziali, query o frammenti; un'origine senza percorso usa `/v1/metrics`.
Redirect vietati.
L'eventuale autenticazione al servizio di monitoraggio è responsabilità del reverse proxy dell'operatore: non inserire segreti nella destinazione pubblicata ai learner.

## Dati ammessi e autorizzazione

La whitelist dell'engine ammette solo numeri finiti non negativi per tempi del Tutor (primo token e fine), errori e scarti tecnici del provider, lavori ed errori del worker, token input/output/cache e costi USD noti.
Nessun campo libero, nome di modello, attributo personale, testo, email, username, segreto o esito pedagogico è serializzabile.
I costi mancanti non diventano zero.
Non si esportano eccezioni grezze o prompt.
Non esiste una vista amministrativa sui dati individuali.

Le preferenze F vengono rilette in background prima di **ogni tentativo**, insieme all'esistenza della sorgente e allo stato attivo dell'account.
Nulla parte senza scelta completata, destinazione corrispondente e autorizzazione Diagnostica.
I riferimenti alle sorgenti restano soltanto nella coda locale, per questi controlli; non sono attributi OTLP.
Revoca e cancellazione mirata invalidano le copie in memoria tramite una notifica transazionale; se una notifica va persa, il controllo della sorgente e delle preferenze precede comunque l'invio.
Una richiesta già ricevuta dal collettore non è ritirabile: cancellazione remota ed enforcement della conservazione sono responsabilità dell'operatore.

## Limiti fissi e isolamento dal turno

- Per processo web: **256 record**, massimo **16 misure numeriche** per record; il lotto in volo resta incluso nella capacità.
  Gli identificativi transitori hanno dimensione fissa.
  Nessuna persistenza o crescita oltre il limite, nessuna coda parallela di retry.
- Un lotto contiene al massimo **32 record**, un solo invio alla volta, tick di **1 secondo**, timeout HTTP di **2 secondi**.
  L'eccesso viene scartato.
  Un fallimento mantiene gli stessi record entro la capacità e riprova al tick successivo, senza attendere nel percorso learner.
- Campionamento esplicito **100%** dei soli record tecnici ammessi finché c'è spazio; nessuna esportazione di tracce.
  Non è una contabilità completa: saturazione, restart o chiusura del processo perdono copie.
  In una distribuzione con più API, le notifiche dei lavori possono essere osservate da più processi: i conteggi sono diagnostici best-effort, non fatturazione.
- Il processo web non avvia invii durante i propri turni Tutor e interrompe il tentativo già in corso quando inizia un turno.
  Le altre API continuano a usare soltanto i fatti autoritativi: POST, SSE e snapshot non dipendono dall'exporter.
  I lavori producono notifiche PostgreSQL tecniche best-effort dopo la conclusione, non richieste HTTP nel worker.
- Creazione e scadenza a **90 giorni** accompagnano ogni copia, usando la stessa durata di F19.
  Il retry non cambia `timeUnixNano` né l'attributo `mentat.expires_at_unix_nano`; allo scadere la copia locale viene scartata.
  Il collettore deve usare questa scadenza originaria, non il momento dell'ultimo arrivo.

## Prove e loro limite

`I02-acceptance` usa provider e collettore HTTP locali: nessun invio prima della scelta, solo dati tecnici dopo, il turno del learner che si completa mentre il collettore non risponde, il blocco degli invii durante un turno sospeso al provider, il collettore interrotto e la cancellazione mirata di sessione/progetto.
`I02-diagnostics-transport` verifica la capacità incluso il lotto in volo, il timeout, la revoca e il retry a cavallo dei 90 giorni.
Nessun test misura la latenza: il confronto di medie fra turni con telemetria accesa e spenta dipendeva dal carico della macchina che lo eseguiva ed è stato tolto.

I test attestano solo il trasporto controllato e l'assenza di dati vietati.
Non attestano credenziali, disponibilità, compatibilità specifica o cancellazione effettiva di un servizio remoto reale.
Qualità e Contenuti sono fuori da questo exporter.

# Telemetria Contenuti (I13)

## Autorizzazione corrente
Una fonte (voce di conversazione, esercizio, risposta con verdetto, contestazione, artefatto) entra in una copia solo se, quando il worker la prepara e di nuovo prima dell'invio, Contenuti è autorizzato per l'account: in self-hosted decisione dell'amministratore e consenso del learner, in managed il learner; mai minori né account di test; sempre per la versione corrente dell'informativa e la destinazione dichiarata.
Dal primo salvataggio nel Notebook, il progetto non è più idoneo per Contenuti: il testo delle fonti può restare nelle risposte del Tutor anche dopo la rimozione della fonte.
Le fonti e le decisioni condividono la sequenza `content_source_seq` (migrazione 0062): una fonte è coperta solo se successiva a tutte le decisioni correnti richieste, quindi il cambio d'informativa sospende gli invii e il consenso dato dopo non recupera il passato.
Le fonti precedenti alla migrazione non sono mai copiate.

## Esclusioni e minimizzazione
Un progetto con una sorgente privata (token, cartella `local:`, host di `MENTAT_GIT_INTERNAL_HOSTS`) o archiviato non produce copie; la sorgente privata mostra l'avviso `PRIVATE_SOURCE_CONTENT_NOTICE`.
La stessa esclusione vale dopo la prima modifica del Notebook o della preferenza di ricerca web nel progetto. Resta in vigore dopo la rimozione dell’ultima fonte o la revoca della ricerca.
Allegati, letture di altri progetti e risposte che hanno letto allegati restano marcatori senza contenuto.
Del codice pubblico partono solo riferimenti (URL, commit, file, righe); nei progetti con repository il codice nei testi è sostituito da `[codice omesso]`.
I testi passano per `minimizePersonalData` (email, telefoni, link, segreti, identificativi noti dell'account, nomi riconosciuti da segnali o da due parole maiuscole).
Limiti dichiarati: un nome isolato senza segnale o in minuscolo non è riconosciuto; mancano campioni reali autorizzati per misurarne l'efficacia.
Il fatto permanente «il progetto ha avuto allegati» (`projects.first_attachment_at`, G13) e i nomi degli allegati restano anche dopo l'archiviazione o la cancellazione dell'allegato: le risposte che hanno letto il repository in un progetto con allegati non partono e i nomi degli allegati sono tolti dai testi come identificativi noti (G21).
I testi del learner del progetto partono come gli altri.

## Formato e invio
Ogni `limits.contentTelemetryIntervalSeconds` il worker, in uno slot di background che cede al lavoro interattivo, prepara le copie in `content_telemetry_copies` e le invia con `POST <origine destinazione>/v1/content` e corpo `{level:'content', records}`.
Ogni record ha `copyId`, `subject` (pseudonimo per account), `conversation` (HMAC della sessione), `category` tra `answer_verdict`, `contestation`, `transcript`, `exercise`, `artifact`, `collectedAt` e `expiresAt` a 90 giorni; nessun ID di prodotto, email, nome utente o URL privato.
Solo una risposta 2xx segna la copia come inviata; un errore la ritenta al giro successivo con la stessa scadenza, mai dopo di essa.
Archiviazione chiude le copie non inviate; la cancellazione mirata elimina quelle non inviate e riduce quelle inviate a un riferimento (`erased_at`) per una richiesta di cancellazione remota, che resta compito del servizio di raccolta.
Il collettore dei test controlla solo il payload: non prova protocollo, credenziali o cancellazione di un servizio reale.

Revisione I13: la privatezza di una risposta del Tutor è fissata quando un'erasure riscrive le sue letture (`tutor_turns.content_excluded`, mai riportato a falso); preparazione e presa dei lotti prendono i lock per account della cancellazione mirata e marcano `attempted_at` prima della richiesta, così una copia cancellata in volo resta come riferimento (id, account, scadenza, senza fonte né categoria) fino alla scadenza.
La minimizzazione toglie anche ogni parola maiuscola dentro la frase (falsi positivi accettati: luoghi, tecnologie fuori elenco) e, nei progetti con repository, le righe che sembrano codice.
Eccezioni (NAMES): resta una parola maiuscola isolata dentro la frase che è esattamente il titolo di un concetto della roadmap approvata del progetto o una tecnologia comune dell'elenco di `personal-data.ts`, nei testi come in ogni stringa annidata di una risposta; segnali di nome, sequenze di parole maiuscole, identificativi noti, nomi degli allegati e segreti restano tolti.

# Telemetria Qualità (I14)

## Autorizzazione e copertura
Qualità parte solo per gli account autorizzati come in I13 (fase di scelta, istanza, scelta del learner, destinazione dichiarata; mai minorenni o account di prova) e solo per fatti successivi a tutte le decisioni correnti richieste (`telemetryConsent(...).qualitySince`, posizione nella sequenza `content_source_seq`).
Evidenze, contestazioni e scelte «Riformula» hanno la posizione dalla 0062: quelle successive a un consenso Qualità registrato sotto I13 partono, anche se precedono la 0065.
Sblocchi, target appresi, segnalazioni di artefatti, verifiche dei modelli e ritiri di item la hanno dalla 0065: quelli salvati prima non partono mai.
Ogni fatto visto ha un segno in `quality_telemetry_sources` (`pending`, `reserved`, `reported`, `expired`): un fatto riportato o scaduto non riparte mai.

## Report di istanza e soglia
L'unità che parte è un report dell'istanza per periodo (`quality_reports`), mai di un learner: nessun `copyId` per learner, nessun raggruppamento per account.
`packages/engine/src/quality-telemetry.ts` costruisce i record senza progetto (`conditional_unlocks` per motivo, `rephrase_choices` per scelta, `artifact_reports` per tipo, `model_verifications` per ruolo ed esito, `prediction_comparison` per livello, policy e fascia di probabilità, con media delle previsioni e tasso osservato) solo per i gruppi con almeno `limits.qualityMinimumLearners` learner distinti (5 di default, da confermare), con il loro numero in `learners`.
I record per item e target (`exercise_outcomes`, `learning_measures`, `pool_item`) nominano un progetto, quindi un learner: partono solo tutti insieme, in un report in cui i learner distinti di questi fatti sono almeno la soglia.
Ogni fatto si segna una sola volta, alla prima lettura, con la chiave del suo gruppo (`group_key`); la lettura prende solo fatti mai segnati, i più vecchi prima (`limits.qualityReadBatch` per tipo, 1000 di default), quindi avanza sempre.
La soglia si valuta in SQL su tutti i segni in attesa, non su una finestra: i fatti sotto soglia non fermano mai quelli nuovi.
Il lotto di un report (al massimo `qualityReadBatch` fatti per famiglia) prende il primo fatto di ogni learner di ogni gruppo prima del secondo di chiunque.
Sotto soglia i fatti restano `pending` e si accumulano per i report successivi, al massimo 90 giorni dal primo avvistamento, poi `expired` senza partire; un'istanza con meno learner autorizzati della soglia non esporta mai Qualità.
Nessun testo, nessun ID di prodotto; `targetRevision` è un intero o `null`.

## Slug o pseudonimo
`quality_sensitive_projects` è scritta dai trigger dei produttori (0065: import o sorgente privata G06/G07/G08, allegati G13, contesto personale di una preparazione) e dal worker per i progetti in dubbio; nessuna riga viene tolta, salvo con la cancellazione del progetto.
Il nome è deciso alla costruzione del report, uguale per tutto il progetto: il target di un progetto sensibile parte con uno pseudonimo casuale di 128 bit (`quality_pseudonyms`), stabile e quindi collegabile fra periodi (è di un solo learner: identificabilità residua da confermare), la cui corrispondenza resta solo nel database locale (anche nei suoi backup).
Ogni item riceve uno pseudonimo nuovo in ogni report e non ne conserva alcuno: nulla di inviato prima che il progetto diventi sensibile ricompare dopo.

## Formato, invio e corse
Ogni `limits.qualityTelemetryIntervalSeconds` il worker, in uno slot di fondo: (1) in una transazione breve senza lock degli account cancella i report scaduti, tiene come riferimento senza record (`uncertain_at`) le prenotazioni rimaste da una corsa morta (oltre un'ora, I16), fa scadere i segni in attesa da oltre 90 giorni (saltando le righe tenute da altri) e dimentica i segni degli account cancellati; (2) segna i fatti mai letti, sotto il lock condiviso `mentat.telemetry.decisions` e i lock `mentat.contents.<account>` (ordinati) dei soli loro account; (3) prenota il report: stessi lock, sui soli account del lotto scelto, poi le righe Qualità, e segna `reserved` i fatti contati; (4) invia fuori da ogni transazione `POST <origine destinazione>/v1/quality` con corpo `{level:'quality', reportId, learners, collectedAt, expiresAt, records}` (≤ 2 s); (5) conferma sotto gli stessi lock.
Il salvataggio delle preferenze prende il lock delle decisioni in esclusiva prima della riga `accounts`, la cancellazione mirata il lock dell'account: l'ordine è sempre decisioni → account → righe.
Se nel frattempo una cancellazione (che azzera `records` e segna `erased_at` di ogni report con fatti dei progetti cancellati) o una revoca ha toccato il report, consegnato resta solo il riferimento (`records` nullo, `sent_at`, `erased_at`) per una richiesta di cancellazione remota; non consegnato viene tolto e i suoi fatti tornano `pending` (quelli di un account revocato non sono più coperti e scadono).
Un rifiuto del collettore toglie il report; un timeout (esito incerto, I16) lo tiene come riferimento senza record: in entrambi i casi i fatti ripartono nel report successivo, con `reportId` e pseudonimi di item nuovi, quindi un timeout dopo la ricezione può far contare due volte gli stessi fatti al collettore (residuo dichiarato).
L'archiviazione non tocca queste tabelle: i fatti di un progetto archiviato non si leggono e restano in attesa.
Alla scadenza del report resta solo l'identificativo dei fatti visti.
Il protocollo di un servizio reale (OpenTelemetry) e le sue credenziali restano input esterni.

# «Dati inviati» e cancellazione delle copie (I16)

## Vista
`/telemetry/sent` (API `GET /api/telemetry/sent`, SSE `GET /api/telemetry/sent/events`) mostra al learner lo pseudonimo `subject`, le copie Contenuti consegnate e i report Qualità d'istanza partiti in un periodo a cui ha contribuito (`quality_report_accounts`: solo che è partito, mai il contenuto altrui), con destinazione, periodo, raccolta, invio e scadenza; le copie preparate, mai inviate (`never_sent` se ritirate dalla revoca) o con esito incerto (`uncertain`); le richieste di cancellazione con stato locale e remoto.
Liste limitate alle 1000 voci più recenti, `totals` conta tutto; tutto è letto in una sola istantanea (`REPEATABLE READ`), così il cursore corrisponde alle liste.
Destinazione registrata per copia e report dalla 0072; le righe precedenti la mostrano come non registrata.

## Revoca, rifiuto, esito incerto
La revoca ferma il giro successivo: le copie non inviate restano come marcatore senza testo (`withdrawn_reason = 'revoked'`) e la fonte non viene ripreparata; ciò che è già partito resta elencato fino alla scadenza o a una richiesta.
L'invio distingue il rifiuto esplicito (risposta 4xx: copia di nuovo «preparata», report eliminato) dall'esito incerto (5xx, anche da un gateway, timeout o rete: la copia, o il report senza record, resta come riferimento con `uncertain_at`; la copia è nominata dalle richieste successive).

## Richieste di cancellazione
Tre origini: il learner (`POST /api/commands/request_telemetry_deletion {commandId}`, idempotente), la cancellazione mirata (`targeted_erasure`, nella stessa transazione) e la chiusura dell'account (`requestAccountTelemetryDeletion`, da chiamare da F23 dopo `lockAccountContents`; la richiesta sopravvive all'account).
Ognuna è una riga del registro di Fondamenta (`deletion_events`, `telemetry_request`).
Il worker, prima del giro Contenuti, rimuove localmente sotto il lock dell'account (record nulli, marcatore `deletion_requested`, fatti Qualità dell'account in attesa o prenotati scaduti), poi invia a ogni destinazione che ha ricevuto `POST <origine>/v1/deletions {requestId, subject, copyIds}`, soli pseudonimi delle copie Contenuti.
Una richiesta non accettata riprova dopo un'attesa che raddoppia da 5 s fino a 6 ore, così un collettore dismesso non ferma le altre.
Stati remoti: `pending`, `delivered_unconfirmed` (2xx: mai una conferma), `undeliverable` (scaduto tutto ciò che nomina), `not_needed` (nessuna copia Contenuti era partita).
I report Qualità sono aggregati d'istanza (almeno k learner, nessun valore individuale): nessuna richiesta li svuota o li nomina, né crea uno pseudonimo per chi ha solo Qualità; scadono 90 giorni dopo la raccolta, come dice la pagina.
Senza servizio, protocollo e credenziali reali la cancellazione remota non è verificabile: i test controllano solo il corpo ricevuto da un collettore controllato.

L'amministratore self-hosted legge lo stato di ogni richiesta con `GET /api/admin/telemetry-deletions` (SDK `getAdminTelemetryDeletions`, schema `AdminTelemetryDeletionsSchema`): identificativo, origine, data, stato locale e remoto, mai l'account o lo pseudonimo, anche dopo la chiusura dell'account.
