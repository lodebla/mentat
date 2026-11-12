---
title: Panoramica dell'architettura
lastUpdated: 2026-11-12
knowledge:
  - intent
  - decision
  - observed
verified_against_commit: e4f88ba
verified_against_commit: ed72fe736fef33f776908bad281779d0c4c64849
sources:
  - "learning-harness-mvp-spec.md | 215ef73151c491ea62ef164552521e9aefff88a2 | lines 311-313, 413-435, 477-506, 511-523"
  - ".scratch/mentat-mvp/specs.md | 49f9f6171ddf0837b4006c800214992edbaecdb7 | lines 34-44"
  - ".scratch/mentat-roadmap/spec.md | 15cbf64bbcbcb83fdc0fd240dd688ee464c597f7 | lines 136-159, 254-268"
  - ".scratch/mentat-roadmap/issues/02-validare-deterministicamente-una-struttura-proposta.md | 4154716328ca10c220bd4b1af4c7e93cb8ac6cff | lines 11-25"
  - ".scratch/mentat-fondamenta/spec.md | 26adaa02513cfe8bd9b0ae1b01c76a16b0d48384 | lines 221-233, 306-318"
  - ".scratch/mentat-fondamenta/issues/07-engine-di-validita-e-riconferma.md | b3251eee0659febb46dd3f49def0cae0c191c33a | lines 11-28"
  - ".scratch/mentat-mvp/issues/16-account-segreti-consensi-cancellazione.md | ea2f722b787b994f7762ba76066a0e546382e66e | lines 119-125"
  - "apps/web/src/lib/config.ts | b3a02765609be9e3c2cd6b1aeb19128701d75982"
  - "apps/web/src/lib/auth.ts | a3cf15a4317d5710a345d5ad496f930e2f9ccdd7"
  - "apps/web/app/api/admin/accounts/route.ts | d81113b64faf362040717738321a1b70342a1131"
  - "apps/web/app/api/projects/[projectId]/route.ts | bb79f0ab4509dcf8c082122b6bf0a33724fd07e1"
  - "apps/web/app/api/projects/[projectId]/events/route.ts | 2de3e97592be7674fdd5ea623f240ee83ae50e56"
  - "tests/accounts.test.ts | 8e8180e438a65187d7ac33daa1a6a612e7028b2e"
  - "packages/engine/src/index.ts | b94ea7a8b138df505c60750c58dd88672bb812d4 | lines 1-166"
  - "packages/engine/src/progress.ts | 12f091b071ba46f1e2fdc23b57dd47b8a6485ec7 | lines 1-875"
  - "packages/engine/src/progress.test.ts | e35c1c1d00455794c30286605c006d88d70e91f9 | lines 1-1020"
  - "packages/engine/src/evidence.ts | 87a02ff64780b8a85fd81678c4953c33e2000a7d | lines 1-102"
  - "packages/engine/src/history.ts | ca056386c4e24422af459ce3ef964254f4d63bb8 | lines 1-349"
  - "packages/engine/src/history.test.ts | f9f1d9e2c56913fa5300acad85439eedcb4f010b | lines 1-433"
  - "packages/engine/src/exercises.ts | c19c4f1cda6995c4f607a874d44dff044a98e904 | lines 1-808"
  - "packages/engine/src/exercises.test.ts | bc71c8992e10c51328625294d3fc3c1c692fab6a | lines 1-640"
  - "packages/engine/src/selection.ts | ae20c3d535348fa7924fa47cf0973dcc54592869 | lines 1-380"
  - "packages/engine/src/selection.test.ts | 755cecd6fbd0fb71a524aa0114bd1c90804ddfd7 | lines 1-464"
  - "packages/engine/src/index.ts | ebab44640870001460fa9f48755067b57e80b48c | lines 1-181"
  - "packages/engine/src/progress.ts | 12f091b071ba46f1e2fdc23b57dd47b8a6485ec7 | lines 1-875"
  - "packages/engine/src/progress.test.ts | aa8df3c2dba5655b837bf200c0b0ed4319382edb | lines 1-1019"
  - "packages/engine/src/elo.ts | 3433cb6c586a18e18b16beacd2ff24c2781665e1 | lines 1-330"
  - "packages/engine/src/elo.test.ts | 0de5f6e2dd64785cb095c5aa29f3a518c1bc9bea | lines 1-503"
  - "packages/engine/src/progress.ts | 12f091b071ba46f1e2fdc23b57dd47b8a6485ec7 | lines 567-586, 624-640, 795-800"
  - "packages/engine/src/progress.test.ts | aa8df3c2dba5655b837bf200c0b0ed4319382edb | lines 487-537"
  - "packages/engine/src/evidence.ts | b2ca1c462c7ba481e56e9304ceeb871024b77add | lines 1-100"
  - "packages/engine/src/history.ts | ca056386c4e24422af459ce3ef964254f4d63bb8 | lines 1-349"
  - "packages/engine/src/history.test.ts | 2fd8734da063952fe2e3ca21208a4a041019b732 | lines 1-432"
  - "packages/engine/src/exercises.ts | 38052f6a058abb0d4463c2d522cd0618c90a0887 | lines 1-800"
  - "packages/engine/src/exercises.test.ts | d1edb47dca974a9c2661e6f676f1b222ef3014a9 | lines 1-635"
  - ".scratch/mentat-fondamenta/issues/09-engine-di-coda-e-budget-in-minuti.md | 134ea91e41182810797ab0e5c3cf310684ec4826 | lines 11-22"
  - "packages/engine/src/budget.ts | bb0257da3e9031998bdf951ec1069f85c553cd73 | lines 47-130"
  - "packages/engine/src/budget.test.ts | ecb985e9ec70d6158af57e924071c97706a189ba | lines 1-139"
  - "packages/engine/src/roadmap.ts | 65e94ff1abf7e240c6b20a557da6f108765ce5d6 | lines 1-200, 264-732, 734-1214"
  - "packages/engine/src/roadmap.test.ts | 74f4c6da9df6478d68f3d5e27e4520e35f739fd0 | lines 66-496"
  - "packages/engine/src/memory.ts | ab054b9af39d8a4a736f4c9bae62999367c3aab1 | lines 1-197"
  - "packages/engine/src/memory.test.ts | 01dd24a205e045f37adcf48c62871ee1ca2f9599 | lines 1-324"
  - "packages/engine/package.json | 42783ad6d21715e9f197d46dfb46d7d602cd710d | lines 1-13"
  - "pnpm-lock.yaml | f3bd5b2cef3110d28f42a41f59c79c55d506bbe0 | lines 1885-1888, 3614-3617"
