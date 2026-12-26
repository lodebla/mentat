---
name: verify-notebook-appunti
description: "Verifica con TLA+ le scritture concorrenti di Appunti.md in Mentat. Usala se tocchi save, append, remove, la versione delle fonti del Notebook, il blocco del progetto, i retry o una migrazione che scrive notebook_sources."
---

# Appunti.md: nessuna scrittura su una base superata

**Regola.** Al commit, `save` e `remove` devono agire sulla copia che il client ha indicato; `append` deve partire dalla copia corrente del server.
**Danno.** Una bozza aperta in un’altra scheda potrebbe cancellare un ritaglio già salvato o sostituire un file ricreato.

## Esegui

Dalla radice di Mentat, anche senza Git, con Bash, GNU coreutils, curl e Java 11 o superiore:

```sh
bash .agents/skills/verify-notebook-appunti/check.sh
```

Il primo avvio scarica `tla2tools` 1.7.4 e ne verifica SHA-256. Per lavorare offline imposta `TLA2TOOLS` al percorso assoluto dello stesso JAR e, se necessario, `JAVA` all’eseguibile. Sulla macchina di sviluppo esegui il comando tramite il wrapper `rx` del progetto.

- `VERIFICA NON CONFERMATA`, uscita 2: almeno un file è cambiato, manca o è stato rinominato. Non è un verdetto sul prodotto. Non dichiarare verde un lancio diretto di TLC.
- `Invariant NoStaleWrite is violated`: leggi la traccia. Riproduci la sequenza con `MentatClient` e due richieste dello stesso account. Se una lettura, un lock o un commit è impossibile nel codice, correggi il modello e spiega la differenza. Se la sequenza è possibile, segnala il difetto, non cambiare né la regola né il prodotto per farlo passare.
- Solo uscita 0 con esplorazione completa significa che non ci sono controesempi nel perimetro. Download, runtime, impronta JAR o sintassi falliti non danno alcuna prova.

Leggi **ogni risultato TLC** con la skill pstack `/statechart` su `Appunti.tla` e `Appunti.cfg`: mostra il percorso minimo delle violazioni oppure il grafo degli stati. Non sostituisce il controllo delle impronte.

## Cosa copre

Ultimo confronto con il codice: `42f115a93827e9a0e3de7389f713ad06a2f7f567`. `covered.sha256` è l’unico elenco letto dal comando. Controlla anche se sono apparsi altri scrittori di `notebook_sources` o migrazioni su `notebook_revision`.

| Modello | Codice nella revisione confermata |
| --- | --- |
| `Init`, `Refresh` | `packages/db/src/notebook.ts` `readNotebook` e `readNotebookDocument` (18–45), `packages/contract/src/notebook.ts` `NotebookChangeSchema` (63–72). Il client indica la versione letta, zero solo per creare un file assente. |
| `LockProject`, `Rollback`, `Commit` | `packages/db/src/assessment.ts` `runCommand` (71–163), `storeCommand` (165–172); `packages/db/src/notebook.ts` `updateNotebook` (219–243). Il download di un URL precede il lock e non legge gli Appunti. Il lock `FOR UPDATE` del progetto precede la lettura e dura fino a commit o rollback. |
| `Save`, `Append`, `Remove` | `packages/db/src/notebook.ts` `applyChange` (134–166, 206–216). Confronto di `expectedVersion`, lettura del testo sotto lock o `DELETE` con id e versione. Un rifiuto non pubblica nulla. |
| `Commit`, `Absent` | `packages/db/src/notebook.ts` `persistDocument` (71–98) usa `EXCLUDED.version`; `packages/db/migrations/0140_NOTEBOOK_personal_sources.sql` (3–16) dà un nuovo numero anche dopo cancellazione e impone una sola pagina per progetto. |
| Stato invariato | `applyChange` (117–133), `bookmark` e `NotebookChangeSchema` (65). Per un segnalibro la query riusa solo `format='link'`; altrimenti `persistDocument` riceve un id fresco e il formato `link`. La sequenza può avanzare, ma né il contenuto né la versione degli Appunti cambiano. Gli altri dati del segnalibro non sono verificati. |
| Stato invariato | `packages/db/src/assessment.ts`: la previsione facoltativa è scritta con la risposta di un esercizio in `recordExerciseAnswer`; non cambia il lock di `runCommand`, la lettura o la versione degli Appunti. |
| Stato invariato | `packages/db/src/notebook.ts` `applyChange`: `editNote` confronta il testo della nota e scrive solo `notebook_marks`, non gli Appunti. |
| Fuori dal modello | `apps/web/src/lib/adopt-path.ts` `insertNotebookCopy` scrive in un progetto creato nella stessa transazione; `packages/db/src/deletion-register.ts` `applyDeletionRegister` cancella in un database ripristinato che nessuno usa ancora. Nessuna scheda è aperta su quelle copie. |

