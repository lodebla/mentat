---
title: Selezione degli esercizi
lastUpdated: 2026-11-17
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