---

# Panoramica dell'architettura

Stato: F01 implementa monorepo, autenticazione iniziale, comando di creazione progetto, worker pg-boss e harness dei seam descritti qui; F02 aggiunge account self-hosted/managed, verifica email configurabile e isolamento applicativo. F03 implementa le funzioni pure di progresso e disponibilità; F07 aggiunge validità delle evidenze, riconferma e replay deterministico; R02 implementa validazione e calcolo puro degli effetti delle patch Roadmap; E01 implementa validazione degli item, correzione chiusa e verifica/correzione dei verdetti del Reviewer; V01 aggiunge la derivazione pura del richiamo e la ricostruzione FSRS; E03 implementa il selettore puro e versionato della difficoltà produttiva. Pool, somministrazione e le altre funzionalità pedagogiche restano previste. Dettagli di avvio e test in [Sviluppo](../development.md).
Stato: F01 implementa monorepo, autenticazione iniziale, comando di creazione progetto, worker pg-boss e harness dei seam descritti qui; F02 aggiunge account self-hosted/managed, verifica email configurabile e isolamento applicativo. F03 implementa le funzioni pure di progresso e disponibilità; F07 aggiunge validità delle evidenze, riconferma e replay deterministico; F09 aggiunge la selezione deterministica della coda di review entro il budget; R02 implementa validazione e calcolo puro degli effetti delle patch Roadmap; E01 implementa validazione degli item, correzione chiusa e verifica/correzione dei verdetti del Reviewer; E02 implementa calcolo e ricalcolo Elo puri, senza somministrazione o persistenza; V01 aggiunge la derivazione pura del richiamo e la ricostruzione FSRS. Pool, somministrazione e le altre funzionalità pedagogiche restano previste. Dettagli di avvio e test in [Sviluppo](../development.md).

## Principio

L'LLM è il controller di un ambiente di apprendimento persistente, non il prodotto. Le regole pedagogiche (progresso, sblocchi, coda di review, FSRS, Elo) sono funzioni deterministiche dell'engine; il Tutor sceglie una delle cinque azioni (`ask`, `explain`, `artifact`, `exercise`, `next`) e il codice la valida ed esegue.

