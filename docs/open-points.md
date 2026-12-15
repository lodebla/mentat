---
title: Punti aperti del flusso di apprendimento
lastUpdated: 2026-12-14
knowledge:
  - intent
  - decision
  - observed
---

# Punti aperti del flusso di apprendimento

Riferimento unico dei punti rimasti aperti dopo il lavoro sul flusso di apprendimento (decisioni D1–D28, 10–13 dicembre 2026) e dopo i nodi `TUTOR12`, `L3POOL`, `SUITE2`, `SUITE3` e `TUTOR13` (14 dicembre). Stato del codice: 14 dicembre 2026, 137 migrazioni, in produzione.

Regola della pagina: un punto chiuso si toglie da qui; la sua descrizione va nella pagina di architettura che lo riguarda. Un punto nuovo si aggiunge nella sezione giusta, con la prova (file, riga, voce della simulazione).

Le prove citate come «SIM2» vengono dalla seconda simulazione con una learner simulata (13 dicembre). I file stanno fuori da questo repository, in `/workspace/headquarters/.artifacts/pedagogy/`: `metriche-flusso-2.md`, `simulazione-percentuali-2.md`, `report-finale.md`, `decisioni.md`. I numeri fra parentesi sono i `seq` delle voci della chat in quella trascrizione.

## 1. Da misurare dopo `TUTOR12` e `L3POOL`

I due nodi sono in produzione dal 14 dicembre. Il codice e i test coprono i punti di questa sezione. L'effetto con una learner non è ancora misurato: serve una terza simulazione.

### 1.1 Tutor (prompt v12)

- **Da rimisurare con una simulazione:** obiettivi dichiarati troppo larghi (SIM2: 19 voci su 33); esercizio diverso da quello annunciato (SIM2: 89, 143, 240, 253); domande già risolte riproposte (SIM2: 152, 222, 302, 316); domanda su un altro nodo trattata per intero (SIM2: 226–236); deriva verso il nodo successivo (SIM2: 122, 125, 128, 158, 161); rimando al nodo sbagliato (SIM2: 155). La verifica dei modelli li prova con gli scenari `open_unverified`, `confirmation_coverage`, `other_node_brief`, `stay_on_node` e `try_without_explanation`: in produzione passano tutti, 3 corse su 3.
- **`open_node` cambia D13, da confermare con l'autore.** Finché il nodo attivo non è appreso, il codice rifiuta `open_node` senza le parole dello studente che chiede di cambiare nodo ([history.md](architecture/history.md)).
- **`other_node_brief` non giudica una domanda lasciata sull'altro argomento.** I fatti dell'azione non dicono su quale argomento è la domanda: lo scenario accetta la domanda con cui il Tutor torna al nodo attivo (`TUTOR13`).
- **Una richiesta di cambiare sessione toglie il collegamento alla risposta che la segue.** Nella voce salvata niente la distingue da una risposta ([history.md](architecture/history.md)).
- **La copertura D27 non usa il collegamento fra risposta e domanda** (`packages/db/src/target-coverage.ts`): una riformulazione può dare copertura a una domanda senza risposta vera. Presente anche prima di `TUTOR12`.

### 1.2 Livello 3 e coda del pool

- **Chiamate appese: fermate, non evitate.** Una chiamata senza contenuto dopo 90 s o più lunga di 180 s viene fermata e ripetuta una volta per preparazione ([exercises.md](architecture/exercises.md)). Visto in produzione il 14 dicembre: una chiamata del Generatore fermata a 180,0 s (`stop_reason = total_duration`), la corsa ripetuta, verifica passata. Prima restava appesa 900 s. La causa resta: il Generatore continua a trasmettere dopo il primo contenuto.
- **Proposta: sforzo di ragionamento del Generatore da «high» a «medium».** La spec (§16.7) indica «medium»; con «high» 62 chiamate nella storia sono rimaste appese (11 a livello 1, 36 a livello 2, 15 a livello 3).
- **Costo del limite di 180 s:** una chiamata riuscita nella storia è durata 459 s; oggi sarebbe fermata.
- **Da rimisurare con una simulazione:** quanti livelli 3 arrivano; se un nodo si chiude (SIM2: «0 di 4 obiettivi appresi» dopo 22 mosse); se «Prossimo nodo» propone qualcosa (D3); quanto ci mette il pool di un progetto nuovo ora che il nodo attivo passa per primo.
- `tester-operations.ts` riporta solo l'arresto per silenzio, non i due motivi nuovi.