Due schede dello stesso titolare, un progetto attivo, file inizialmente presente oppure assente. TLC esplora tutti gli ordini fino a **tre commit riusciti** complessivi, sufficienti anche per rimozione, ricreazione e salvataggio tardivo. Una lettura può vedere la versione precedente durante una transazione. Lo stato iniziale rappresenta entrambe le letture; le schede possono conservare quel dato oppure rileggerlo. Un comando per volta per scheda. `Generation` è l’identità logica dell’ultima scrittura, indipendente dal campo `version` confrontato dal prodotto; zero indica assenza. `pending.basis` registra su quale copia si basa il comando. `stale` ricorda una sostituzione di una generazione diversa.

PostgreSQL in READ COMMITTED, id freschi, sequenza senza riuso: i salti numerici non contano. Le scritture non confermate non sono visibili, quindi restano in `pending` fino al commit. Rifiuti, errori e replay della stessa ricevuta senza mutazione equivalgono a rollback o nessun cambiamento. Non si dimostrano l’idempotenza del trasporto, il contenuto Markdown, il comportamento dell’editor, la conservazione di bozze locali, la cancellazione dell’intero progetto, il progresso o più di tre commit.

## Se cambia il codice

1. Confronta i file indicati dalla verifica con il commit di riferimento, inclusi spostamenti, nuovi chiamanti e nuovi percorsi SQL. Per modifiche accumulate usa `/maintain-formal-verification-skill`.
2. Aggiorna azioni, confini delle transazioni e copertura **dal codice**. Non ridurre i limiti e non allentare `NoStaleWrite` per ottenere un verde. Prova il modello candidato con `/statechart` prima della riconferma.
3. Controprova in una copia eliminabile. Togli da `applyChange` il rifiuto di `save` con versione diversa. Il comando deve prima rifiutare `notebook.ts`. Nella sola copia, dopo avere confrontato il cambiamento, togli anche il confronto di versione da `Save`, non da `Remove`. Ripeti la procedura di conferma della copia. TLC deve trovare `NoStaleWrite`: si apre una copia, si aggiunge un ritaglio, arriva la vecchia bozza e ne prende il posto. Sul prodotto di prova esegui anche `pnpm exec vitest run tests/NOTEBOOK.test.ts --project integration --maxWorkers=2 -t 'non crea gli Appunti'`: deve mancare il 409 atteso. Scarta la copia.
4. Solo dopo il confronto di **ogni** modifica con il modello porta il commit di riferimento al codice controllato. Come ultimo atto di riconferma, adegua i percorsi se necessario e rigenera le impronte dalla radice con i comandi sotto. Non farlo solo per sbloccare un controllo. Un file nuovo va aggiunto alla copertura, non ignorato.

```sh
d=.agents/skills/verify-notebook-appunti
awk '{print $2}' "$d/covered.sha256" | xargs sha256sum > "$d/covered.sha256.new" && mv "$d/covered.sha256.new" "$d/covered.sha256"
bash "$d/check.sh"
```

Ripeti la verifica del codice integro. Un commento, una rinomina o la rimozione di un file coperto devono invece fermarla prima di TLC e indicare il percorso.
