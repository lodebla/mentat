---
title: Punti aperti del flusso di apprendimento
lastUpdated: 2026-12-18
knowledge:
  - intent
  - decision
  - observed
---

# Punti aperti del flusso di apprendimento

Questo registro separa le verifiche di rilascio dell'MVP dalle misure che richiedono persone e tempo. Le decisioni del 18 dicembre sono nella [specifica](../learning-harness-mvp-spec.md), nel [pretest](architecture/pretest.md), negli [esercizi](architecture/exercises.md) e nel [ripasso](architecture/review.md). Una modifica sul ramo di lavoro non è un rilascio.

Regola della pagina: un punto chiuso si toglie da qui; la sua descrizione va nella pagina di architettura che lo riguarda. Un punto nuovo si aggiunge nella sezione giusta, con la prova (file, riga, voce della simulazione).

Le prove citate come «SIM2» vengono dalla seconda simulazione con una learner simulata (13 dicembre). I file stanno fuori da questo repository, in `/workspace/headquarters/.artifacts/pedagogy/`: `metriche-flusso-2.md`, `simulazione-percentuali-2.md`, `report-finale.md`, `decisioni.md`. I numeri fra parentesi sono i `seq` delle voci della chat in quella trascrizione.

## 1. Verifiche per il rilascio

Prima di cambiare l'istanza in uso, verificare il Tutor v15 e il Generatore v10 con i modelli configurati per l'istanza. Una prova su dati inventati con `gpt-6.3-astra` a sforzo medio non vale per i modelli predefiniti. Dopo il rilascio ripetere la verifica dei due ruoli e controllare `mentat models gate`.

### 1.1 Tutor

- **Da rimisurare con una simulazione:** obiettivi dichiarati troppo larghi (SIM2: 19 voci su 33); esercizio diverso da quello annunciato (SIM2: 89, 143, 240, 253); domande già risolte riproposte (SIM2: 152, 222, 302, 316); domanda su un altro nodo trattata per intero (SIM2: 226–236); deriva verso il nodo successivo (SIM2: 122, 125, 128, 158, 161); rimando al nodo sbagliato (SIM2: 155). La verifica dei modelli li prova con gli scenari `open_unverified`, `confirmation_coverage`, `other_node_brief`, `stay_on_node` e `try_without_explanation`: in produzione passano tutti, 3 corse su 3.
- **«Lo so già».** Nella prova mirata il Tutor ha proposto un esercizio per la richiesta diretta e una spiegazione per la negazione e la citazione di un collega. Ripetere i tre casi nella verifica del ruolo. Il Tutor interpreta il messaggio intero. Il codice controlla la provenienza delle parole, non il loro significato.
- **`other_node_brief` non giudica una domanda lasciata sull'altro argomento.** I fatti dell'azione non dicono su quale argomento è la domanda: lo scenario accetta la domanda con cui il Tutor torna al nodo attivo (`TUTOR13`).

### 1.2 Livello 3 e coda del pool

- **Chiamate appese: fermate, non evitate.** Una chiamata senza contenuto dopo 90 s o più lunga di 180 s viene fermata e ripetuta una volta per preparazione ([exercises.md](architecture/exercises.md)). Visto in produzione il 14 dicembre: una chiamata del Generatore fermata a 180,0 s (`stop_reason = total_duration`), la corsa ripetuta, verifica passata. Prima restava appesa 900 s. La causa resta: il Generatore continua a trasmettere dopo il primo contenuto.
- **Generatore su «medium».** È il valore iniziale e quello scelto per l'MVP. Confrontare qualità e attese prima di toccare la configurazione esistente. Con «high» 62 chiamate nella storia sono rimaste appese (11 a livello 1, 36 a livello 2, 15 a livello 3).
- **Costo del limite di 180 s:** una chiamata riuscita nella storia è durata 459 s; oggi sarebbe fermata.
- **Da rimisurare con una simulazione:** quanti livelli 3 arrivano; se un nodo si chiude (SIM2: «0 di 4 obiettivi appresi» dopo 22 mosse); se «Prossimo nodo» propone qualcosa (D3); quanto ci mette il pool di un progetto nuovo ora che il nodo attivo passa per primo.
- **Varietà fra livelli.** Con l'esercizio precedente nel contesto, il generatore è passato dalle scarpe da 84 € con sconto del 5% (SIM2, 242 e 255) a uno zaino da 58 € con sconto del 15%. Controllare le prove preparate in parallelo, quando il generatore non ha ancora visto l'altra prova.