## 2. Aperti senza un nodo

### 2.1 Prodotto

- **Sonda del pretest.** Il pretest si ferma al primo errore (D22, voluto). La sonda di un nodo è però l'obiettivo con `requiredLevel` più alto ([pretest.md](architecture/pretest.md)): chi sa le basi ma non quello chiude il pretest con una domanda sola (SIM2: 1 domanda su 6).
- **«Lo so già» durante un turno del Tutor.** Il pulsante risponde «Il Tutor sta rispondendo: riprova appena ha finito» invece di essere disattivato.
- **«Lo so già» accettato non si distingue nei dati.** L'esercizio è un livello 1 normale (`test_out = false`, nessuna `learnerRequest`).
- **Citazione di «lo so già».** Quando è il Tutor a far partire un esercizio su un obiettivo non trattato, deve citare una frase dello studente. Il codice controlla solo che la citazione compaia in un messaggio dello studente dopo l'ultimo esercizio, non che dica davvero «lo so già» ([exercises.md](architecture/exercises.md), «Prima la spiegazione»). Da decidere se renderlo più forte.
- **«Chiedi un esercizio» con una domanda del Tutor aperta.** Oggi il pulsante lascia la domanda senza risposta. Da decidere se va bene.
- **Stesso scenario in due livelli.** Livello 1 e livello 2 dello stesso obiettivo con gli stessi numeri (SIM2: 242 e 255, «scarpe 84 €, sconto 5%»).
- **Piano del ripasso e pool lento.** Un obiettivo studiato pochi minuti prima può mancare dal piano del giorno finché il suo pool non è pronto (`composeReviewPlan`, `packages/engine/src/review-plan.ts`). Trovato con il test V03.
- **Tutor in silenzio dopo una preparazione fallita.** Quando la preparazione chiesta dallo studente fallisce e non ci sono messaggi in coda, il Tutor non dice niente: lo studente vede solo il pannello (`tests/T09-pool-return.test.ts`, `preparationStops`).

### 2.2 Interfaccia

- A 1280 px il controllo «Nodi della chat» copre la fine dei messaggi dello studente allineati a destra.
- Due progetti con lo stesso nome non si distinguono nella barra laterale.

### 2.3 Codice e test

- `readEvidenceRows` (`packages/db/src/learning-progress.ts`) legge `row.answer.kind` senza controllo sul valore nullo. Oggi lo protegge un vincolo del database.
- `tests/V12-acceptance.test.ts` fallisce a volte: una preparazione del pool finisce `invalid_draft` dove il test aspetta `pending`. È una gara con il worker, presente anche prima di questo lavoro. Visto nei casi «push: lavori pendenti a worker fermo…» e «email: niente piani né promemoria durante la sospensione…».
- **Suite intera su GitHub (15 dicembre, prima corsa completa): verde al secondo tentativo.** Al primo tentativo due test rossi su 6 lavori: `tests/V12-acceptance.test.ts` (la gara qui sopra) e `tests/e2e/E16-contest.spec.ts` («a pass contested after a later review stays visible…», scaduto a 90 s su `locator.fill`). I due lavori rieseguiti sono passati. Il motivo del rosso di `E16-contest` non è stato cercato.
- Suite intera sul sandbox (14 dicembre): un solo test rosso, `tests/e2e/project-creation.spec.ts` («a self-hosted administrator manages an account…», 45,6 s); da solo passa (2 corse su 2, 24,9 s e 44,3 s).
- `tests/E19-policy.test.ts`, caso «keeps an overdue level 2 review a recall exercise»: rosso una volta in una corsa intera del 14 dicembre, verde da solo (13 su 13) e nella corsa intera seguente. Il motivo non era nel registro.
- Le spec e2e `G07`, `G09`, `G10`, `G11`, `FIXG`, `FIXT13` e `FIXTB` scrivono fixture nella cartella temporanea di sistema.
- `tests/e2e/project-creation.spec.ts`: il test ripete l'invio del login dopo il logout, perché la pagina perde il primo invio. Il codice del login non è stato toccato. Il motivo del rosso nella suite intera (vedi sopra) non è stato cercato.
- Nodi rimandati nel meta-progetto: `EPOCH0` (codice morto di F10 e compatibilità con stati mai rilasciati), `NAMES` (eccezioni per i nomi nelle copie inviate, I13).
- Il ramo `exp/tutor-flow` (prove sul prompt) non è unito.

