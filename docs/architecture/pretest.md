---
title: Orientamento del pretest
lastUpdated: 2026-12-16
knowledge:
  - intent
  - decision
  - observed
verified_against_commit: 9834c3b
sources:
  - "learning-harness-mvp-spec.md | 78af0645c19dc22de60666903bfd68a72a9cbee3 | lines 326-337"
  - "packages/engine/src/index.ts | 3eaba9ecbe0b2e5a86ed8ccdcecec85ad56d07dc | lines 28-30, 129-130"
  - "packages/engine/src/pretest.ts | 58b5d605da393bc7fab69d6a61119377abff6bee | lines 11-29, 77-286"
  - "packages/engine/src/pretest.test.ts | 9ae88893690c533bf71cfb466882b5ec38d6ea8b | lines 5-481"
  - "packages/engine/src/selection.ts | a3c7af5367c9485871fb35691675da2bad74a8fb | lines 35-64, 85-97, 315-317"
  - "packages/db/src/assessment-runs.ts | 4465028957afc2bb501688943c07e608d6cec5f9 | lines 67-95, 155-167, 208-245, 316-330"
  - "packages/db/src/exercise-administration.ts | 9c557874a5bee4705ebd9b4540a6f84c4d0b2d9d | lines 126-136, 172-179"
  - "packages/db/src/exercise-preparations.ts | 82b6419cf846224ce9e6e63893c673fc9e1f6ab3 | lines 5-28, 44-76"
  - "packages/db/migrations/0090_PRETEST_preparation_max_duration.sql | d51516d6c81ba74a0030c19057979db3cdf39327 | lines 1-4"
  - "apps/worker/src/exercise-preparation.ts | c7f1bca6f1aa43e492fa1a78c3c27720c49162d9 | lines 20-39, 259-291"
  - "packages/engine/src/progress.ts | 271992b1eac42ceb18fd973b4b87be238d0cb58f | lines 183-205, 394-504, 721-749"
  - "packages/engine/src/progress.test.ts | 0886d36300e3d9cf382558b1fd9d7b6aa784dd35 | lines 781-892, 996-1117"
---

# Orientamento del pretest

## Selezione della frontiera

Il pretest parte dalle fondamenta e sale solo sulle risposte corrette.
La prima domanda riguarda l'obiettivo con il `requiredLevel` più alto, a parità l'ultimo nell'ordine della roadmap.
Se la risposta valida è errata o parziale, il pretest fa una sola domanda sulle basi dello stesso nodo, sempre a L2. Sceglie il primo obiettivo con il livello richiesto più basso, solo se è inferiore a quello della prima domanda. Un guasto tecnico o una risposta contestata non attivano questa domanda.
Solo il superamento valido della prima domanda permette di passare ai nodi successivi.
Sono candidati i nodi non orientati i cui prerequisiti diretti sono tutti superati, cioè con la sonda risposta `pass` valido nel run; un prerequisito senza target conta come superato se lo sono i suoi prerequisiti.
Un `pass` contestato prima della domanda successiva non fa salire: i discendenti di quel nodo non vengono chiesti.
Conta solo un `pass` sulla revisione corrente del target nella roadmap approvata: se la roadmap cambia la revisione prima della domanda successiva, quel `pass` non fa salire.
Le radici sono sempre candidate.
Vince il candidato con meno antenati transitivi, poi il primo nell'ordine della roadmap.
Restituisce `null` quando nessun nodo è candidato: il run si conclude come `exhausted`.

Il massimo mostrato nell'offerta e nel contatore è una domanda per nodo con obiettivi più una per ogni nodo con livelli richiesti diversi, fino a 15 domande in tutto.
Il pretest termina prima se non restano domande utili.
Il run conserva il limite con cui è partito (`assessment_runs.question_limit`): un run concluso mostra il suo, anche se la roadmap poi cambia.
La migrazione `0132` dà 15 ai run precedenti e conclude come `stopped` i pretest ancora in corso.

Un `partial`, un `fail`, un «Non lo so» o un guasto tecnico su un prerequisito ferma la salita: i suoi discendenti non vengono chiesti.
La domanda successiva si sceglie solo dopo la valutazione della precedente: `advance` e la chiusura dopo la valutazione non procedono finché una prova del run attende risposta o valutazione (`pending`).
Un pretest o un test-out che si conclude da solo (`exhausted` o `limit`) tiene l'ultima domanda in `currentExerciseId` per mostrare insieme la domanda, la risposta e la correzione.
Il pannello legge la valutazione insieme allo stato aggiornato della verifica, così «Non lo so» porta alla domanda successiva solo se il pretest continua e non offre una nuova spiegazione.
Un pretest interrotto non la tiene.
Nel test-out (`readTestOutView`) ogni target mostra solo la prova della propria revisione corrente: una prova di una revisione sostituita non compare.
Una prova data dopo un chiarimento o con un'evidenza non attiva (contestata) ha esito `excluded`, che il pannello mostra come «non conta: risposta dopo un chiarimento o contestata», mai come «corretta».

