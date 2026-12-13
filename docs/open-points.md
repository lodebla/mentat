---
title: Punti aperti del flusso di apprendimento
lastUpdated: 2026-12-13
knowledge:
  - intent
  - decision
  - observed
---

# Punti aperti del flusso di apprendimento

Riferimento unico dei punti rimasti aperti dopo il lavoro sul flusso di apprendimento (decisioni D1–D28, 10–13 dicembre 2026). Stato del codice: commit `0c148f50`, 135 migrazioni.

Regola della pagina: un punto chiuso si toglie da qui; la sua descrizione va nella pagina di architettura che lo riguarda. Un punto nuovo si aggiunge nella sezione giusta, con la prova (file, riga, voce della simulazione).

Le prove citate come «SIM2» vengono dalla seconda simulazione con una learner simulata (13 dicembre). I file stanno fuori da questo repository, in `/workspace/headquarters/.artifacts/pedagogy/`: `metriche-flusso-2.md`, `simulazione-percentuali-2.md`, `report-finale.md`, `decisioni.md`. I numeri fra parentesi sono i `seq` delle voci della chat in quella trascrizione.

## 1. Lavoro previsto

### 1.1 Prompt del Tutor (nodo `TUTOR12`)

- **Obiettivi dichiarati troppo larghi.** Nel primo turno di un nodo il Tutor dichiara «trattati» quasi tutti gli obiettivi, anche uno mai spiegato (SIM2: 19 voci su 33; voce 200, 4 obiettivi su 4). Effetto: la regola «esercizi solo su obiettivi trattati» si svuota e «Lo so già» quasi non compare.
- **Esercizio diverso da quello annunciato.** Il Tutor descrive il contenuto dell'esercizio («con un prezzo da negozio», «un po' più impegnativa»), ma l'item lo sceglie il codice (SIM2: 89, 143, 240, 253).
- **Domande già risolte riproposte** (SIM2: 152, 222, 302). Una volta il Tutor risolve lui il problema che aveva dato (316).
- **Domanda su un altro nodo trattata per intero.** Atteso (D13): risposta breve e rimando al nodo. SIM2: una volta giusto (164), una volta lezione di 3 turni con diagramma e problema (226–236).
- **Deriva verso il nodo successivo avviata dal Tutor** (SIM2: 122, 125, 128, 158, 161).
- **Rimando al nodo sbagliato** quando rinvia una richiesta di esercizio (SIM2: 155).

### 1.2 Livello 3 e coda del pool (nodo `L3POOL`)

- **Il livello 3 fallisce una volta su due.** 6 preparazioni su 12 chiuse dall'11 dicembre, tutte con «OpenAI Responses stream ended before a terminal response event». Anche 4 su 29 a livello 2.
- **Chiamate del Generatore che restano appese circa 15 minuti** prima di fallire. Tengono occupato un posto del worker.
- **Il pool di un progetto nuovo si riempie piano.** 92 preparazioni, 3 alla volta: dopo 30 minuti 46 erano in coda; tre obiettivi del secondo nodo sono rimasti «In preparazione…». La coda non dà precedenza al nodo attivo.
- **Nessun nodo si chiude.** In SIM2, dopo 22 mosse e 3 risposte giuste, il primo nodo dice «0 di 4 obiettivi appresi»; nessun livello 3 è stato servito su 4 obiettivi che lo richiedono.
- **«Prossimo nodo» non propone nulla** finché il nodo attivo non è appreso (D3). Con il punto sopra la learner passa solo dalla mappa, con «Prosegui comunque». Da rivedere dopo che il livello 3 arriva.

## 2. Aperti senza un nodo

### 2.1 Prodotto

- **Sonda del pretest.** Il pretest si ferma al primo errore (D22, voluto). La sonda di un nodo è però l'obiettivo con `requiredLevel` più alto ([pretest.md](architecture/pretest.md)): chi sa le basi ma non quello chiude il pretest con una domanda sola (SIM2: 1 domanda su 6).
- **«Lo so già» durante un turno del Tutor.** Il pulsante risponde «Il Tutor sta rispondendo: riprova appena ha finito» invece di essere disattivato.
- **«Lo so già» accettato non si distingue nei dati.** L'esercizio è un livello 1 normale (`test_out = false`, nessuna `learnerRequest`).
- **Citazione di «lo so già».** Quando è il Tutor a far partire un esercizio su un obiettivo non trattato, deve citare una frase dello studente. Il codice controlla solo che la citazione compaia in un messaggio dello studente dopo l'ultimo esercizio, non che dica davvero «lo so già» ([exercises.md](architecture/exercises.md), «Prima la spiegazione»). Da decidere se renderlo più forte.
- **«Chiedi un esercizio» con una domanda del Tutor aperta.** Oggi il pulsante lascia la domanda senza risposta. Da decidere se va bene.
- **Stesso scenario in due livelli.** Livello 1 e livello 2 dello stesso obiettivo con gli stessi numeri (SIM2: 242 e 255, «scarpe 84 €, sconto 5%»).
- **Piano del ripasso e pool lento.** Un obiettivo studiato pochi minuti prima può mancare dal piano del giorno finché il suo pool non è pronto (`composeReviewPlan`, `packages/engine/src/review-plan.ts`). Trovato con il test V03.