### 2.4 Non provato in produzione

Coperti solo dai test: «Nuova chat»; ritorno a un nodo con il commento differito del Tutor; nodo aperto dal Tutor (`open_node`); controllo «Nodi della chat» a 360 px; D27; D28; la regola delle preparazioni automatiche fallite ([exercises.md](architecture/exercises.md), «Chi ferma una richiesta»); l'ordine del pool con il nodo attivo per primo; la scheda che segue lo spostamento della stessa chat fatto in un'altra scheda; il tempo di una preparazione finito prima della scadenza del lavoro (`preparation_time_exhausted`).

### 2.5 Misure

- Il giudice LLM delle simulazioni non è tarato contro un giudizio umano, e non vede gli esercizi: conta male «richieste soddisfatte» e «domande riproposte».
- Una learner simulata non impara. Correttezza senza aiuto su un item nuovo, transfer e ritenzione vanno misurati con persone reali.
- Il primo richiamo ritardato di un obiettivo appreso non è mai stato osservato (sessioni singole).
- In produzione restano due progetti di simulazione dell'account di prova: `ea9a2b69-5d05-432c-8fcd-88461c390cd1` e `d811199f-6c98-43ad-ab69-140f5e13a6ae`.

## 3. Limiti accettati

Comportamenti noti, lasciati così per scelta. Vanno ripresi solo se danno un problema reale.

- Una risposta vera dello studente con le stesse parole del pulsante («Vorrei fare un esercizio.») non conta come risposta fino al messaggio dopo.
- Lo stop pubblicato nel pannello dice che la generazione è ferma, non che nessun item si può servire: un item già visto che torna idoneo può ancora essere servito mentre il pannello dice «Verifica non disponibile».
- Un messaggio in coda durante un cambio nodo arriva al turno seguente con il suo nodo; non viene spostato.
- I riassunti non hanno marcatori di sezione (l'hash del prompt è rilasciato).
- `open_node` verso un nodo archiviato prima del commit fa fallire il turno.
- Il primo turno di una sezione lo avvia il client.
- «Nella stessa sessione» per la copertura vuol dire «nella stessa sezione».
- Sotto un blocco «da rivedere» (E18) una richiesta interattiva nuova può ancora essere ammessa.
- Migrazione `0135_FLAKY`: una preparazione interattiva più vecchia della migrazione resta «dello studente», anche se l'aveva creata un rientro del ripasso.
- Fra due giri del dispatcher (circa 2 s) un lavoro del pool già consegnato tiene la priorità vecchia.
- L'attesa del lock delle credenziali OAuth e del posto nel worker non osserva la scadenza del lavoro ([exercises.md](architecture/exercises.md)).
- Una previsione di una sezione precedente della stessa chat resta utilizzabile dopo il cambio di nodo, come «Rispondi» a una domanda vecchia.