## Stack deciso

| Parte | Scelta |
| --- | --- |
| Linguaggio | TypeScript ovunque |
| Agent loop e modelli | pi-agent-core, pi-ai |
| Schemi | TypeBox |
| Web e API | Next.js come server Node in container |
| Database, code, job | Postgres con Drizzle; pg-boss |
| Memoria | `ts-fsrs@6.0.0` (FSRS-7), versione esatta; Node ≥24 |
| Padronanza interna | Elo `elo-v1` |
| Test | Vitest per engine e schemi, Playwright per i flussi |

## Struttura prevista

Monorepo: app `web` (interfaccia, API, loop del Tutor) e `worker` (lavori pg-boss, generatori, controlli); pacchetti `engine` (funzioni pure), `llm`, `db`, `contract` (API pubblica), `sdk`. La CLI `mentat` usa l'API pubblica.

## Ordine di costruzione

Una spec per fase di §16.12, ciascuna in `.scratch/<slug>/spec.md` ([catalogo](../../.scratch/mentat-mvp/specs.md)):

1. Fondamenta
2. Roadmap
3. Esercizi
4. Tutor
5. Repository e allegati
6. Review
7. Iterazione continua

Le dipendenze fra spec sono contratti incrementali, non blocchi sequenziali completi: i fatti per le metriche si registrano dal primo giorno.

## Seam di test

Decisione dell'autore: quattro seam soltanto.

1. **Engine:** funzioni pure con il tempo passato come parametro.
2. **API pubblica:** comandi POST con `commandId`, stream SSE per progetto e snapshot GET, con Postgres e worker reali.
3. **Browser:** pochi flussi Playwright su account di prova, con le simulazioni QA.
4. **CLI `mentat`.**

## Coda di review e budget (F09)

`planReviewQueue(candidates, now, budgetSeconds)` è una funzione pura dell’engine: considera scaduti i target con `dueAt <= now` e aggiunge quelli con `needsVerification`, anche senza `dueAt`; esclude target archiviati, con esercizio attivo o in valutazione. Ordina prima le riconferme, poi per ritardo relativo (`max(0, now - dueAt) / (dueAt - lastRecallAt)`), infine per `targetId`. Somma `estimatedDurationSeconds` entro il budget in secondi ricevuto esplicitamente; la preferenza iniziale di Review vale 10 minuti.

Il risultato contiene gli ID selezionati e quelli idonei esclusi dalla capienza; gli esclusi restano pendenti e non ricevono esiti impliciti. Il planner non modifica `dueAt`, ultima risposta o tempo trascorso. Review integra FSRS e persiste il piano versionato con `plannedFor`: spostare la proposta non sposta la scadenza di memoria.

## Implementazione F01

`apps/web` valida il contratto TypeBox e usa `packages/sdk`; la creazione di un progetto è una ricevuta `accepted`, completata dal worker e confermata da SSE/snapshot. `packages/db` contiene schema Drizzle e migrazioni SQL incrementali. `apps/cli` emette il codice monouso iniziale. I test API ed e2e avviano web e worker reali con database temporanei Postgres.

Sostituti ammessi solo ai confini del sistema: provider controllato al confine di pi-ai, orologio iniettato, origini Git/HTTP e DNS locali di test, cattura di email e push. Nessun seam sul worker e nessun test degli interni.

## Implementazione F02

Gli account hanno ruoli amministratore e learner. Il bootstrap self-hosted richiede un codice monouso e si chiude dopo il primo account; l’amministratore gestisce gli account da una vista che espone solo metadati. Le autorizzazioni per proprietario valgono anche per API e SSE; non danno però protezione dai responsabili dell’host o del database, che possono leggere i dati. Email e password sono sempre richieste; nel self-hosted configurato lo username è un alias di login.

SMTP è facoltativo nel self-hosted e obbligatorio in modalità managed. Quando attivo, verifica dell’email e reset password usano link monouso; senza SMTP il login con password funziona e il recupero self-hosted usa la CLI. Variabili e procedure sono descritte in [Sviluppo](../development.md).

## Engine del progresso e dello storico (F03/F07)

`calculateLearningState` riceve separatamente la struttura immutabile della roadmap (`concepts`, prerequisiti, target, revisione e `requiredLevel`), lo stato personale già persistito, nuovi fatti, parametri con versioni esplicite e l'ora. Non legge database, provider o orologio globale; il calcolo di progresso consuma il grafo e non applica patch.

