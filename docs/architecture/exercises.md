---
title: Selezione degli esercizi
lastUpdated: 2026-11-20
knowledge:
  - intent
  - observed
---

# Selezione degli esercizi

## Difficoltà produttiva (E03)

`selectProductiveExercise` è una funzione pura con policy `productive-difficulty-v1`. Riceve il pool del target, la cronologia cross-sessione del learner corrente, i messaggi pertinenti, il richiamo e l'istante esplicito; restituisce un candidato con la sua versione e la regola applicata, un blocco motivato o una richiesta di preparazione.

La finestra usa le ultime tre evidenze attive per target, revisione e livello, senza limite temporale, escludendo invalidazioni, contestazioni, prove dopo chiarimento e guasti tecnici. La fascia B deriva dalla versione esatta dell'item dell'ultima evidenza; con nessuna evidenza si parte da intermedia. Solo un `pass` dichiarato `easy` sale di una fascia; gli altri esiti mantengono B. Le richieste `more_challenge`, `consolidate` e `less_load` valgono soltanto se la citazione normalizzata appare in un messaggio del learner successivo all'ultimo esercizio; altrimenti sono ignorate con motivo.

Durante `tutor_study`, due esiti non `pass` consecutivi bloccano un altro esercizio finché non interviene un `explain` o `artifact` sul target dopo l'ultima evidenza, oppure una richiesta verificata. Dopo l'aiuto si riparte in B. Un richiamo scaduto in L2 preferisce item `recall`; se non ce ne sono, seleziona un item ordinario e annota `recall_not_measured`. L1 e L3 restano al livello scelto dal Tutor.

Sono candidati solo gli item con stato `validated` del target, revisione e livello richiesti, diversi dall'ultimo somministrato. Si sceglie il meno recente e poi per ID. Se la fascia richiesta è vuota, si usa la fascia disponibile più vicina (a pari distanza quella inferiore) e si richiede preparazione in background; senza candidati idonei la preparazione è interattiva. Elo è riportato come dato osservativo e non cambia la fascia.

## Associazioni e completamenti (E07)

La somministrazione conserva una sola volta l'ordine rimescolato delle colonne e delle opzioni; gli spazi mantengono invece l'ordine dell'item. Il correttore puro E01 valida gli ID e l'unicità prima del salvataggio della risposta, considera le omissioni come criteri non soddisfatti e non tollera refusi.

Il worker usa la stessa valutazione deterministica E05, senza Reviewer. La vista valutata espone `evidence.detail` insieme a criteri e versioni; risposta originale e item con ordine e soluzione restano nella somministrazione. Il commit esistente salva insieme evidenza, ricostruzione FSRS, progresso, istantanea e fatto. Per `recall`, la funzione Review deriva Good solo da `pass` e Again da `partial`/`fail`, indipendentemente dalla difficoltà dichiarata.

Il pannello confronta risposta e soluzione per ogni elemento, comprese le omissioni. Il contesto Tutor e `read_node` ricevono risposta, item, criteri e dettaglio delle evidenze recenti; il `distractorRationale` resta contesto didattico e non entra nel correttore.
## Scelta multipla a più risposte (E08)

Il formato usa `multiple_choice` con almeno due opzioni corrette e almeno un distrattore. La vista learner conserva solo ID e testo delle opzioni rimescolate, `multiple: true` e la consegna `Seleziona tutte le risposte corrette`; non pubblica il numero atteso né i flag di correttezza prima dell'esito.

Il correttore puro assegna un criterio per opzione corretta e soddisfa `max(0, corrette selezionate − errate selezionate)` criteri, senza eccezioni per la selezione totale. Due corrette e un'errata selezionate tutte danno `partial`, due corrette e due errate danno `fail`. La predizione mantiene `g = 0`. Il percorso atomico E05 conserva criteri, dettaglio delle selezioni errate e versione del correttore; dopo l'esito snapshot e SSE espongono `evidence.detail` e la soluzione completa, mostrata nel browser per ogni opzione.

## Preparazione durevole del pool (E06)

Il dispatcher riconcilia i nodi `available` e `available_relaxed` della roadmap approvata con l’engine. Per target e revisione pianifica una sola dotazione, nell’ordine della roadmap: tre L1, tre L2 e due L3 quando `requiredLevel = 3`. Le chiavi di dotazione sono persistenti; leggere lo snapshot, riconsegnare eventi o riavviare il worker non ripete i lavori.

La coda `exercise.prepare.background` usa i posti ordinari; `exercise.prepare` e le valutazioni sono interattive. `WorkerSlots` conserva il limite globale 4/1 e promuove un lavoro già accettato se serve al learner, senza duplicarlo. La coda di un lavoro si sceglie dentro il claim (`deliveryForClaimedWork`, uguale per dispatcher e web), mai dall’elenco letto prima: una promozione a interattivo committata nel frattempo non può finire nella coda di fondo, dove aspetterebbe dietro al pool mentre i lavori di fondo cedono il posto proprio a lei. Tutte le preparazioni attraversano la pipeline E04, con un solo risolutore e una sola decisione finale.