### 2.2 Interfaccia

- A 1280 px il controllo «Nodi della chat» copre la fine dei messaggi dello studente allineati a destra.
- Due progetti con lo stesso nome non si distinguono nella barra laterale.

### 2.3 Codice e test

- `readEvidenceRows` (`packages/db/src/learning-progress.ts`) legge `row.answer.kind` senza controllo sul valore nullo. Oggi lo protegge un vincolo del database.
- `tests/V12-acceptance.test.ts` («push: lavori pendenti a worker fermo…») fallisce a volte: una preparazione del pool finisce `invalid_draft` dove il test aspetta `pending`. È una gara con il worker, presente anche prima di questo lavoro.
- La suite di integrazione intera è passata una volta sul commit `3be55c57`. Non è stata rieseguita sul commit finale.
- `tests/e2e/project-creation.spec.ts`: il test ripete l'invio del login dopo il logout, perché la pagina perde il primo invio. Il codice del login non è stato toccato.
- Nodi rimandati nel meta-progetto: `EPOCH0` (codice morto di F10 e compatibilità con stati mai rilasciati), `NAMES` (eccezioni per i nomi nelle copie inviate, I13).
- Il ramo `exp/tutor-flow` (prove sul prompt) non è unito.

### 2.4 Non provato in produzione

Coperti solo dai test: «Nuova chat»; ritorno a un nodo con il commento differito del Tutor; nodo aperto dal Tutor (`open_node`); controllo «Nodi della chat» a 360 px; D27; D28; la regola delle preparazioni automatiche fallite (sezione 3).

### 2.5 Misure

- Il giudice LLM delle simulazioni non è tarato contro un giudizio umano, e non vede gli esercizi: conta male «richieste soddisfatte» e «domande riproposte».
- Una learner simulata non impara. Correttezza senza aiuto su un item nuovo, transfer e ritenzione vanno misurati con persone reali.
- Il primo richiamo ritardato di un obiettivo appreso non è mai stato osservato (sessioni singole).
- In produzione restano due progetti di simulazione dell'account di prova: `ea9a2b69-5d05-432c-8fcd-88461c390cd1` e `d811199f-6c98-43ad-ab69-140f5e13a6ae`.

## 3. Decisioni confermate dall'autore il 13 dicembre

Sono chiuse. Stanno qui finché non entrano nelle specifiche (sezione 5).

1. Il pulsante «Chiedi un esercizio» non vale come risposta a una domanda del Tutor (D27). Si riconosce dal testo del messaggio.
2. D28: dopo un esito, la preparazione automatica parte solo se quella di prima era fallita. Altrimenti il livello seguente si prepara alla richiesta.
3. L'esito di un esercizio lasciato su un altro nodo aspetta su quel nodo; il Tutor lo commenta quando la chat torna lì.
4. «Studia questo nodo» sposta la chat attiva; le chat sospese si riprendono da «Sessioni».
5. Il Tutor può aprire un nodo solo da una sezione dove lo studente ha fatto qualcosa.
6. I risultati del ripasso si trovano con l'elenco delle sessioni e la lettura della cronologia, non con la ricerca nel testo.
7. Una preparazione automatica fallita non ferma mai una richiesta dello studente; ferma solo le richieste automatiche ([exercises.md](architecture/exercises.md), «Chi ferma una richiesta»).

## 4. Limiti accettati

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

## 5. Specifiche da allineare

I file di specifica sono dell'autore e non sono stati modificati. [README.md](README.md) dice che la specifica dell'MVP prevale sulle pagine di questa cartella: per le righe qui sotto oggi vale il contrario, finché l'autore non le rivede.

- `.scratch/mentat-esercizi/spec.md`: 112, 174, 247–249, 255, 257, 292, 295, 296, 299, 497, 661, 663.
- `.scratch/mentat-esercizi/issues/06-pool-allo-sblocco-e-preparazione-interattiva-dei.md`: 22.
- `.scratch/mentat-tutor/spec.md`: 15, 26, 28, 38, 44, 47, 85, 100, 106, 221–224, 253, 260, 320, 325, 330–333, 341–357, 365, 367, 375, 381–391, 429, 442, 478, 790.
- `.scratch/mentat-roadmap/spec.md`: 215–228, 232, 240–248.
- `.scratch/mentat-roadmap/issues/09-…`: 17.
- `.scratch/mentat-fondamenta/spec.md`: 256–263.
- `.scratch/mentat-mvp/issues/08-ritiro-e-rigenerazione-pool.md`: 31, 32, 72, 73.
- `.scratch/mentat-mvp/issues/11-prototipo-sessione-review-ripresa.md`: 61, 97.
- `learning-harness-mvp-spec.md`: 326–329, 335, 469, 710, 897, 910, 1101, 1137–1141, 1171, 1174, 1177–1193, 1337–1346, 1481–1491, 2987.

I numeri di riga valgono al commit `0c148f50`.