`Evidence` conserva somministrazione, item/versione, target/revisione, snapshot, risposta originale, verdetto, `perceivedDifficulty`, `answeredAt` e versioni applicate. Contestazione e invalidazione sono eventi separati con motivo; `projectEvidenceValidity` ne proietta lo stato senza riscrivere l'evidenza. Il ritiro di un item non ne cambia la validità. Le evidenze `afterClarification` possono registrare un tentativo reale ma non sostengono una nuova milestone `learned`, padronanza, memoria o la finestra del selettore E03.

Le concessioni storiche (`TargetStarted`, `TargetAttempted`, `TargetLearned`, `ConceptLearned`, `AccessGranted`, `RelaxedUnlock`) restano distinte dalle proiezioni correnti. Un supporto perso o una revisione nuova lascia intatta la milestone storica e imposta `needsVerification`; una prova attiva, non assistita, sulla revisione corrente e al livello richiesto la elimina. Un concetto è `consolidated` solo se già appreso e ogni target corrente ha una review differita superata e valida sulla propria revisione.

La disponibilità standard richiede prerequisiti storicamente appresi. La raccomandazione rilassata controlla ogni prerequisito separatamente: orientamento corrente utilizzabile dal pretest, oppure tentativi reali su tutti i target distinti e almeno metà dei target appresi, arrotondata per eccesso. Una richiesta esplicita apre senza soglia e produce un audit per ogni lacuna; l'accesso persistente non diventa una raccomandazione per i successori. Il pretest orienta soltanto e non aggiunge evidenze.

Padronanza ed FSRS restano proiezioni separate. `calculateLearningState` conserva le proiezioni di padronanza e la validità del supporto senza ricalcolare gli intervalli FSRS. E02 aggiunge calcolo Elo e replay cronologico per target, revisione e livello, ma non concede progresso, modifica la memoria FSRS o sceglie la difficoltà produttiva. FSRS mantiene una stima o pianificazione solo quando il supporto dichiarato è presente, attivo, sulla revisione corrente e non successivo a un chiarimento; altrimenti restituisce `unknown`. V01 aggiunge la derivazione pura di `recallOutcome` e rating e la ricostruzione della scheda, separate da progresso e padronanza.

`replayLearningHistory(events, sequence)` ricostruisce i fatti di dominio e i risultati con le regole registrate fino alla sequenza inclusa, deduplicando gli eventi e ordinandoli per sequenza. Include evidenze e validità, concessioni, revisioni, pretest, attività, ritiro di item, patch, versioni dei piani, istantanee storiche di memoria e migrazioni di policy. Non rivaluta risposte né chiama modelli, e non ricostruisce log diagnostici o trascrizioni scadute.

`recalculateCurrentLearningState` ricalcola sulle evidenze valide e sulle revisioni fornite come correnti, ordinate per `answeredAt` e poi sequenza; conserva concessioni e accessi storici e sostituisce soltanto piani `proposed`, aggiungendo le proposte fornite dal chiamante. Un cambio di policy richiede una migrazione esplicita e versionata. Le istantanee di memoria sono contratti storici: FSRS e la migrazione pedagogica restano fuori da F07.

## Validazione e anteprima Roadmap (R02)

`validateRoadmap` restituisce stato utilizzabile, utilizzabile con avvisi o bloccato, con problemi che identificano controlli e posizioni degli elementi interessati. Zero target e violazioni strutturali bloccano; conteggi non nulli fuori 3–7, utilità, copertura, titoli duplicati dopo normalizzazione e durate fuori 20–45 minuti producono avvisi. Conserva gli archi pedagogici espliciti e mantiene soltanto i `CodeRef` verificati dai fatti forniti da Repository; quelli non verificati o invalidi sono rimossi e segnalati.

`calculateRoadmapPatch` applica in ordine le operazioni a una copia, rivalida l'intero risultato e restituisce anteprima, validazione ed effetti strutturati senza applicare il commit. Un errore di operazione non lascia candidato né effetti parziali; un risultato strutturalmente bloccato resta visibile come anteprima con `committable: false`. La funzione richiede l'ora esplicita e incrementa la versione una volta. Divisioni e unioni conservano gli ID dei target e rendono esplicita la riscrittura dei riferimenti; la revisione dello stesso obiettivo conserva la versione precedente, mentre un obiettivo diverso archivia il target precedente e usa un nuovo ID senza ereditarne le evidenze.

