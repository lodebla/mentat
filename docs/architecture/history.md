---
title: Storico ricercabile e domande aperte (T17)
lastUpdated: 2027-01-01
knowledge:
  - observed
---

# Storico ricercabile e domande aperte

## Strumenti interni del Tutor

`list_sessions`, `search_history`, `read_history` e `read_pretest` (`HISTORY_TUTOR_TOOLS`, `packages/llm/src/tutor-tools.ts`) sono strumenti interni di sola lettura: li riceve soltanto il Tutor (`apps/web/src/lib/tutor-conversation.ts`), mai un generatore, e ognuno conta nel tetto di letture del turno (5; 15 con repository) come `read_node`.
La logica è in `packages/db/src/history-tools.ts`.
Il system prompt dice al Tutor di usarli anche di sua iniziativa: per le domande del pretest, per le sessioni degli altri nodi e quando l'argomento è simile a qualcosa già affrontato.

- `scope`: `project` (predefinito), `all` o l'ID di un progetto.
  Raggiunge soltanto progetti dello stesso account; il progetto corrente sempre, gli altri solo se non archiviati e non esclusi con «Escludi dalla ricerca dagli altri progetti» (R06), anche per ID.
  Una sessione o un progetto non raggiungibili rispondono con lo stesso errore di quelli inesistenti.