### 1.3 Ritmo del Tutor, ordine del pool e primo richiamo (`LEARNQA`)

Le prove citate come «banco» vengono dal banco d'apprendimento di `LEARNQA`: un learner simulato con un quaderno, modelli reali, da 14 a 48 azioni su tre argomenti (percentuali, SQL, probabilità condizionata). I file stanno fuori da questo repository, in `/workspace/headquarters/.artifacts/learnqa/` (`strategie.md`, `decisions.tsv`).

- **Ritmo (prompt v13 e v14): da verificare con learner veri.** Sul banco la serie più lunga di messaggi del Tutor senza esercizio valutato scende da 15, 7, 7 a 1, 2, 2 con un learner che chiede conferma dopo ogni messaggio, e da 15, 15 a 3, 3 con uno che fa ogni volta una domanda nuova. Non è misurato se arrivare prima alla prova abbassa il primo tentativo riuscito al livello 2 (in produzione 70%, 23 casi) o il richiamo dopo 7 giorni. In produzione, prima della modifica (17 dicembre, `tutor_entries` non interrotte, 15 sessioni con almeno 5 messaggi del Tutor): serie più lunga senza `exercise` 7 di mediana, 15 al 90° percentile, 23 al massimo; 12 sessioni su 15 con una serie di 4 o più, 4 senza nessun esercizio. La stessa lettura dopo il rilascio dice se la regola regge con learner veri.
- **Chi dice di non aver capito (prompt v14): da verificare con learner veri.** La v13 proponeva la prova anche a chi chiedeva un altro esempio: sul banco, con un learner che ripete «non ho capito», 9 richieste su 27 ricevevano un esercizio invece dell'esempio. La v14 dà un altro esempio una volta e poi la prova: con meno di 4 messaggi senza prova nessuna richiesta su 24 riceve un esercizio, da 4 in su lo ricevono 8 su 8. Gli esercizi fatti in 24 azioni sono 9 e 9 contro 10 e 11, gli obiettivi appresi 3 e 3 contro 4 e 3. Una prima stesura senza limite dava 0 e 2 esercizi. Limiti: la persona simulata ripete sempre la stessa frase, le prove sono due per braccio, e l'esame del learner simulato non è stato valutato. Dopo il rilascio leggere quante richieste di un altro esempio sono seguite da un esercizio e quanti learner lasciano la sessione dopo quell'esercizio.
- **Domande su un obiettivo già al livello richiesto: la regola del ritmo tace.** La regola chiede la prova solo se un obiettivo coperto è sotto il livello richiesto. Quando il learner fa domande su un obiettivo già superato, la serie di messaggi senza prova può superare 4 (visto sul banco con la prima stesura della v14: 5 in 2 prove su 3; con la v13 e con la v14 finale 3 in 7 prove su 7).
- **Verifica del ruolo `tutor` dopo il rilascio.** La suite ha tre scenari in più (`exercise_after_confirmations`, `explanation_when_not_understood`, `exercise_after_another_example`) e la richiesta al fornitore ora porta lo sforzo di ragionamento configurato per il ruolo (`runTutorAgent`, `packages/llm/src/tutor-agent.ts`). Ripetere `mentat models verify tutor` e leggere `mentat models gate`.
- **Ordine del pool: da rimisurare in produzione.** Sul banco gli esercizi preparati a richiesta scendono da 8 su 15 a 4 su 17 e l'attesa mediana dell'esercizio da 31–53 s a 2,8 s. In produzione, prima della modifica: 16 esercizi proposti dal Tutor su 39 preparati a richiesta, attesa mediana 42 s. Restano a richiesta i secondi esercizi dopo un errore e i primi di un nodo appena aperto.
- **La richiesta promuove l'ultimo posto del pool.** Quando l'esercizio non è pronto, la richiesta dello studente promuove l'ultima preparazione della chiave (12 casi su 15 in produzione), mai la prima. In 3 casi su 21 un altro esercizio dello stesso obiettivo e livello era pronto in media 25 s prima (`lastPreparations`, `packages/db/src/exercise-preparations.ts`). Non modificato: toccare una preparazione in corso ha rischi di concorrenza.
- **Profondità del pool.** In produzione 576 esercizi di studio pronti, 70 mostrati. Ridurre la profondità cambia i costi e la varietà nei ripassi: da decidere con l'autore.
- **Sforzo «high» per il Tutor: non provato.** Con «medium» `gpt-6.3-astra` non usa token di ragionamento nei turni del Tutor (banco: 0 token in 40 turni).
- **Primo richiamo: modifica provata e ritirata, scelta dell'autore.** La maggior parte degli obiettivi appresi non entra nel ripasso (§2.1): in produzione il 17 dicembre hanno una data di ripasso 6 obiettivi appresi su 22. Modifica provata sul banco e poi tolta con un revert (commit `165f8783e`): il primo esercizio di livello 2 di ogni obiettivo chiedeva il richiamo. Guadagno misurato, probabilità condizionata, 3 prove per braccio: gli obiettivi superati al livello 2 o più con una data di ripasso passano da 1 su 8, 0 su 7, 1 su 8 a 6 su 6, 5 su 5, 6 su 6. Costo misurato nelle stesse prove: in 24 azioni il learner apprende 6, 5, 4 obiettivi invece di 8, 6, 7, apre 2 nodi invece di 3 e supera il livello 3 in 9 esercizi su 13 invece di 15 su 16. Causa: con la richiesta il generatore scrive al livello 2 una domanda di richiamo, e il livello 3 diventa il primo problema con i numeri. In produzione gli item `recall` di livello 2 sono superati 5 volte su 11, gli item `none` 16 volte su 21 (conti piccoli, in parte di account di prova). Il banco non misura la memoria a distanza, quindi non dice se il guadagno vale il costo. La revisione del codice ha trovato due difetti nella preferenza della selezione: il filtro del richiamo veniva prima della fascia di difficoltà e prima del filtro degli item già visti. Due strade, da scegliere con l'autore: riapplicare la modifica con i due difetti corretti, oppure lasciare il livello 2 com'è e chiedere il primo richiamo nel ripasso del giorno dopo, con una regola nuova nella specifica.
- **Primo richiamo, seconda prova con i due difetti corretti (18 dicembre).** Tre bracci sullo stesso `main`, 4 prove ciascuno (probabilità condizionata × 3, SQL × 1), regola scritta prima. Obiettivi appresi con una data di ripasso: senza modifica 0 su 6, 0 su 6, 1 su 6, 6 su 6; con la modifica corretta 7 su 7, 4 su 6, 5 su 7, 8 su 8. Obiettivi appresi: 6, 6, 6, 6 contro 7, 6, 7, 8; livello 3 superato 16 su 17 contro 19 su 20: il costo della prima prova non si ripete. Non tenuta per la regola, che chiedeva almeno 0,8 in ogni prova. Causa letta nei dati: il generatore sceglie la fascia «facile» per 32 item `recall` su 36, la selezione comincia dalla fascia intermedia e la preferenza restava nella fascia scelta, quindi il richiamo arrivava per primo solo quando gli item intermedi non erano ancora pronti (22 obiettivi su 26). Una variante con un esercizio di livello 2 in più dopo il richiamo è andata peggio (obiettivi appresi 5, 6, 4, 3).
- **Primo richiamo, terza prova (H9d, 18 dicembre): tenuta, da verificare in produzione.** Decisioni dell'autore: il primo posto del livello 2 si chiede nella fascia intermedia; se nella fascia scelta non c'è un item `recall` mai visto, va bene quello della fascia più vicina; la soglia di 0,8 si conta su tutte le prove insieme. Banco, due bracci, 4 prove ciascuno: obiettivi appresi con una data di ripasso 20 su 21 contro 7 su 23 senza modifica; primo esercizio di livello 2 con richiamo 21 obiettivi su 22 (l'unico mancato: item non ancora pronto). Obiettivi appresi 4, 7, 4, 6 contro 5, 6, 6, 6 (media −0,5, dentro lo scarto); livello 3 superato 13 su 14 contro 15 su 16. Gli item `recall` sono superati al primo tentativo 18 volte su 21. La scelta in un'altra fascia non è mai servita (0 su 30). Dopo il rilascio leggere in produzione la quota di obiettivi appresi con una data di ripasso (il 17 dicembre 6 su 22) e il primo tentativo al livello 2.

## 2. Cosa verificare dopo l'integrazione

### 2.1 Prodotto

- Misurare se chi supera la sola domanda sulle basi riesce poi a studiare l'obiettivo mancato, senza confondere l'orientamento con un risultato di studio.
- Al rientro osservare quante prove pronte entrano nel tempo disponibile dopo il primo giro per concetto. Il piano non aspetta gli esercizi ancora in preparazione.
- Confrontare i dati sul primo richiamo con quelli del 17 dicembre (§1.3). Un obiettivo appreso senza una misura di richiamo non ha ancora una scadenza.
- Dopo un errore in ripasso, verificare se alla domanda «Perché ho sbagliato?» il Tutor fa riferimento alla prova appena valutata. È la verifica riservata all'autore in `decisioni-utente.md` (V05/T21).
- Riprendere con l'autore le osservazioni didattiche del 16 dicembre in `/workspace/headquarters/.artifacts/browser-qa/20261216T0555Z-b2e2c170-cloud/report.md`. In particolare, distinguere un errore di valutazione da un dubbio non chiarito nel feedback (A-01 e A-02). Il caso A-15 sulla differenza tra orientamento e apprendimento è trattato in [Pretest](architecture/pretest.md).

### 2.2 Codice e test

- `E19-policy` e `V14-acceptance` hanno superato insieme la prova su Boat con due worker. Verificare che restino stabili anche nella suite di CI. Il primo aspetta che finisca la preparazione successiva all'esito prima di ritirare gli esercizi. Il secondo aspetta che finiscano le preparazioni prima di confrontare lo storico completo ai due lati del riavvio.
- Su Boat, in avvio concorrente, Next ha letto un manifest JSON incompleto in `setupFsCheck` prima dell'avvio dei test (`R09-pretest`, `I16`). Non escludere questi test dai controlli.

### 2.3 Non provato in produzione

Coperti solo dai test: «Nuova chat»; ritorno a un nodo con il commento differito del Tutor; nodo aperto dal Tutor (`open_node`); controllo «Nodi della chat» a 360 px; D27; D28; la regola delle preparazioni automatiche fallite ([exercises.md](architecture/exercises.md), «Chi ferma una richiesta»); l'ordine del pool con il nodo attivo per primo; la scheda che segue lo spostamento della stessa chat fatto in un'altra scheda; il tempo di una preparazione finito prima della scadenza del lavoro (`preparation_time_exhausted`).

### 2.4 Misure

- Il giudice LLM delle simulazioni non è tarato contro un giudizio umano, e non vede gli esercizi: conta male «richieste soddisfatte» e «domande riproposte».
- Una learner simulata non impara. Correttezza senza aiuto su un item nuovo, transfer e ritenzione vanno misurati con persone reali.
- Il primo richiamo ritardato di un obiettivo appreso non è mai stato osservato (sessioni singole).
- In produzione restano due progetti di simulazione dell'account di prova: `ea9a2b69-5d05-432c-8fcd-88461c390cd1` e `d811199f-6c98-43ad-ab69-140f5e13a6ae`.
- Per misurare il ritmo usare «Ritmo del Tutor» nella diagnostica del tester. La serie massima senza un esercizio valutato non misura la qualità della lezione.
- Sul banco di `LEARNQA` gli obiettivi appresi seguono l'esame del learner simulato solo in parte (correlazione di Spearman 0,68 su 23 prove; una parte del legame è per costruzione, perché il learner simulato prende più note sugli obiettivi che esercita). Un Tutor reso vago fa superare gli esercizi e l'esame quasi come quello normale: gli obiettivi appresi da soli non provano che le spiegazioni funzionano.

## 3. Limiti accettati

Comportamenti noti, lasciati così per scelta. Vanno ripresi solo se danno un problema reale.

- `readEvidenceRows` legge la risposta delle sole prove valutate. Il vincolo del database garantisce che ci sia.
- `exp/tutor-flow` è uno strumento di esperimento che permette di sostituire il prompt (`d7484b926`). Non fa parte del prodotto.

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
- Una risposta libera a una domanda del Tutor conta solo dopo il suo verdetto (`question_outcome`): finché il Tutor non la giudica, la domanda resta aperta e il target dell'`ask` non è coperto. Un `ask` senza testo di domanda non ha verdetto, quindi lo conferma solo una risposta dai controlli espliciti.
- Migrazione `0139_LEARNQA`: i collegamenti risposta–domanda salvati prima restano confermati, anche quando il messaggio collegato era una richiesta d'aiuto.
- Ordine delle osservazioni di memoria: un'evidenza vecchia senza fatto di risposta usa la sequenza di completamento della valutazione; a parità di istante con una risposta più nuova l'ordine resta quello della valutazione.