`administer_exercise` può restituire `accepted` quando manca un item: la richiesta resta associata al lavoro e la somministrazione è confermata solo dopo l’ammissione. `testOut: true` usa il `requiredLevel` della roadmap senza creare o attivare una learning session. Una fascia vuota mantiene il ripiego dichiarato dall’engine e accoda il riempimento per la fascia richiesta; un livello vuoto è interattivo. L’ultimo `hold` o guasto blocca nuovi tentativi automatici: «Prepara un nuovo esercizio» invia soltanto il comando esplicito E04.

Lo snapshot conserva preparazioni e somministrazioni; `exercise_preparation_requested` espone l’accettazione della richiesta, mai un esito. La chat non acquisisce posti worker e resta utilizzabile durante la preparazione. La cancellazione della sessione elimina anche i lavori con una somministrazione differita per quella sessione.
## Reviewer indipendente (E09)

`open_short` copre risposte L2 e scenari L3: esempio, analogia e applicazione sono alternative nella domanda, non tipi o requisiti cumulativi. Alla somministrazione si fissa anche `target_statement`; il Reviewer riceve solo quell'enunciato, domanda e materiali testuali, risposta di riferimento, criteri e risposta originale come stringa JSON delimitata. Non riceve dialogo, difficoltà, storia o feedback del risolutore.

Il worker usa un'unica configurazione fissata al ciclo e `submit_verdict` obbligatorio/strict, senza eseguire strumenti né proseguire una conversazione. Output invalido o guasto consumano al massimo due invocazioni nuove con input identico; gli errori di configurazione sono terminali e non selezionano altri modelli. I retry del provider sono disattivati. Prompt `reviewer-prompt-v2` e modello configurato sono registrati insieme alle versioni dell'engine e della policy.

L'engine valida schema, criteri e tutte le citazioni prima di calcolare l'esito; `detail.criterionVerdicts` conserva anche le citazioni positive. Il commit atomico E05 registra questi dati con misconception e flag. Il replay mantiene i verdetti `empty`/`off_topic`: `fail` didattico, nessun tentativo reale, `not_measured`, nessun rating FSRS ed Elo `skipped` senza riscrivere la previsione originale. `instruction_attempt` da solo non modifica l'esito.

Il pannello mostra esito e risposta originale, senza soluzione o rubrica grezza per le aperte. Il Tutor riceve esercizio, risposta e verdetto immutabile nelle evidenze recenti, da commentare didatticamente senza rivalutarle. La verifica tecnica del ruolo resta separata dall'approvazione semantica con modello reale: i test deterministici non attestano la qualità di quel giudizio.

## Esercizio scelto dal Tutor e ritorno all'esito (T09)

L'azione `exercise` indica soltanto nodo attivo, target e livello 1–3: `validateAction` rifiuta un target estraneo al nodo e prova a secco la vera selezione (`probeExerciseAdministration`, transazione sempre annullata). Testo, criteri, artefatti e risposta di riferimento sono sempre dell'item del pool. `exercise_administrations.tutor_turn_id` lega la prova al turno che l'ha richiesta, anche se la somministra più tardi la preparazione interattiva.

Durante la prova, o mentre una prova del Tutor è in preparazione, nessun turno ordinario parte: i messaggi restano in coda con `deliveryNote` «arriverà dopo l’esercizio». Nella stessa transazione di `commitEvaluation` (esito) o `failEvaluation` (guasto tecnico) si crea un solo turno `accepted` con `trigger_key` unica (`outcome:<exerciseId>`, `failure:<runId>`), che consegna la coda e invia `NOTIFY mentat_tutor_turns`; il web lo esegue e al riavvio recupera i turni `accepted`. Il contesto porta `esito_esercizio` (fatto non modificabile con criteri, citazioni, misconception) o `valutazione_non_riuscita` (nessuna risposta né giudizio). Se la preparazione fallisce o resta in `hold`, il worker rilascia la coda in un turno normale senza inventare verifica né evidenza.
## Esercizi sul codice (G11)

Nei progetti con repository generatore (bozza) e risolutore hanno, nel loro unico tentativo, gli strumenti in sola lettura del Tutor (`list_files`, `read_file`, `search_code`) sulla copia corrente, al massimo 15 letture per ruolo; i risultati tornano nella richiesta successiva come `repositoryReads` (convenzione della roadmap) e restano in `provider_attempts.raw_output.repositoryRead` per la ripresa. La decisione finale non legge. Gli item possono citare righe con `codeRefs`; il codice verifica ogni riferimento (item e `codeRef` delle opzioni, `exerciseCodeRefs`) e fissa `snapshotId` e `codeExcerpts` presi dalla copia, scartando quelli del modello. Riferimenti non trovati, esclusi o senza repository rendono l'item non valido (`invalid_draft`/`invalid_final_item`). «Dove succede?» è una `multiple_choice` con `codeRef` su ogni opzione, corretta dallo scorer chiuso. L'item ammesso è congelato: nuove fonti non lo cambiano.

