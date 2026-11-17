# Telemetria Diagnostica

L'operatore configura `MENTAT_TELEMETRY_DESTINATION`, già mostrata nell'informativa, con il proprio endpoint OTLP/HTTP JSON metrics. HTTP è ammesso per un collettore locale; per reti non fidate usare HTTPS. L'URL non ammette credenziali, query o frammenti; un'origine senza percorso usa `/v1/metrics`. Redirect vietati. L'eventuale autenticazione al servizio di monitoraggio è responsabilità del reverse proxy dell'operatore: non inserire segreti nella destinazione pubblicata ai learner.

## Dati ammessi e autorizzazione

La whitelist dell'engine ammette solo numeri finiti non negativi per tempi del Tutor (primo token e fine), errori e scarti tecnici del provider, lavori ed errori del worker, token input/output/cache e costi USD noti. Nessun campo libero, nome di modello, attributo personale, testo, email, username, segreto o esito pedagogico è serializzabile. I costi mancanti non diventano zero. Non si esportano eccezioni grezze o prompt. Non esiste una vista amministrativa sui dati individuali.

Le preferenze F vengono rilette in background prima di **ogni tentativo**, insieme all'esistenza della sorgente e allo stato attivo dell'account. Nulla parte senza scelta completata, destinazione corrispondente e autorizzazione Diagnostica. I riferimenti alle sorgenti restano soltanto nella coda locale, per questi controlli; non sono attributi OTLP. Revoca e cancellazione mirata invalidano le copie in memoria tramite una notifica transazionale; se una notifica va persa, il controllo della sorgente e delle preferenze precede comunque l'invio. Una richiesta già ricevuta dal collettore non è ritirabile: cancellazione remota ed enforcement della conservazione sono responsabilità dell'operatore.

## Limiti fissi e isolamento dal turno

- Per processo web: **256 record**, massimo **16 misure numeriche** per record; il lotto in volo resta incluso nella capacità. Gli identificativi transitori hanno dimensione fissa. Nessuna persistenza o crescita oltre il limite, nessuna coda parallela di retry.
- Un lotto contiene al massimo **32 record**, un solo invio alla volta, tick di **1 secondo**, timeout HTTP di **2 secondi**. L'eccesso viene scartato. Un fallimento mantiene gli stessi record entro la capacità e riprova al tick successivo, senza attendere nel percorso learner.
- Campionamento esplicito **100%** dei soli record tecnici ammessi finché c'è spazio; nessuna esportazione di tracce. Non è una contabilità completa: saturazione, restart o chiusura del processo perdono copie. In una distribuzione con più API, le notifiche dei lavori possono essere osservate da più processi: i conteggi sono diagnostici best-effort, non fatturazione.
- Il processo web non avvia invii durante i propri turni Tutor e interrompe il tentativo già in corso quando inizia un turno. Le altre API continuano a usare soltanto i fatti autoritativi: POST, SSE e snapshot non dipendono dall'exporter. I lavori producono notifiche PostgreSQL tecniche best-effort dopo la conclusione, non richieste HTTP nel worker.
- Creazione e scadenza a **90 giorni** accompagnano ogni copia, usando la stessa durata di F19. Il retry non cambia `timeUnixNano` né l'attributo `mentat.expires_at_unix_nano`; allo scadere la copia locale viene scartata. Il collettore deve usare questa scadenza originaria, non il momento dell'ultimo arrivo.

## Prove e loro limite

`I02-acceptance` usa provider e collettore HTTP locali. `I02-diagnostics-transport` verifica la capacità incluso il lotto in volo, il timeout, la revoca e il retry a cavallo dei 90 giorni. `I02-diagnostics-api` confronta sei coppie di turni equivalenti, alternando ordine acceso/spento dopo warm-up; misura POST, conferma SSE e snapshot. Rumore dichiarato in anticipo: **1000 ms** sulla media, per contesa CPU/Postgres dello slot Boat condiviso, non uno SLO di produzione. Verifica inoltre il blocco degli invii durante un turno sospeso al provider, il collettore interrotto e la cancellazione mirata di sessione/progetto.

I test attestano solo il trasporto controllato e l'assenza di dati vietati. Non attestano credenziali, disponibilità, compatibilità specifica o cancellazione effettiva di un servizio remoto reale. Qualità e Contenuti sono fuori da questo exporter.