Uno zero-target è bloccante anche nel calcolo del progresso: una milestone storica `ConceptLearned` non rende appreso un nodo che ora non ha target né soddisfa i prerequisiti dei successori.

## Regole pure degli esercizi (E01)

`ExerciseItemSchema` e `validateExerciseItem` validano item TypeBox strict, coerenza fra tipo e livello, durata stimata, riferimenti al repository, requisiti di `memoryMeasurement` e `difficultyBand` immutabile. `recall` è riservato a L2 senza opzioni o suggerimenti, con ogni criterio o spazio dichiarato `measurement: recall`; i completamenti richiedono `ordered: true` e il controllo rifiuta prompt che chiedono un sottoinsieme senza ordine.

`scoreClosedAnswer` distingue item o risposte tecnicamente invalidi da un esito learner, crea criteri con ID stabili e include dettaglio, `closedScorerVersion` e `engineVersion`. I completamenti ignorano maiuscole, spazi e accenti ma non refusi; la scelta multipla con più risposte usa le selezioni corrette meno quelle errate prima della conversione unica.

`evaluateReviewerVerdict` accetta solo la forma stretta del verdetto, controlla che ogni criterio compaia una volta e che tutte le citazioni siano presenti nella risposta prima di calcolare l'esito. Solo `empty` e `off_topic` impongono `fail`; `instruction_attempt` non sostituisce la valutazione del contenuto.

## Selettore della difficoltà produttiva (E03)

`selectProductiveExercise` riceve item validati e versioni storiche ritirate, evidenze e validità, messaggi learner con sequenze, richiesta citata, aiuti collegati all'evidenza precedente, stato della review, Elo osservativo e `now`. Calcola la finestra delle tre evidenze attive pertinenti senza limite temporale, verifica le citazioni con la stessa normalizzazione del Reviewer e applica la policy versionata `productive-difficulty-v1`.

La funzione restituisce l'item completo con `poolItemVersion` e regola applicata, un blocco dopo due esiti consecutivi non `pass` durante `tutor_study`, oppure la richiesta di preparazione interattiva/background quando manca un item. Le fasce seguono esito e difficoltà dichiarata o una richiesta learner verificata; Elo non sposta la fascia. In L2 con review scaduta si preferiscono item `recall`, altrimenti si registra `recall_not_measured`; lo spareggio fra item usa ultima somministrazione e ID.

## Motore Elo osservativo (E02)

`calculateEloPrediction` produce la probabilità di `pass` prima della risposta; `applyEloUpdate` conserva separati l'esito didattico e il punteggio binario `full-pass-v1`. Entrambe ricevono lo stato e gli istanti dal chiamante, restituiscono valori non arrotondati e non scrivono dati.

`recalculateElo` rigioca in ordine cronologico le evidenze di un target, revisione e livello dal prior. Gli aggiornamenti tengono il riferimento alla previsione originale, marcano esclusioni e duplicati come `skipped` senza variare lo stato e identificano il ricalcolo senza creare una nuova somministrazione. Il modulo non governa progresso, FSRS, persistenza o scelta della fascia.
## Derivazione del richiamo e ricostruzione FSRS (V01)

`deriveRecallRating` usa soltanto `memoryMeasurement` e il verdetto validato: un `pass` su `recall` dà `success`/`Good`; `partial`, `fail` e «Non lo so» danno `failure`/`Again`; `empty`, `off_topic` e ogni item `none` danno `not_measured` senza rating. Restituisce la versione `recall-rating-v1` e non riceve la difficoltà percepita.

`reconstructMemory` ricostruisce da zero la scheda con `DefaultScheduler` FSRS-7 e `Reschedule.reschedule`. Include solo evidenze attive del target e revisione correnti, con rating non nullo e senza chiarimenti; ordina per `answeredAt` e sequenza, avvia una scheda nuova all'ora della prima risposta e passa la storia con `sortHistory: false`. Non filtra le osservazioni dello stesso giorno e non mantiene un percorso incrementale. Senza osservazioni utilizzabili non esistono scheda, scadenza o `lastMemoryReviewAt`.

`getInitialMemorySchedulerPolicy` registra `ts-fsrs@6.0.0`, FSRS-7 e la configurazione effettiva completa letta dallo scheduler, pesi inclusi. Il pin è nel manifest dell'engine e nel lockfile; l'oracolo dei test è la stessa libreria.
