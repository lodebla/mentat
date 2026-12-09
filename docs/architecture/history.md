---
title: Storico ricercabile e domande aperte (T17)
lastUpdated: 2026-11-23
knowledge:
  - observed
---

# Storico ricercabile e domande aperte

## Strumenti interni del Tutor

`list_sessions`, `search_history`, `read_history` e `read_pretest` (`HISTORY_TUTOR_TOOLS`, `packages/llm/src/tutor-tools.ts`) sono strumenti interni di sola lettura: li riceve soltanto il Tutor (`apps/web/src/lib/tutor-conversation.ts`), mai un generatore, e ognuno conta nel tetto di letture del turno (5; 15 con repository) come `read_node`. La logica è in `packages/db/src/history-tools.ts`. Il system prompt dice al Tutor di usarli anche di sua iniziativa: per le domande del pretest, per le sessioni degli altri nodi e quando l'argomento è simile a qualcosa già affrontato.

- `scope`: `project` (predefinito), `all` o l'ID di un progetto. Raggiunge soltanto progetti dello stesso account; il progetto corrente sempre, gli altri solo se non archiviati e non esclusi con «Escludi dalla ricerca dagli altri progetti» (R06), anche per ID. Una sessione o un progetto non raggiungibili rispondono con lo stesso errore di quelli inesistenti.
- `search_history`: ricerca testuale Postgres (`to_tsvector('italian', text)`, indice GIN parziale), per rilevanza e poi recenza; filtri `from`/`to` (giorni ISO in UTC, `to` include l'intero giorno); estratto di circa 300 caratteri attorno al primo termine trovato. Predefinito 10 risultati.
- `read_history`: ultime 20 voci della sessione, oppure quelle prima (`before`) o dopo (`after`) il `seq` di una voce; la risposta dà `earlier`/`later` per proseguire. Il cursore di una voce trovata da `search_history` è il suo `seq`.
- `list_sessions`: sessioni recenti (la più recente per prima) con progetto, nodo, inizio e fine, numero di messaggi e riassunto di continuità (senza le righe degli allegati citati).
- `read_pretest`: le domande già valutate del pretest del progetto corrente, dalla prima: item (con la soluzione, come in `read_node`), risposta, esito, criteri e dettaglio del revisore, target e nodo. Il pretest non ha sessione e copre più nodi, quindi non compare in `read_history`; le domande aperte o in valutazione restano fuori. Le fonti archiviate restano segnaposto.
- Limiti (`history.*` in `config/limits.json`): predefiniti e massimi per ogni chiamata, caratteri dell'estratto.

Visibilità: soltanto voci consegnate e non interrotte (quelle che il Tutor vede nel contesto); esiti mostrati come etichetta, target e livello, mai soluzione, criteri o risposta di riferimento; nessuna voce solo-interfaccia o statistica. Fa eccezione `read_pretest`, che resta nel progetto corrente e dà quello che `read_node` dà già per le evidenze di un nodo. Gli allegati compaiono per nome (o segnaposto «archiviato/cancellato») nel progetto corrente e come `[fonte del progetto «X» (nodo N): allegato|repository]` negli altri, così come le letture di fonti dei turni.

Le letture non toccano evidenze, progresso, padronanza, memoria o disponibilità. Registrano solo `tutor_turns.read_sources` (etichetta `storico:…`, mostrata come «Sto leggendo…»). Il risultato non viene conservato in `confirmed_reads` né altrove: vive solo nel ciclo dell'agente che l'ha chiesto, così una riprova o un nuovo tentativo del turno rifà la chiamata con le regole di allora (esclusione, archiviazione, cancellazione). L'etichetta di una sessione non raggiungibile è generica. La cancellazione mirata (sessione o progetto) toglie le etichette `storico:` dai turni e dagli eventi di tutti i progetti dell'account (`eraseHistoryCopies`). `read_history` impagina un unico flusso ordinato di messaggi ed esiti: limite e cursori valgono per entrambi.

## Log paginato e domande aperte

`readConversation` restituisce le ultime 50 voci (`CONVERSATION_PAGE_ENTRIES`) con `olderCursor` (il `seq` della più vecchia) quando ce ne sono di precedenti; lo stesso vale per gli eventi `conversation_updated`. `GET /api/projects/:id/conversation?sessionId&before[&limit]` (SDK `getConversationPage`) legge la pagina precedente. Il contesto del Tutor legge sempre tutto il log (`'all'`).

Una domanda del Tutor (`ask`) è aperta (`open: true` sulla voce) se nessuna voce le risponde e la conversazione è andata oltre: una voce successiva del Tutor la supera, il learner ha scelto «Prossimo nodo», il Tutor ha concluso l’attività, oppure la sessione è stata ripresa dopo di lei o non è più attiva. Un messaggio ordinario si collega da solo all’ultima domanda senza risposta. «Rispondi» e i pulsanti delle opzioni inviano `replyToEntryId`; il server accetta una domanda aperta della sessione attiva o un’opzione valida della domanda corrente. Una scelta non è un comando di cambio nodo, anche se il testo coincide. Nessun promemoria né contatore.

## Fine attività e scelta del nodo

Il Tutor invia `next` solo con `reason` (`objective_met`, `stuck`, `learner_request`). Il commit del turno pubblica `next_step_proposed`: la proposta resta nello snapshot e nello stream mentre un turno in coda prepara la risposta, finché non la sostituisce una nuova azione confermata o si riprende la sessione. Il codice offre la scelta del nodo se il learner la chiede direttamente; altrimenti aggiorna il piano Review globale prima di prendere il lock del progetto, poi offre review, nodi raccomandati o un breve ripasso facoltativo. Nessuna proposta cambia l’attivazione, le evidenze o le scadenze FSRS.

«Prossimo nodo» è il comando `next_node` con `expectedActivationVersion` (SDK `nextNode`), registrato una volta come `next_node_requested` e distinto dall’azione del Tutor. Se c’è una prova senza risposta, «Non lo so» viene registrato soltanto al cambio effettivo tramite `activate_session`. Il consenso vale solo nel selettore: annullandolo si conserva la bozza. Se la conferma non riceve risposta, la riprova riusa lo stesso comando. L’apertura di un nodo non raccomandato conserva le concessioni con riserva senza attribuire padronanza.

«Metti in pausa» (T19, menu ⋯ dell’intestazione della vista di studio) è il comando `end_session` con `sessionId` ed `expectedActivationVersion` (SDK `endSession`): sospende la sessione attiva senza destinazione, nella stessa transazione e con lo stesso ordine di lock del cambio nodo, e lascia il progetto senza sessione attiva. Con una prova senza risposta risponde 409 `exercise_answer_required`; solo `dontKnowExerciseId` su quella prova registra «Non lo so» (senza difficoltà percepita). Valutazioni avviate e messaggi in coda restano alla sessione; la ripresa è il normale `activate_session` con `sessionId`. Come un `session_switched` che la lascia, `session_ended` conta come sospensione per gli «esiti da vedere»: una valutazione conclusa dopo la chiusura compare sul nodo finché la sessione non riprende. Il fatto `session_ended` porta la scheda di chiusura (target affrontati; «appreso» solo se appreso su un esercizio di questa sessione, e «valutazione in corso» prevale; domande aperte, prossima review), senza punteggi né evidenze; la UI la mostra dal flusso («Sessione su <tema> in pausa»). Chiudere scheda o app non invia nulla.

## I quattro ingressi Roadmap

«Parti da qui» (proposta del pretest), «Studia questo nodo», «Prosegui comunque» (nodo `locked`, `access: 'learner_request'`) e la destinazione scelta dopo «Prossimo nodo» passano tutti da `chooseNode` della dashboard e quindi da un solo `activate_session`: la sessione di studio sospesa del nodo viene ripresa, mai duplicata, e finestra «Non lo so», retry e annunci restano quelli del cambio nodo. Tutti e quattro aprono la vista di studio quando il focus confermato (snapshot o `session_switched`) raggiunge la versione attesa su quel nodo, non alla risposta HTTP; l'esito del cambio resta leggibile nella vista di studio. «Torna all’esercizio» o un rifiuto definitivo del comando (stale, conflitto, altro 4xx) cancellano la richiesta di aprire lo studio; un esito sconosciuto (rete, 5xx) la conserva per il retry con la stessa identità. La vista di studio mostra «Nodo attivo» dallo snapshot.

Una sessione sospesa espone `outcomesToSee`: le somministrazioni la cui prova è registrata dopo la sospensione. Il nodo mostra «● N esiti da vedere» (mappe, lista dei nodi, dettaglio, nome accessibile), senza annunci; alla ripresa il campo sparisce e l’esito resta `arrivedWhileAway`.

## Presentazioni ed esiti degli artefatti

`list_artifacts` offre al Tutor gli artefatti riutilizzabili del nodo nel progetto corrente. Un'azione `artifact` può presentare la coppia `artifactId`/`version` senza nuovo lavoro di generazione. Il server la ricontrolla al commit del turno e collega la voce all'artefatto originale; la versione del contenuto (`artifactVersion` nella vista) è distinta dal cursore delle interazioni.

`record_artifact_interaction` registra la visualizzazione confermata, l'impossibilità di disegnare e la segnalazione. Un artefatto `broken` o `reported` non viene più offerto; il Tutor riceve gli esiti della sessione, mai come evidenza: segnalazioni e mancate visualizzazioni sempre, le altre interazioni (passi, controlli, scelte) solo le ultime 30. La nota della segnalazione è dato pedagogico; il contratto Qualità contiene soltanto conteggi. L'eliminazione mirata toglie anche le copie dell'artefatto nel log di un'altra sessione.

Lo stato di un blocco (passo raggiunto, previsione scelta) appartiene alla sessione in cui è mostrato (`presentation_session_id`, obbligatorio; la migrazione `0045` assegna agli eventi precedenti a T20 la sessione del loro blocco o artefatto, e l'unicità della scelta vale per blocco e sessione): un blocco riusato in un'altra sessione riparte senza scelta e senza passi, la sua previsione si può fare di nuovo, e la scelta fatta altrove non compare né nella vista né nei riepiloghi della sessione originale.

Segnalazioni e guasti seguono la sessione di presentazione: eliminare quella sessione elimina anche la segnalazione e il suo testo, e l'artefatto sorgente torna riutilizzabile. È voluto: dopo l'eliminazione mirata nessun fatto derivato da quella sessione resta, nemmeno come esclusione anonima.