## Generazione contestuale, privata e autosufficiente (E13)

Bozza e decisione del generatore ricevono dati letti dal codice, mai la trascrizione né strumenti di storico: `seenExercises` (esercizi già visti sul target e sui target dei concetti da cui dipende, anche indirettamente, con prompt, opzioni, esito ed errori: scelte sbagliate, misconception del Reviewer, criteri non soddisfatti, «Non lo so»; `apps/worker/src/generation-context.ts`), `chatSummary` (T12) e `attachmentPassages` (le righe degli allegati attivi che citano le parole del target e del concetto; `createRepositoryReader().pertinentAttachmentRanges`, poi risolte da `resolveReferences`, quindi verificate e con l'identità dell'allegato). Gli stessi allegati restano leggibili con gli strumenti in sola lettura (G14). Il contesto cambia l'ambientazione, non target, revisione e livello (controllo già del codice); gli item già nel pool non vengono mai riscritti da informazioni nuove.

Diagrammi e grafici di un item sono fissi: `artifacts[]` con `type: diagram|chart`, `source`, `semanticSummary`; un `interactive_chart`, o un diagramma senza sorgente o testo, rende l'item non valido. Il worker li controlla e li disegna con il controllo isolato di T06 insieme all'item (bozza e versione finale), scartando qualunque `svg` del modello e conservando il disegno nell'item. Il learner vede disegno e testo, il Reviewer riceve solo testo e sorgente (nessuna nuova generazione, nessun ruolo `artifact_generator`).

`exercise_preparations.provenance` (migrazione `0032`) conserva per ogni item ammesso o valutato: titolare (`ownerAccountId`), `private` e `privateReasons` (`chat_summary`, `attachments`, `private_repository`), esercizi ed evidenze visti, id del riassunto di chat, passaggi offerti e allegati citati (id e intervalli di righe), snapshot del repository. Solo identificativi: mai il testo delle fonti. Il pool è del progetto e dell'account (nessuna lettura tra account, nemmeno per le sostituzioni). La cancellazione mirata di sessione elimina anche gli item il cui `provenance` cita esercizi o evidenze cancellati, il riassunto costruito dalla sessione o gli allegati cancellati, e le somministrazioni di quegli item.

## Ritiro definitivo e sostituzione tracciata (E14)

Il ritiro è un fatto accanto all'item immutabile: `exercise_item_retirements` (migrazione `0033`), una riga per `(project_id, item_id)`, con motivo (`manual`, `revision_changed`; `contested` e `source_archived` sono già ammessi dallo schema per i ticket successivi), nota, revisione nuova e istante. Non esiste un comando che lo annulli. Item, versioni, somministrazioni (che hanno già la propria copia dell'item) ed evidenze non si toccano; l'API pubblica mostra l'effetto sulla preparazione che ha prodotto l'item (`exercisePreparations[].retirement`, con `evidenceIds` delle evidenze che restano attive e contestabili una per una) e l'evento `exercise_item_retired`. `decideAdministration` passa al selettore gli item ritirati con `status: 'retired'`: non sono mai candidati.

Ogni ritiro accoda al massimo **una** preparazione sostitutiva (`requestItemReplacement`): è la preparazione ordinaria con `replaces_item_id`, stessa fascia e stesso livello, revisione corrente del target, priorità `background`; il generatore riceve l'item ritirato, il motivo e la nota come difetto da evitare (`replaces` nel contesto), e il sostituto eredita i motivi di privatezza. Un indice univoco su `(project_id, replaces_item_id)` rende impossibile una seconda sostituzione automatica anche con comandi duplicati o riconsegne. Un hold o un guasto lasciano la preparazione `hold`/`failed` con il motivo in `failure` e nessun tentativo automatico; «Riprova generazione» (`retry_item_replacement`) crea una nuova preparazione con `retry_of_work_id` (una sola per fallimento).

I comandi `retire_exercise_item` (nota obbligatoria, 400 se vuota) e `retry_item_replacement` sono azioni del titolare con vista tester abilitata e accesa (403 altrimenti). Un cambio di revisione passa da `retirementsForRoadmapEffects` (puro, sugli effetti `target_revision_created` di Roadmap) e `retireItemsForRevisionChange`: chi conferma una patch (R10) lo chiama nella stessa transazione, dopo aver aggiornato la roadmap approvata, e consegna alla coda i `workId` restituiti dopo il COMMIT. La superficie tester è `apps/web/app/tester-pool.tsx`.