## Sonde

Il pretest serve solo sonde: item preparati per il pretest (`exercise_preparations.purpose = 'pretest_probe'`), L2, `open_short`, stimati entro `PRETEST_MAX_DURATION_SECONDS` (45 s).
Nessun altro flusso (studio, Tutor, test-out, ripasso) serve una sonda, e il pretest non serve item di studio.
Senza una sonda adatta il pretest attende una preparazione di sonda, che chiede la fascia `easy` quando il target non ha prove valide (regola `initial_easy_pretest`).
Il generatore riceve il nodo (titolo e tutti i target, la roadmap non ha descrizione dei nodi) e un'istruzione propria: una domanda aperta breve, a cui si risponde in una o due frasi e solo con la pratica del nodo (una conseguenza concreta, un errore tipico, una scelta con il suo perché); mai una definizione, un calcolo in più passi o parti numerate.
Il worker rifiuta bozza o item finale che non siano `open_short` o stimati oltre il limite.

Una preparazione di sonda fallita o in hold blocca la sonda solo nel run che l'ha chiesta: quel run non la riprova da solo e si conclude; «Rifai il pretest» apre un nuovo run, che prepara di nuovo la sonda.
La sostituzione di una sonda ritirata è ancora una sonda, con il tetto di 45 s.
Il piano dei ripassi e la prontezza degli esercizi di studio leggono solo item e preparazioni di studio; la vista del tester etichetta le sonde.

## Da dove partire o riprendere

«Prossimo passo» e «Parti da qui» aprono il nodo che il pretest propone in base alle prove ancora valide. La mappa lo seleziona finché non apri il dettaglio di un altro nodo. Una contestazione può cambiare il motivo o il nodo. Il consiglio non assegna progressi. Puoi scegliere un altro nodo. Se manca un prerequisito, solo «Prosegui comunque» chiede di aprirlo lo stesso.

Se stai già studiando, «Riprendi» torna alla conversazione in corso, anche se rifai il pretest. Dopo una scelta, il consiglio non sostituisce più lo studio. Se lo metti in pausa, Mentat indica l’ultima conversazione di studio in pausa su un nodo ancora disponibile e da completare. Un nuovo pretest concluso mentre sei in pausa può proporti un altro punto di partenza. Il ripasso ha un comando separato.

## Un indizio, non una prova

Se supera la prima domanda, lo studente parte da L2 negli esercizi del nodo e può aprire i nodi dipendenti con riserva. Se supera soltanto la domanda sulle basi, parte da L2 solo su quell'obiettivo. Il nodo resta da controllare e la proposta indica l'obiettivo su cui ha incontrato la difficoltà.
Nient'altro: il predicato `feedsLearning` (falso per un'evidenza di un run del pretest, `administrationType: 'pretest'`) esclude quelle evidenze da ogni concessione (`TargetStarted`, `TargetAttempted`, `TargetLearned`, `ConceptLearned`, supporto all'accesso `first_pass`), dalla scala di studio, dalla copertura, dalla ricostruzione FSRS (nessun ripasso dovuto), dall'aggiornamento e dal ricalcolo Elo, e dalla finestra di «Spiegami di nuovo questo» fuori dal pretest stesso.
Restano nello storico.
La migrazione `0132` toglie le concessioni date su evidenze del pretest senza un sostegno indipendente: un `TargetLearned` con un `pass` valido dello stesso learner fuori dal pretest (sulla revisione della concessione, al livello che quella revisione richiede) resta, legato al primo di quei `pass`, e i `ConceptLearned` che lo citavano lo seguono; gli altri, e i `TargetStarted`/`TargetAttempted` nati da una risposta del pretest, vengono tolti (il calcolo li ridà dalla prima risposta fuori dal pretest).
Un accesso già usato (`AccessGranted` con il suo `RelaxedUnlock`) resta: un nodo aperto non si richiude.
La cache dello stato di apprendimento dei progetti toccati viene cancellata e ricalcolata alla lettura successiva.
Gli stati di memoria e gli aggiornamenti Elo già registrati da risposte del pretest restano come sono (decisione del responsabile): la valutazione successiva dello stesso target ricalcola la memoria senza di loro.

Il beneficio sul nodo intero (tutti i target coperti, la scala che parte da L2) richiede la sonda superata di quel nodo: un orientamento diretto `verified_l2` con un `pass` dato nel pretest sulla revisione corrente di un suo target, che lo sostenga ancora o che un `pass` di studio successivo sullo stesso target abbia sostituito confermandolo (`probeVerifiedConceptIds`, engine `coverage.ts`).
Un fallimento successivo porta il nodo a `needs_check` e toglie il beneficio; un `verified_l2` di un nodo mai sondato, nato solo da `pass` di studio, è la verifica di quei target e non copre i fratelli.
La copertura, la scala e il contesto del Tutor leggono la qualificazione per target (`probeVerifiedTargetIds`): i target di un nodo con la sonda superata, più il solo target di una domanda sulle basi superata.
Una risposta del pretest non misura il richiamo (`recall_outcome = 'not_measured'`, nessun voto FSRS) e la lettura dei progressi (target affrontati, riconferme, copertura dei ripassi, ritenzione) non la conta; resta nello storico.
Nell'esportazione Qualità resta nei dati dell'item (`exercise_outcomes`) ma non è un tentativo di apprendimento (`learning_measures`); nella diagnostica del pool una sonda si confronta solo con altre sonde.
Contestarla non ricalcola l'Elo (non l'ha alimentato); una catena di sonde contestate smette di sostituirle oltre la soglia ma non mette mai il target in revisione per lo studio.
Decisione D1 del responsabile: un item superato nel pretest non torna nello studio, anche per gli item di pretest precedenti.