- `search_history`: ricerca testuale Postgres (`to_tsvector('italian', text)`, indice GIN parziale), per rilevanza e poi recenza; filtri `from`/`to` (giorni ISO in UTC, `to` include l'intero giorno); estratto di circa 300 caratteri attorno al primo termine trovato.
  Predefinito 10 risultati.
- `read_history`: ultime 20 voci della sessione, oppure quelle prima (`before`) o dopo (`after`) il `seq` di una voce; la risposta dà `earlier`/`later` per proseguire.
  Il cursore di una voce trovata da `search_history` è il suo `seq`.
- `list_sessions`: sessioni recenti (la più recente per prima) con progetto, nodo, inizio e fine, numero di messaggi e riassunto di continuità (senza le righe degli allegati citati).
- `read_pretest`: le domande già valutate del pretest del progetto corrente, dalla prima: item (con la soluzione, come in `read_node`), risposta, esito, criteri e dettaglio del revisore, target e nodo.
  Il pretest non ha sessione e copre più nodi, quindi non compare in `read_history`; le domande aperte o in valutazione restano fuori.
  Le fonti archiviate restano segnaposto.
- Limiti (`history.*` in `config/limits.json`): predefiniti e massimi per ogni chiamata, caratteri dell'estratto.

Visibilità: soltanto voci consegnate e non interrotte (quelle che il Tutor vede nel contesto); esiti mostrati come etichetta, target e livello, mai soluzione, criteri o risposta di riferimento; nessuna voce solo-interfaccia o statistica.
Fa eccezione `read_pretest`, che resta nel progetto corrente e dà quello che `read_node` dà già per le evidenze di un nodo.
Gli allegati compaiono per nome (o segnaposto «archiviato/cancellato») nel progetto corrente e come `[fonte del progetto «X» (nodo N): allegato|repository]` negli altri, così come le letture di fonti dei turni.

Le letture non toccano evidenze, progresso, padronanza, memoria o disponibilità.
Registrano solo `tutor_turns.read_sources` (etichetta `storico:…`, mostrata come «Sto leggendo…»).
Il risultato non viene conservato in `confirmed_reads` né altrove: vive solo nel ciclo dell'agente che l'ha chiesto, così una riprova o un nuovo tentativo del turno rifà la chiamata con le regole di allora (esclusione, archiviazione, cancellazione).
L'etichetta di una sessione non raggiungibile è generica.
La cancellazione mirata (sessione o progetto) toglie le etichette `storico:` dai turni e dagli eventi di tutti i progetti dell'account (`eraseHistoryCopies`).
`read_history` impagina un unico flusso ordinato di messaggi ed esiti: limite e cursori valgono per entrambi.

## Notebook personale e chat

Ogni progetto ha un Notebook distinto dagli allegati della chat.
Nella mappa per fonte o per conversazione, **Leggi il brano** apre il testo. **Apri il messaggio** affianca il messaggio al brano, anche se la stessa frase compare più volte.
Nel testo, il segno della chat mostra i messaggi collegati con il loro numero. Nella chat, il rimando sottolineato indica il passaggio selezionato. Se il messaggio contiene più ritagli, puoi passare dall’uno all’altro.
**Scambia** inverte le viste. Il separatore si sposta con il puntatore o con le frecce. Su telefono le viste stanno una sopra l’altra. Dopo una ricarica ritrovi il riferimento scelto.

**Solo lettura** nasconde la conversazione. **Tutor** la riapre senza passare a una sessione diversa. Se la lettura dello storico si interrompe, **Riprova** cerca lo stesso messaggio. **Torna alla chat attiva** lascia aperto il brano.

Una selezione apre **Evidenzia**, **Sottolinea**, **Annota**, **Chiedi al Tutor**, **Salva in Appunti** e **A parole tue**.
Alt+↓ e Alt+↑ selezionano una frase, Maiusc estende la selezione, Invio porta alle azioni ed Esc le chiude.
**A parole tue** nasconde la fonte finché non scegli di confrontare la tua spiegazione o di rileggere il brano.
Il confronto mostra il passo selezionato. Se correggi il testo puoi riaprire **Primo tentativo**. Il primo tentativo resta nella finestra, non viene salvato a parte.
Puoi chiudere senza salvare, conservare la revisione come nota oppure scegliere **Il brano non basta** e annotare soltanto la domanda rimasta aperta.
Dopo **Rileggi il brano** puoi prendere una nota. Per provare a ricordare, chiudi e seleziona di nuovo il testo.

Se hai scritto prima di riaprire il brano, in una chat di studio disponibile puoi scegliere **Apri Teach Back**. Controlla la spiegazione, il concetto e il ruolo prima di inviare.
Il Tutor commenta quello che invii. Non riceve il brano come allegato e non certifica che la spiegazione sia fedele alla fonte.
Il collegamento si apre dal messaggio o dalla Mappa, che distingue le spiegazioni dalle domande. Il Critico parte da una scelta separata, non dal brano.
Non ricevi un voto. Una domanda in sospeso resta aperta. Se la fonte cambia prima dell’invio, copia il testo e riapri la fonte.
**A parole tue** nasconde la fonte e la chat mentre provi a spiegare il testo selezionato. Se non ti viene in mente nulla, scegli **Rileggi il brano** senza scrivere. Nel confronto puoi correggere la spiegazione e riaprire **Primo tentativo**, oppure scegliere **Il brano non basta** e scrivere un dubbio.
La prova è facoltativa. Anche se ripeti il brano, non ricevi voti e non cambiano i ripassi. Solo se salvi, il Tutor può cercare la nota con il testo scelto: la spiegazione attuale o il dubbio, non entrambi. Se la fonte cambia nel frattempo, copia il testo prima di chiudere. Se manca la conferma, **Riprova** ripete lo stesso salvataggio senza duplicare la nota.

Il Notebook conserva il testo estratto e le immagini incorporate, non il file originale.
I link HTTPS pubblici passano per il controllo di uscita anche dopo un reindirizzamento; le immagini remote non si caricano nel lettore.
Il limite è di 20 MiB per documento, due milioni di caratteri di testo e 20 MiB di indirizzi immagine incorporati; il lettore segnala quando l’importazione si ferma prima della fine.
I PDF conservano il testo selezionabile e una copia visiva delle pagine con immagini o senza testo, fino a 2.000 pagine. Il lettore distingue il testo riconosciuto automaticamente dalla figura, così lo studente può confrontarli prima di scegliere che cosa annotare.
**Appunti.md** nasce solo con **Crea Appunti** o con il primo ritaglio da una fonte o dal Tutor.
I ritagli dal Tutor collegano il punto in Appunti al messaggio originale, anche per formule e grafici; la mappa li distingue dalle ricerche del Tutor.
Lo studente ordina il Markdown a mano; i riferimenti brevi alle immagini nell’editor diventano immagini incorporate nel file scaricato.
Gli Appunti possono contenere fino a otto milioni di caratteri di testo e 20 MiB di indirizzi immagine incorporati, con un limite di 32 MiB per richiesta.
Una modifica manuale richiede la versione aperta, mentre un ritaglio si aggiunge alla versione corrente.
Se la versione cambia, l’editor conserva la bozza da scaricare invece di sovrascrivere il file.

Un riferimento contiene l’identità della fonte, la versione e le due posizioni nel testo, in unità UTF-16, con fine esclusa.
Un’immagine vale una posizione.
Il server verifica la citazione nella copia del progetto prima di registrare il messaggio.
Il testo citato non vale come risposta a una domanda, richiesta di cambio nodo o dichiarazione di padronanza.
Quando lo studente modifica **Appunti.md**, il segno o il collegamento segue il passaggio se è identico e compare una sola volta sia prima sia dopo. Contano anche le immagini, non soltanto le didascalie. Salvare senza modifiche o aggiungere un ritaglio in fondo conserva i riferimenti attuali, anche se il testo si ripete.
Se il passaggio è scomparso o ambiguo, la citazione rimane nella **Versione precedente**. La nota resta leggibile ma non compare tra i risultati delle nuove ricerche del Tutor. In **Note** o **Evidenziazioni**, **Ricollega** apre gli Appunti: seleziona il nuovo testo o la figura e scegli **Collega qui**. **Annulla** lascia il segno dov’era. Se nel frattempo il file è cambiato, seleziona di nuovo il passaggio.
Aprendo gli Appunti, il conteggio sotto il titolo porta alle note e ai segni delle versioni precedenti.
L’indirizzo di una nota o di un segno porta al passaggio attuale anche dopo un ritaglio. Un messaggio conserva invece la propria citazione: ricollegare una nota non sposta le citazioni delle conversazioni precedenti e non vale come ripasso.
Una bozza resta scaricabile anche se nel frattempo il documento viene eliminato da un’altra scheda o non si può ricaricare.
L’evento `notebook_changed` contiene solo l’identificativo della fonte.

In studio e in ripasso il Tutor può usare `search_notebook` nel solo progetto corrente.
La ricerca locale restituisce al provider configurato fino a sei risultati per richiesta. Un titolo da solo non seleziona un testo. Se due paragrafi corrispondono, il paragrafo intermedio senza corrispondenze non viene incluso.
La chat distingue il brano inviato dallo studente, l’immagine indicata, i risultati della ricerca e i ritagli salvati dopo la risposta. Nella mappa il conteggio per chat li separa.
La nota personale compare accanto al brano a cui si riferisce. Due note sullo stesso brano restano distinte. Entrambi gli estratti mostrano solo il testo inviato al provider.
Il rinvio permette di controllare l’origine. Non certifica la correttezza della risposta né prova che il Tutor abbia usato quel brano per una particolare affermazione.
Il rinvio è visibile col messaggio consegnato, se al momento di registrarlo il passaggio è ancora verificabile nel progetto. Una ricerca scartata non passa al tentativo successivo.
Se una nota viene modificata o eliminata in seguito, il rinvio mantiene il brano e segnala che l’estratto della nota non è più disponibile. Non mostra la nuova nota come se fosse quella consultata. I collegamenti precedenti privi di questa informazione non ricostruiscono l’estratto.
La rimozione di una fonte elimina indice, segni, note e collegamenti, non i messaggi o i ritagli già salvati altrove.
La rimozione di una fonte, di un segno o di una nota fa scadere la precedente esportazione dell’account che potrebbe ancora contenerli.
La cancellazione di una sessione toglie i suoi collegamenti ma non i documenti del progetto.
L’esportazione dell’account include `notebook/<projectId>/` con le copie Markdown e la categoria `notebook` con i riferimenti.

## Log paginato e domande aperte

Nella chat di studio, `InlineMarkdown` mostra la formattazione delle opzioni sia nei pulsanti sia nella risposta collegata quando il testo coincide con una delle opzioni della domanda caricata.
Il testo salvato rimane invariato e i messaggi liberi restano testo semplice.
In preparazione e nello studio il campo cresce da una a otto righe, poi scorre.
Il testo da inviare rimane nella scheda anche dopo una ricarica, se il browser consente il salvataggio.
Nello studio la bozza appartiene alla chat e al nodo. Se scegli «Rispondi», con il testo si salva solo l’identificativo della domanda, non una copia dello storico. «Annulla» toglie la citazione e lascia il testo. Se la domanda non è più aperta, l’invio si ferma finché scegli un’altra domanda o «Scrivi senza citazione». In preparazione la bozza è del progetto: all’approvazione della roadmap viene eliminata, non entra nella prima chat di studio.
Se un invio fallisce mentre scrivi altro, trovi il messaggio precedente sotto il campo e puoi scegliere «Reinvia» senza perdere quello nuovo. Se nel frattempo la domanda si è chiusa, il reinvio non è possibile. Libera il campo e usa «Recupera testo», poi scegli come proseguire. Ricontrolla i file prima di inviare. I messaggi in quell’elenco e i file restano solo in memoria, non sopravvivono a una ricarica.
Quando lo spazio è ridotto, i comandi passano sotto il campo.

`readConversation` restituisce le ultime 50 voci (`CONVERSATION_PAGE_ENTRIES`) con `olderCursor` (il `seq` della più vecchia) quando ce ne sono di precedenti; lo stesso vale per gli eventi `conversation_updated`.
`GET /api/projects/:id/conversation?sessionId&before[&limit]` (SDK `getConversationPage`) legge la pagina precedente.
Il contesto del Tutor legge sempre tutto il log (`'all'`).

Se in un’altra scheda cambi passo o confermi una previsione, anche i messaggi precedenti già aperti si aggiornano, inclusi quelli ancora in caricamento.
La scelta mostrata con il risultato è quella registrata nella chat, non una selezione provvisoria di questa scheda.
Se la lettura fallisce, «Rileggi il risultato» non invia una nuova scelta.
In una chat rimasta aperta in sola lettura puoi sfogliare i passi senza modificare quello salvato. Nei confronti il criterio di ogni riga resta visibile quando scorri verso le ultime alternative.

Con TAUGHT il contesto del Tutor porta anche `exercises`: per ogni target del nodo se è coperto, il livello successivo, se c'è un item pronto, il livello più alto superato, l'ultimo esito e la sua origine (`targetExerciseStates`, `packages/engine/src/coverage.ts`).
La conversazione porta `commentingExercise: true` mentre il turno di ritorno dopo l'esito di un esercizio è in corso.
Le voci consegnate e non interrotte di `explain`, `ask` e `artifact` coprono i target dichiarati con `targetIds`; per `ask` serve la risposta confermata dello studente collegata a quella domanda nella stessa sezione della chat, in coda o consegnata (D27, `reply_to_entry_id` con `reply_confirmed`): confermata all’invio per un’opzione valida, dal verdetto del Tutor (`question_outcome`) per il testo libero, anche citato.

Una domanda del Tutor è aperta (`open: true` sulla voce) se non ha ricevuto una risposta confermata e la conversazione è andata oltre: una voce successiva del Tutor la supera, il learner ha scelto «Prossimo nodo», il Tutor ha concluso l’attività, oppure la sessione è stata ripresa dopo di lei o non è più attiva.
Vale per `ask` e per una domanda lasciata in una spiegazione o in un blocco.
Un messaggio ordinario può collegarsi all’ultima domanda della sezione. Il collegamento non equivale alla conferma.
«Rispondi» e i pulsanti delle opzioni inviano `replyToEntryId`. Una scelta invia anche `selectedOption: true` e nessun allegato. Il server verifica che il testo sia una delle opzioni della domanda corrente o di una domanda ancora aperta nella sessione attiva.
Per le domande aperte anteriori alla pagina corrente, `earlierOpenQuestions` riporta il riferimento e la domanda. Una richiesta di aiuto non fa sparire «Rispondi» dalla pagina precedente.
Una scelta non è un comando di cambio nodo, anche se il testo coincide.
Nessun promemoria né contatore.

## Contesto del Tutor (TUTORCTX)

Il Tutor distingue la cronologia da ciò che conviene ricontrollare adesso. Legge al massimo le ultime dieci prove del nodo, in ordine di risposta, sulle revisioni attive. Una contestazione nasconde la prova senza riportare in primo piano la precedente. Per ciascun obiettivo conta solo l’ultima risposta. Una prova chiusa, un pretest, «Non lo so», una risposta dopo un chiarimento o una valutazione con riserve non attestano un errore specifico.

Dopo una risposta aperta il Tutor può invitarti a confrontare un solo passaggio con un tentativo precedente, anche di un’altra chat dello stesso progetto. Il primo criterio mancato deve essere riconoscibile senza ambiguità. Occorrono lo stesso obiettivo, revisione e livello, lo stesso testo del criterio e la stessa osservazione del revisore legata a una citazione in ciascuna risposta. Formulazioni diverse possono sfuggire al confronto. Se nel frattempo quel punto era riuscito, anche in una risposta «In parte», il confronto richiama la riuscita. Se il revisore cita un risultato che compare in due operazioni diverse, il risultato da solo non basta per collegarle. Trovi il criterio e, quando lo si può citare senza spezzare il codice, l’inizio della domanda di allora. Se cambia la revisione dell’obiettivo o il precedente pertinente, Mentat ritira il confronto e la spiegazione che poteva dipenderne. Se avevi scritto una domanda nel frattempo, il Tutor la riprende nel turno successivo. Non cambia il voto, non stima la sicurezza e non richiede una nuova risposta.

Il contesto di un turno di studio o di review porta `mappa` (`tutorMap`, `apps/web/src/lib/tutor-context.ts`): ogni nodo della roadmap, nell'ordine della roadmap, con `id`, `titolo`, `stato` («da iniziare», «in corso», «appreso»), `accesso` («disponibile», «con riserva», «bloccato dai prerequisiti», dalle proiezioni di `calculateProjectLearning`) e `prerequisiti`.
Il nodo attivo e i suoi vicini diretti (prerequisiti e nodi che lo richiedono) portano anche `obiettivi`: per target `id`, `enunciato`, `livelloRichiesto`, `pretest` («verificato», «da verificare», «presunto», «non valutato», dall'orientamento corrente del nodo), `coperto`, `livelloSuperato`, `ultimoEsito` (da `readTargetExerciseStates`, ora su tutti i target approvati).
Ogni altro nodo porta `obiettivi` con solo `id` ed `enunciato` (TUTOR12): il Tutor trova nella mappa il nodo in cui si tratta un argomento, e una domanda o un rinvio a un altro nodo lo nomina dalla mappa, mai da un nome detto prima nella conversazione.
Solo i target del nodo attivo portano:

- `partenza`, decisa dal codice: `problema` se il pretest ha verificato il target (`probeVerifiedTargetIds`: tutti i target di un nodo con la prima domanda superata, oppure il solo target di una domanda sulle basi superata; la stessa qualifica della copertura e della scala dei livelli) o il target ha un superamento valido (`livelloSuperato`), altrimenti `spiegazione`.
  Un nodo solo presunto dal pretest parte dalla spiegazione.
- `domandeDiFila`: le azioni `ask` consecutive del Tutor della sessione, dalla più recente, che hanno dichiarato il target in `targetIds` (`tutor_entries.covered_target_ids`, voci non interrotte); ogni altra azione interrompe la serie, anche un `next`, che non scrive voci (l'evento `next_step_proposed` della sessione), un esercizio somministrato nella sessione e un cambio di nodo.
  Nessuna regola del codice agisce su questo numero: è un'informazione per il Tutor.
- `messaggiSenzaProva` (LEARNQA), a livello del contesto e non di un target: le azioni consecutive del Tutor della sessione, dalla più recente, venute dopo l'ultimo esercizio valutato o dopo l'ultimo cambio di nodo (`messagesWithoutExercise`: contano `ask`, `explain`, `artifact` e le proposte `next`, dalla stessa lista di `domandeDiFila`).
  Azzerano la serie tre fatti: un `exercise` del Tutor, un esercizio valutato somministrato nella sessione anche quando lo ha iniziato il learner (evento `exercise_administered`), un cambio di nodo (`tutor_node_changes`).
  Il ripasso non lo riceve.
  Nessuna regola del codice agisce su questo numero: il prompt chiede al Tutor, da 3 in su e con un obiettivo coperto sotto il livello richiesto, di chiudere il turno con `exercise` e di rispondere prima al learner in due frasi al massimo. Due eccezioni: chi ha sbagliato riceve prima un'altra spiegazione; chi dice di non aver capito o chiede un altro esempio lo riceve una volta sola, quando il numero è 3, e da 4 in su il turno si chiude con `exercise`.

Il blocco `connected` (i nodi collegati) non c'è più.
Il codice non limita più le spiegazioni di fila (`tutor-rules-v3`).

**Domande del Tutor (TUTOR12).**
`ask`, `explain`, `artifact` ed `exercise` hanno `previousAnswer` («correct» o «incorrect»), il giudizio del Tutor sulla risposta che il learner ha appena dato in chat alla domanda aperta; `ask`, `explain` e `artifact` hanno anche `question`, la domanda o il problema che il messaggio lascia al learner.
Per una `ask` senza `question`, il Tutor ritrova il testo del messaggio e il nodo della voce.
Il codice salva la domanda sulla voce (`tutor_entries.question`) con il nodo dell'azione (`tutor_entries.question_node_id`, che per una domanda di richiamo fatta nella chat di un altro nodo è il nodo richiamato) e il giudizio sulla domanda a cui si riferisce (`tutor_entries.question_outcome`, migrazione `0137_TUTOR12`).
I messaggi del learner presi da un turno sono quelli consegnati a quel turno (`tutor_entries.turn_id`, anche se messi in coda mentre il turno precedente era in corso) e quelli di un turno fallito che nessun turno completato e nessun cambio di nodo hanno seguito, perché il turno successivo li riprende.
I turni si confrontano nell'ordine in cui hanno preso i loro messaggi (`tutor_turns.ordinal`), non con il `seq` del messaggio, che un messaggio in coda conserva da quando è stato scritto; un cambio di nodo segue il turno fallito quando viene dopo il suo ultimo evento, il guasto.
La domanda a cui risponde l'ultimo di questi messaggi è quella collegata con `reply_to_entry_id` («Rispondi», anche su una domanda più vecchia), altrimenti l'ultima domanda della chat prima del messaggio nella stessa sezione.
Un messaggio senza «Rispondi» viene collegato all'ultima domanda posta nella chat, un'`ask` o un messaggio che ne ha lasciata una in `question`, se nessuna risposta confermata, cambio di nodo o fine dell'attività l'ha seguita.
«Riformula», «Spiegami di nuovo questo», «Chiedi un esercizio» e le richieste di cambiare sessione non rispondono a una domanda e lasciano libero il collegamento per la risposta successiva.
Per rispondere a una domanda di un’altra sezione serve «Rispondi».
Il giudizio è accettato solo se il turno prende un messaggio che risponde a una domanda non risolta, altrimenti l'azione torna al Tutor; una risposta giudicata in un turno precedente non autorizza un giudizio nei turni dopo.
Il contesto porta `domandeRisolte` (`{ seq, domanda }`: le domande del nodo attivo, per `question_node_id`, giudicate «correct», in tutte le chat del progetto) e `domandaAperta` (`{ seq, domanda, nodeId?, ultimaRisposta?, rispostaOra? }`: la domanda non risolta a cui risponde un messaggio preso dal turno, con `rispostaOra`: un fatto, perché è il Tutor a decidere se il messaggio risponde davvero e, se non risponde, non dà giudizio; altrimenti l'ultima domanda non risolta della chat; con il suo nodo se è un altro e «sbagliata» dopo una risposta giudicata «incorrect»); le due chiavi mancano quando sono vuote.
Le domande restano nel contesto anche dopo la compattazione della conversazione e dopo un cambio di nodo: il Tutor non ripropone una domanda risolta e non risolve da sé una domanda aperta.
Il giudizio è del Tutor, non del codice: una risposta in chat non è una prova valutata e non diventa evidenza.

**Messaggio dopo una valutazione non riuscita (TUTOR12).**
Il messaggio che risponde a una valutazione non riuscita (`evento.tipo` «valutazione_non_riuscita») dice solo che il learner può riprovare: se dichiara `targetIds` il codice lo rifiuta, perché non copre nulla.

**Richiamo alla ripresa (D14).**
Quando una chat di studio riprende (c'è una `tutor_resumptions` dopo l'ultima voce del Tutor), il primo turno della ripresa (nessun turno della sessione completato dopo la sua ultima ripresa, qualunque sia stata la sua azione, anche un `next` che non scrive voci: lo dice l'evento `conversation_updated` che chiude il turno, non la versione di attivazione del progetto, che una cancellazione di un'altra sessione sposta) riceve in `ripresa` anche `daRipassare`: i target di questo progetto che il piano dei ripassi dà da ripassare adesso, raggruppati per nodo nell'ordine della coda (`readProjectReviewNeed`, `packages/db/src/review-plan.ts`: la composizione del piano, `composeReviewPlan(...).need`, senza tetto di tempo e senza i target già tenuti da una review del giorno), ciascuno con `motivo` «da ripassare» o «da riconfermare».
Solo in quel turno i nodi di quei target sono nel perimetro del Tutor, per una sola domanda breve di richiamo, e su quei nodi può dichiarare in `targetIds` soltanto i target da ripassare: un altro target del nodo è rifiutato, quindi il richiamo non dà copertura ad altro.
Il turno successivo torna al solo nodo attivo.
Nessun secondo scheduler: la ripresa legge la stessa coda della review.

## Fine attività e scelta del nodo

Il Tutor invia `next` solo con `reason` (`objective_met`, `stuck`, `learner_request`).
Il commit del turno pubblica `next_step_proposed`: la proposta resta nello snapshot e nello stream mentre un turno in coda prepara la risposta, finché non la sostituisce una nuova azione confermata o si riprende la sessione.
Il codice offre la scelta del nodo se il learner la chiede direttamente; altrimenti aggiorna il piano Review globale prima di prendere il lock del progetto, poi offre review, nodi raccomandati o un breve ripasso facoltativo.
Nessuna proposta cambia l’attivazione, le evidenze o le scadenze FSRS.

«Prossimo nodo» è il comando `next_node` con `expectedActivationVersion` (SDK `nextNode`), registrato una volta come `next_node_requested` e distinto dall’azione del Tutor.
Se c’è una prova senza risposta, «Non lo so» viene registrato soltanto al cambio effettivo tramite `activate_session`.
Il consenso vale solo nel selettore: annullandolo si conserva la bozza.
Se la conferma non riceve risposta, la riprova riusa lo stesso comando.
L’apertura di un nodo non raccomandato conserva le concessioni con riserva senza attribuire padronanza.

«Consigliato» è una sola decisione dell’engine, `isRecommendedNode`: il nodo ha una raccomandazione (standard o con riserva) e non è appreso.
La usano il badge della mappa e dell’elenco dei nodi, il selettore di «Prossimo nodo» e la sezione «Passo richiesto» della review (gli stessi nodi senza quello attivo, `recommendedNextNodes`, sullo stato corrente) e la proposta `next` del Tutor: un nodo che la mappa mostra «Consigliato» e che non è quello attivo è sempre nel selettore.
La raccomandazione segue le evidenze: un controllo L2 superato dopo il pretest può rendere utilizzabile l’orientamento del prerequisito e far consigliare con riserva il nodo successivo, che prima non lo era.

«Metti in pausa» (T19, menu ⋯ dell’intestazione della vista di studio) è il comando `end_session` con `sessionId` ed `expectedActivationVersion` (SDK `endSession`): sospende la sessione attiva senza destinazione, nella stessa transazione e con lo stesso ordine di lock del cambio nodo, e lascia il progetto senza sessione attiva.
Con una prova senza risposta risponde 409 `exercise_answer_required`; solo `dontKnowExerciseId` su quella prova registra «Non lo so» (senza difficoltà percepita).
Valutazioni avviate e messaggi in coda restano alla sessione; la ripresa è il normale `activate_session` con `sessionId`.
Come un `session_switched` che la lascia, `session_ended` conta come sospensione per gli «esiti da vedere»: una valutazione conclusa dopo la chiusura compare sul nodo finché la sessione non riprende.
Il fatto `session_ended` porta la scheda di chiusura (target affrontati; «appreso» solo se appreso su un esercizio di questa sessione, e «valutazione in corso» prevale; domande aperte, prossima review), senza punteggi né evidenze; la UI la mostra dal flusso («Sessione su <tema> in pausa»).
Se riapri la stessa chat da «Sessioni», anche le schede rimaste sulla chiusura tornano alla conversazione. Aprire un’altra chat dello stesso nodo non basta.
Se una domanda non è nella pagina più recente, usa «Mostra messaggi precedenti» e poi «Rispondi». Alla pausa successiva non la trovi più tra le domande aperte se la risposta è confermata.
Se rimetti in pausa la chat mentre il Tutor sta preparando il riassunto precedente, la nuova richiesta resta in attesa anche se la prima fallisce. Il riassunto successivo riparte dall’ultimo tratto già coperto, senza duplicare le voci, anche se interrompi il Tutor mentre salva il riassunto.
Chiudere scheda o app non invia nulla.

## Navigazione della Roadmap

La scheda Roadmap del progetto mostra il grafo sopra l’elenco degli argomenti.
La selezione apre una sola riga e aggiorna l’indirizzo `#project-<id>:nodo/<id>`.
Se si cambia riga, la nuova selezione sostituisce la precedente nella cronologia.
Il vecchio indirizzo `:mappa` apre la stessa scheda.
Il passaggio del puntatore e il focus sulle righe centrano il nodo senza cambiare selezione o scala.
Il pulsante Mappa e la mini mappa dello studio aprono rispettivamente il nodo in studio e quello indicato.
La scheda resta montata sotto lo studio, così il ritorno può riusare l’elenco e lo zoom.
Se il progetto si apre direttamente su `:studio`, la dashboard attende lo snapshot prima di mostrare la conversazione o, per un progetto ancora da preparare, la preparazione.

## I quattro ingressi Roadmap

«Parti da qui» (proposta del pretest), «Studia questo nodo», «Prosegui comunque» (nodo `locked`, `access: 'learner_request'`) e la destinazione scelta dopo «Prossimo nodo» passano tutti da `chooseNode` della dashboard e quindi da un solo `activate_session`, con la regola della chat descritta sotto (ONECHAT): la chat di studio attiva si sposta sul nodo; senza chat di studio attiva si riprende la chat sospesa del nodo, mai duplicata; finestra «Non lo so», retry e annunci restano quelli del cambio nodo.
Tutti e quattro aprono la vista di studio quando il focus confermato (snapshot o `session_switched`) raggiunge la versione attesa su quel nodo, non alla risposta HTTP; l'esito del cambio resta leggibile nella vista di studio.
«Torna all’esercizio» o un rifiuto definitivo del comando (stale, conflitto, altro 4xx) cancellano la richiesta di aprire lo studio; un esito sconosciuto (rete, 5xx) la conserva per il retry con la stessa identità.
La vista di studio mostra «Nodo attivo» dallo snapshot.

**Una chat attraverso i nodi (ONECHAT, D15–D18).**
Una chat di studio (`learning_sessions` di tipo `study`) non è legata a un nodo: `learning_sessions.node_id` è il nodo su cui si trova adesso.
`activate_session` (`activateLearningSession`, `packages/db/src/learning-sessions.ts`) sceglie così, con le stesse forme di comando e ricevuta:

- chat di studio attiva e nessun `sessionId`: la chat si sposta sul nodo scelto (`moveChatToNode`, `packages/db/src/tutor-conversation.ts`); scegliere il nodo su cui è già risponde 409 `session_already_active`;
- `sessionId`: si riprende quella chat (sospendendo l'attiva);
- `newChat: true` («Nuova chat», dalla mappa e da «Sessioni»): si sospende la chat attiva e se ne apre una nuova sul nodo; con `sessionId` insieme è `invalid_request`;
- nessuna chat di studio attiva (nessuna, o un ripasso) e nessun `sessionId`: se ne crea una sul nodo.
  Il client, scegliendo un nodo senza chat attiva, riprende invece per id la chat sospesa più recente il cui nodo corrente è quello scelto (`suspendedStudySession`, `apps/web/app/session-choice.ts`), così la scelta di un nodo non duplica una chat.

Lo spostamento segue le regole di ogni cambio nodo (accesso, versione di attivazione, prova senza risposta → `exercise_answer_required` e «Non lo so»), sostituisce un turno del Tutor in corso, incrementa la versione di attivazione e pubblica `session_switched` con la stessa sessione attiva («Ora stai studiando «X».») e `refs.nodeChangeId`, l'id del cambio: uno spostamento non è un inizio né una ripresa di sessione, e la misura del ritorno del learner (`readProgressReading`, `packages/db/src/progress-reading.ts`) non lo conta.
Ogni cambio è una riga di `tutor_node_changes` (migrazione `0134_ONECHAT_chat_nodes.sql`: `seq` dell'evento del progetto, nodo, nodo precedente, `changed_by` `learner` o `tutor`, turno); voci e turni portano il nodo su cui sono nati (`tutor_entries.node_id`, `tutor_turns.node_id`, riempiti da trigger; la migrazione li ricava dalla sessione per le sole chat di studio: voci e turni dei ripassi restano senza nodo).
Il cambio non scrive una voce: `readConversation` dà `nodeId` su ogni voce e, solo per una chat che ha cambiato nodo, `sections` (`{ seq, nodeId, by }`, la prima con `seq` 0): ogni tratto di voci di un nodo è una sezione con il titolo del nodo come intestazione.
Il comando «Nodi della chat» della conversazione (accanto alla barra di scorrimento su desktop, da tastiera; sul telefono nell'intestazione della sessione, dove la conversazione lo mette con un portale) porta all'inizio di una sezione caricando le pagine precedenti finché serve, con l'intestazione della sezione visibile sotto l'intestazione fissa della sessione.
Sul telefono «Esc» richiude l’elenco e restituisce il focus a «Nodi».
Il pannello «Esercizi» lascia il posto alla domanda appena arriva la prova e «Esc» riporta a «Sezioni» se lo si chiude senza iniziarla.
Quando la finestra consente di affiancare il pannello alla chat, resta visibile finché lo studente non lo chiude.
Il focus e `list_sessions` danno `nodes`, i nodi toccati in ordine, per una chat che ha cambiato nodo; «Sessioni» li mostra.
L'esportazione dei dati del learner porta `nodeId` sulle voci e `sections` nelle conversazioni strutturate; il Markdown della sessione ha un'intestazione «Nodo» per ogni sezione.
La bozza è della chat e del nodo. Anche le bozze precedenti, salvate come testo semplice per chat o per nodo, si possono riprendere.
Scorrere fino a una sezione precedente non cambia dove scrivi. Al cambio di nodo ritrovi il testo e gli eventuali messaggi non inviati di quel nodo nella stessa chat. Seleziona di nuovo i file da allegare alla bozza.
Un rifiuto tardivo restituisce il messaggio alla chat e al nodo da cui è partito. Una conferma non toglie i file che hai selezionato nel frattempo.

Una sezione nuova parte vuota: il client chiede l'apertura del Tutor (`start_tutor`, una per sezione) e il primo turno riceve nel contesto `cambioNodo` (`{ daNodo, da: 'learner' | 'tutor' }`); le voci di un altro nodo portano `nodeId`, quelle del nodo attivo no.
Una domanda (`ask`) senza risposta fatta prima di un cambio diventa aperta (`open: true`): il learner può ancora rispondere a quella domanda, ma un suo messaggio non vi si aggancia da solo.
La proposta `next` sparisce al cambio.
Un messaggio scritto mentre un turno del Tutor è in corso e messo in coda resta del nodo su cui è stato scritto anche se la chat si sposta prima che sia consegnato: il turno d'apertura della nuova sezione lo prende, con il suo `nodeId`.

Il Tutor apre un nodo con l'azione `open_node` (`{ conceptId, message, learnerRequest? }`, solo nelle chat di studio, mai nel ripasso): il codice rifiuta un nodo sconosciuto, quello corrente o uno bloccato dai prerequisiti (il Tutor lo dice e lascia la scelta al learner, sulla mappa), e rifiuta lo spostamento da una sezione in cui il learner non ha ancora fatto nulla dopo il cambio (nessun suo messaggio, nessun esito di esercizio: `chatSectionIdle`), dicendo al Tutor di lavorare su quel nodo; così il Tutor non rimbalza la chat da un nodo all'altro.
Finché il nodo attivo non è appreso, per spostare la chat serve una richiesta diretta nell’ultimo messaggio del learner che il turno prende in carico, anche dalla coda o dopo un guasto. Il Tutor la riporta in `learnerRequest.quote`. Una parte delle parole, una richiesta fra virgolette o un turno già concluso non bastano. Se la richiesta non viene riconosciuta, puoi sempre scegliere il nodo dalla mappa. Per un ingresso volontario con riserva, prima del comando trovi i nomi dei prerequisiti. L’ingresso non ne cambia i progressi.
Quando il Tutor risponde a chi studia, `learnerRequest.quote` deve riportare per intero l’ultimo messaggio preso dal turno, anche se il nodo è appreso. Non contano maiuscole, spazi ripetuti e punteggiatura finale della frase. «Passiamo a Query?» indica una destinazione, «Come funziona una query?» no. Anche scegliere «Passiamo a Query?» tra le risposte del Tutor vale come risposta e non come cambio. Una citazione parziale, una richiesta di una sezione precedente o una destinazione dubbia lasciano la chat dov’è. Si può sempre scegliere il nodo dalla mappa. Il Tutor può prendere l’iniziativa solo a nodo appreso, se non sta rispondendo a un messaggio.
Se arriva un altro messaggio mentre il Tutor prepara il cambio, la chat non si sposta e non compare l’annuncio. Il turno successivo riceve il nuovo messaggio sul nodo di partenza.
Al commit `moveChatByTutor` ricontrolla accesso, archiviazione e prova senza risposta, scrive il messaggio di annuncio sul nodo di partenza, porta la versione di attivazione alla nuova e poi sposta la chat, così un ritorno rimandato che lo spostamento avvia porta la versione nuova.
Un nodo archiviato fra la scelta e il commit fa fallire il turno.

Un esercizio resta del nodo su cui è iniziato: la conversazione e il pannello di una chat di studio usano lo stesso insieme di esercizi (`chatExercise`, `apps/web/app/tutor-conversation.tsx`): quelli del nodo corrente e quelli dati dopo l'ultimo cambio; un esercizio lasciato su un altro nodo (anche risposto e senza difficoltà scelta) non blocca la sezione in corso.
Il worker non somministra un item chiesto prima che la chat lasciasse il nodo del suo target (`chatLeftTargetNode`).
L'aiuto dopo errori ripetuti e il riuso degli artefatti del Tutor leggono il nodo della voce (`tutor_entries.node_id`), non quello attuale della chat: una spiegazione avuta su un altro nodo della stessa chat non sblocca il target.
**Esito lasciato indietro (decisione dell'orchestratore, da mostrare all'owner):** l'esito di un esercizio il cui nodo la chat ha lasciato (il primo cambio dopo la sua somministrazione dice quale era: `exerciseLeftBehind`, `packages/db/src/tutor-conversation.ts`) è trattato come quello di una sessione sospesa: «● esito da vedere» su quel nodo (`outcomesToSee` della chat, contato sul nodo del target), nessun turno di ritorno nella sezione in corso, il ritorno resta in `tutor_deferred_returns` e il commento del Tutor apre la sezione quando la chat torna su quel nodo (`moveChatToNode` → `startDeferredExerciseReturn`), anche se a riportarla è il Tutor.
Una chat che ha appena finito un ripasso riceve nel contesto `ripasso` (data e obiettivi con livello ed esito: `readReviewReport`, `packages/db/src/review-sessions.ts`), una volta, se il ripasso ha il fatto `review_completed` dopo l'ultima voce del Tutor (il più recente per sequenza di completamento); gli strumenti di storico raggiungono anche le sessioni di ripasso e i loro esiti (con `list_sessions` e `read_history`: `search_history` cerca nei messaggi), `read_history` dà il nodo di ogni messaggio e `search_history` quello della voce.
«Stessa sessione» per la copertura di un `ask` (COVER2) vuol dire stessa sezione: una risposta dopo un cambio di nodo non copre la domanda fatta prima.

Due scelte accettate dall'orchestratore: un `open_node` del Tutor verso un nodo archiviato fra la scelta e il commit fa fallire il turno; dopo uno spostamento chiesto dal learner il client avvia il turno d'apertura della nuova sezione (`start_tutor`), come fa oggi per una chat nuova.

Una sessione sospesa espone `outcomesToSee`: le somministrazioni la cui prova è registrata dopo la sospensione.
Il nodo mostra «● N esiti da vedere» (mappe, lista dei nodi, dettaglio, nome accessibile), senza annunci; alla ripresa il campo sparisce e l’esito resta `arrivedWhileAway`.

## Presentazioni ed esiti degli artefatti

Nel progetto corrente `list_artifacts` offre gli artefatti riutilizzabili del nodo, compresi quelli che hai autorizzato dalla tua libreria.
Un'azione `artifact` può presentare la coppia `artifactId`/`version` senza nuovo lavoro di generazione.
Il server la ricontrolla al commit del turno e collega la voce all'artefatto originale; la versione del contenuto (`artifactVersion` nella vista) è distinta dal cursore delle interazioni.

`record_artifact_interaction` registra la visualizzazione confermata, l'impossibilità di disegnare e la segnalazione.
Un artefatto `broken` o `reported` non viene più offerto; il Tutor riceve gli esiti della sessione, mai come evidenza: segnalazioni e mancate visualizzazioni sempre, le altre interazioni (passi, controlli, scelte) solo le ultime 30.
La nota della segnalazione è dato pedagogico; il contratto Qualità contiene soltanto conteggi.
L'eliminazione mirata toglie anche i riferimenti allo stesso artefatto nel log di un'altra sessione dello stesso progetto.

Lo stato di un blocco (passo raggiunto, previsione scelta) appartiene alla sessione in cui è mostrato (`presentation_session_id`, obbligatorio; la migrazione `0045` assegna agli eventi precedenti a T20 la sessione del loro blocco o artefatto, e l'unicità della scelta vale per blocco e sessione): un blocco riusato in un'altra sessione riparte senza scelta e senza passi, la sua previsione si può fare di nuovo, e la scelta fatta altrove non compare né nella vista né nei riepiloghi della sessione originale.
Il catalogo e il riuso diretto ammettono i visuali del risultato solo dopo la scelta nella chat di destinazione. Nella stessa chat, per le sole voci richieste con `read_history`, il Tutor riceve anche la domanda, il testo scelto e il risultato delle previsioni confermate e non segnalate. Non deve dedurre la scelta da un riassunto o da un’altra chat.

`previouslyRevealed` indica che il risultato del blocco era già disponibile in un’altra chat prima della scelta corrente. Non comunica né la risposta precedente né la chat. L’ordine è quello delle conferme sul blocco. Il riassunto condiviso `chat` riceve domanda e opzioni, mai la scelta e il risultato estratti dal blocco. La migrazione `0168_D14` invalida i riassunti condivisi che potevano già contenerli, anche per estensione di un riassunto precedente. Un testo libero che cita il risultato resta testo della conversazione.

In `record_artifact_interaction` invia con `step` o `choice` anche il `sessionId` del messaggio che stai guardando. Se ora è attiva un’altra chat, il server rifiuta la nuova interazione, anche se il blocco è stato riusato. Non riutilizzare il comando per la nuova chat.

Quando confermi una previsione fra i messaggi precedenti, Mentat rilegge quella voce se la scelta non è già arrivata in diretta. Confronta la tua scelta con il risultato e cerca il passaggio che la conferma o la smentisce. Non è un voto. Se il salvataggio è confermato ma manca il risultato, **Rileggi il risultato** non ripete la scelta.

Segnalazioni e guasti seguono la sessione di presentazione: eliminare quella sessione elimina anche la segnalazione e il suo testo, e l'artefatto sorgente torna riutilizzabile.
È voluto: dopo l'eliminazione mirata nessun fatto derivato da quella sessione resta, nemmeno come esclusione anonima.

### Libreria privata e riuso tra progetti

Dalla chat usa **Salva in libreria** accanto a una presentazione pronta. Scegli titolo, obiettivo e lingua. Nel titolo puoi indicare il dettaglio che distingue questo caso. Conferma che il materiale è comprensibile da solo e non contiene informazioni private. Controlla anche il testo e il codice dell’esempio: Mentat esclude citazioni, dati scaricati e allegati, ma non può sapere se un nome scritto nel testo è riservato. Puoi salvare grafici e diagrammi, simulazioni e animazioni, confronti, passaggi, esercizi di codice e previsioni dopo la scelta.

Se salvi di nuovo lo stesso materiale per lo stesso obiettivo e la stessa lingua, non crei un doppione. Se cambiano titolo o originale, Mentat ti avvisa e conserva la voce precedente. Dopo un errore, **Ricarica** e controlla di nuovo l’obiettivo prima di confermare.

Apri **Libreria** in un progetto dello stesso account. Combina parole del titolo, del progetto di origine, del riassunto e dell’obiettivo, anche in ordine diverso e senza accenti. Puoi filtrare per tipo, livello, disponibilità e codice di lingua esatto: `it` e `it-CH` sono distinti. **Azzera filtri** torna all’elenco completo. Controlla prima progetto, versione e obiettivo: la disponibilità e il numero di riusi non attestano che sai applicare l’esempio senza aiuto.

In un altro progetto dello stesso account, scegli un obiettivo dello stesso livello e confrontalo con quello di origine. Per esempio, confermare una scrittura **prima** o **dopo** il quorum richiede due regole diverse. Se la regola vale anche qui, premi **Collega**. Non c’è una scelta predefinita, neanche se resta un solo obiettivo.

Prima di creare nuovo materiale, il Tutor può vedere il riassunto e l’obiettivo di destinazione, non il progetto di origine o le interazioni passate. Può riusare l’esempio senza rigenerarlo e indicare come spiegati solo gli obiettivi collegati a quell’esempio. I passaggi ripartono dall’inizio, le previsioni non hanno risposta e gli esercizi di codice non contengono le tue modifiche. Dopo che il Tutor ha mostrato una copia puoi valutarne l’utilità per questo progetto. Se cambi idea, conta solo l’ultimo giudizio.

**Scollega** interrompe il riuso per l’obiettivo indicato; **Rimuovi dalla libreria** lo interrompe ovunque. Cambiare revisione dell'obiettivo, segnalare l'originale o archiviare il progetto di origine impedisce nuovi riusi finché la selezione non è di nuovo valida. Se il Tutor aspetta una risposta, non può annullare un invio già fatto. Non ti mostra però la risposta preparata con un collegamento che hai tolto, neanche se lo hai già ricreato. **Riprova** riparte dalla tua domanda con i collegamenti attuali. Se il provider era occupato, il Tutor può ritentare in automatico con i soli collegamenti rimasti validi.

Una copia già consegnata è una presentazione indipendente del progetto di destinazione. Non viene eliminata quando togli l'originale. Non può essere salvata di nuovo come origine. I giudizi e il numero di riusi sono personali; il salvataggio non pubblica nulla.

Se segnali una copia, o il browser non riesce a mostrarla, il Tutor non ripropone quel materiale nel progetto interessato. Se elimini la sessione che contiene la segnalazione, elimini anche questa esclusione. Una previsione non torna disponibile se non ci sono più scelte registrate. Per riusare codice, simulazioni e animazioni serve il laboratorio attivo. I collegamenti restano salvati anche quando è spento.

## Conversazione in preparazione (TUTORPREP)

Mentre il progetto è in preparazione (pronto, roadmap non ancora approvata) il learner può scrivere al Tutor.
La conversazione è una `learning_sessions` di tipo `preparation`, l'unico tipo senza nodo (migrazione `0091_TUTORPREP_preparation_sessions.sql`: `node_id` nullo se e solo se `kind = 'preparation'`, una sola per progetto, `activation_version` anche 0).
Non entra nel focus (`readProjectSessionFocus` la esclude): lo snapshot la porta a parte in `preparation`, e gli eventi `conversation_updated` della sessione la aggiornano senza ricaricare.

- Comando `send_preparation_message` (`commandId`, `expectedActivationVersion`, `text`; SDK `sendPreparationMessage`): il primo messaggio apre la sessione, i successivi la riusano; dopo l'approvazione risponde 409 `preparation_closed`.
  Niente allegati, «Rispondi», «Riformula» o «Spiegami di nuovo questo»; nessuna attività di studio registrata.
  `retry_tutor` e `stop_turn` valgono anche per questa sessione (`expectedActivationVersion` può essere 0). «Riprova» indica il turno fallito che vedi. Se nel frattempo lo hai già fermato o se è fallita un’altra risposta, un vecchio clic non la riavvia.
- Turno: modo `preparation` di `runTutorAgent`.
  Il contesto è `preparazione` (`preparationContext`, `packages/engine/src/preparation-context.ts`: obiettivo, competenze proposte o confermate, stato della roadmap con i nodi e i prerequisiti, passo da fare) più la conversazione.
  Al modello è offerto solo `explain`, con `conceptId` `preparazione` e senza artefatti; nessuna lettura interna.
  Le regole (`judgeTutorResponse`, motivo `blocked_in_preparation`) rifiutano `ask`, `artifact`, `exercise` e `next`: dal testo non nasce né un esercizio né una valutazione né un comando.
- Revisioni: `tutor-prompt-v3` (la sezione del modo `preparation` aggiunta a `v2`) e `tutor-rules-v2`; hash registrati in `tests/T25-prompt-revision-hashes.test.ts`.
  Con FPRINT il blocco `preparazione` è costruito da `tutorPreparationContext` (`apps/web/src/lib/tutor-context.ts`) con `preparationContext`, entrambi nell'impronta del Tutor: `tutor-prompt-v4`.
- Chiusura: `approve_roadmap` chiude la sessione (`suspended`, mai ripresa) nella stessa transazione e fa fallire un turno ancora in corso; lo stesso fa un'attivazione di nodo prima dell'approvazione.
  I messaggi ancora in coda passano a `delivered` sul turno che li tratteneva, rimasto senza risposta: una sessione di studio li tiene per il turno che la riprende, questa non riprende mai.
  Se si entra da «Oggi» prima dell’approvazione, il collegamento allo studio apre la conversazione appena la roadmap è approvata, anche se la si approva in un’altra scheda. Entrando invece sulla pagina del progetto si usa «Apri conversazione».
  I messaggi restano leggibili: in cima alla prima conversazione di studio (e dove nessun nodo è ancora in studio), chiusi dal separatore «Fine della preparazione · roadmap approvata», nel consumo per sessione e nell'esportazione (`Tipo: preparazione`).
- Strumenti di storico del Tutor (`list_sessions`, `search_history`, `read_history`): la sessione di preparazione compare come le altre, con `kind: 'preparation'` e `nodeId: null`; ogni sessione e risultato riporta il proprio `kind` (`study`, `review`, `preparation`).
  Un segnaposto di un altro progetto nomina «preparazione» al posto del nodo.