Una modifica della roadmap non fa ripetere la prima domanda di un nodo già affrontato. Il superamento della domanda sulle basi non sostituisce mai la prima risposta.
Limite noto: il nodo di una domanda si ricava dal target sulla roadmap corrente, perché né il run né la somministrazione né la richiesta di preparazione registrano il nodo; una patch `new_objective` confermata durante il pretest che sostituisce il target già chiesto lo toglie dalla roadmap, e quel nodo può essere chiesto una seconda volta (una domanda ripetuta, solo dopo questa sequenza rara).
Una domanda rimasta senza risposta quando il suo run si conclude («Interrompi», o un run fermato dalla migrazione `0132`) resta com'è, senza risposta né esito, e non trattiene «Verifica questo obiettivo», il piano dei ripassi né il pannello della roadmap, che non la offre; una risposta a quella domanda è rifiutata (`assessment_run_concluded`; `abandonedTrial`, `packages/db/src/abandoned-trial.ts`).
Il Tutor ignora ogni prova senza sessione di un run concluso (`concludedRunTrial`), anche una risposta data che aspetta ancora la scelta della difficoltà o la valutazione: quella resta nel pannello del nodo, dove la si completa.

## Classificazioni

`classifyPretest` riceve la roadmap e la versione corrente, i nodi interrogati, le osservazioni L2, l'ID di run e l'ora esplicita.
Conta solo supporti attivi, sulla revisione corrente e non successivi a un chiarimento.
`readPretestOrientations` riunisce le risposte di tutti i run del pretest e le prove dirette successive all'inizio del primo, ognuna con il suo run.
L’ordine è quello delle risposte, non quello in cui terminano le valutazioni.
A parità di orario decide la sequenza di invio della risposta nel progetto.
Su ogni target prevale l'osservazione valida più recente insieme a quelle date accanto: tutte le risposte del suo run su quel target, oppure una prova di studio da sola.
Così un run rifatto che supera la sonda sostituisce l'errore di un run precedente su quel target, mentre le risposte diverse dello stesso run contano tutte; un target che nessun run o prova successiva ha osservato di nuovo conserva le sue risposte.
Una prova di studio successiva al run rifatto prevale ancora; una risposta rifatta e contestata non sostituisce nulla.
Le risposte sostituite restano leggibili come `supersededResponses` e nello storico; il run rifatto orienta e basta, non concede nulla all'apprendimento.
`verified_l2` copre esclusivamente le coppie target/revisione osservate con `pass` validi; non afferma nulla sui target non interrogati.
Un `partial` o `fail` diretto rende `needs_check` soltanto il nodo; dati insufficienti o tecnici restano `unassessed`.

Solo `verified_l2` diretto può inferire `presumed_known` sugli antenati che hanno target e non presentano un'osservazione diretta incompatibile.
Una prova diretta resta diretta e prevale; un orientamento diretto `unassessed` può coesistere con un'inferenza sostenuta, perché non la contraddice.
Ogni risultato conserva origine, scope, istante, risposte e riferimenti ai supporti e alle evidenze.

L'inferenza è un orientamento, non una certificazione: non crea tentativi, evidenze o concessioni `learned`.
`calculateLearningState` la usa per il percorso solo se roadmap, revisioni e supporti diretti sono ancora correnti e attivi.
La perdita di supporto o una revisione incompatibile la rende inutilizzabile e richiede di ricalcolare la classificazione; `needs_check` e `unassessed` non propagano ignoranza ai discendenti.
