---
name: verify-notebook-appunti
description: "Verifica con TLA+ le scritture concorrenti di Appunti.md in Mentat. Usala se tocchi save, append, remove, la versione delle fonti del Notebook, il blocco del progetto, i retry o una migrazione che scrive notebook_sources."
---

# Appunti.md: nessuna scrittura su una base superata

**Regola.** Al commit, `save` e `remove` devono agire sulla copia che il client ha indicato; `append` deve partire dalla copia corrente del server.
**Danno.** Una bozza aperta in un’altra scheda potrebbe cancellare un ritaglio già salvato o sostituire un file ricreato.

## Esegui

Dalla radice di Mentat, dopo `pnpm install --frozen-lockfile`. Non serve Java. La CI esegue lo stesso comando a ogni push:

```sh
pnpm verify:models verify-notebook-appunti
```

- `VERIFICA NON CONFERMATA`: almeno un file coperto è cambiato, manca o è stato rinominato. Non è un verdetto sul prodotto.
- `VIOLAZIONE`, con `Invariant NoStaleWrite is violated`: leggi la traccia. Riproduci la sequenza con `MentatClient` e due richieste dello stesso account. Se una lettura, un lock o un commit è impossibile nel codice, correggi il modello e spiega la differenza. Se la sequenza è possibile, segnala il difetto, non cambiare né la regola né il prodotto per farlo passare.
- `NON SCOPERTO`: una variante rotta di `models.json` non viola più la regola. Il modello non protegge più quel controllo.
- Solo l’uscita 0 significa che non ci sono controesempi nel perimetro.

Leggi **ogni risultato** con la skill pstack `/statechart` su `Appunti.tla` e `Appunti.cfg`: mostra il percorso minimo delle violazioni oppure il grafo degli stati. Non sostituisce il controllo delle impronte.

## Cosa copre

`covered.sha256` è l’unico elenco letto dal comando. Controlla anche se sono apparsi altri scrittori di `notebook_sources` o migrazioni su `notebook_revision`.

| Modello | Codice nella revisione confermata |
| --- | --- |
| `Init`, `Refresh` | `packages/db/src/notebook.ts` `readNotebook`, `readNotebookDocument`; `packages/contract/src/notebook.ts` `NotebookChangeSchema`. Il client indica la versione letta, zero solo per creare un file assente. |
| `LockProject`, `Rollback`, `Commit` | `packages/db/src/assessment.ts` `runCommand`, `storeCommand`; `packages/db/src/notebook.ts` `updateNotebook`. Il download di un URL precede il lock e non legge gli Appunti. Il lock `FOR UPDATE` del progetto precede la lettura di Appunti e dura fino a commit o rollback. Il controllo anticipato di un duplicato riguarda soltanto le importazioni. |
| `Save`, `Append`, `Remove` | `packages/db/src/notebook.ts` `applyChange`. Confronto di `expectedVersion`, lettura del testo sotto lock o `DELETE` con id e versione. Un rifiuto non pubblica nulla. |
| `Commit`, `Absent` | `packages/db/src/notebook.ts` `persistDocument` usa `EXCLUDED.version`; `packages/db/migrations/0140_NOTEBOOK_personal_sources.sql` dà un nuovo numero anche dopo cancellazione e impone una sola pagina per progetto. In `0171_N01_notebook_images.sql` il digest non identifica Appunti. Figure e riferimenti sono aggiornati nella transazione della pagina. `reattach` aggiorna solo il segno e non può sostituire il file. |
| Stato invariato | `applyChange`, `bookmark` e `NotebookChangeSchema`. Per un segnalibro la query riusa solo `format='link'`; altrimenti `persistDocument` riceve un id fresco e il formato `link`. La sequenza può avanzare, ma né il contenuto né la versione degli Appunti cambiano. Gli altri dati del segnalibro non sono verificati. |
| Stato invariato | `packages/db/src/assessment.ts`: la previsione facoltativa è scritta con la risposta di un esercizio in `recordExerciseAnswer`; non cambia il lock di `runCommand`, la lettura o la versione degli Appunti. |
| Stato invariato | `packages/db/src/notebook.ts` `applyChange`: `editNote` confronta il testo della nota e scrive solo `notebook_marks` e stacca i rinvii del Tutor alla nota precedente, non gli Appunti. |
| Stato invariato | `packages/db/src/notebook.ts` `readNotebook` e `packages/contract/src/notebook.ts` `link`: il campo `explanation` marca in lettura i rimandi di Teach Back. Nessuna scrittura degli Appunti lo usa. |
| Stato invariato | `packages/db/src/notebook.ts` `searchNotebook` legge anche il formato, per distinguere un collegamento salvato da una pagina letta. La lezione sui brani usa `notebookQuote` e `packages/db/src/notebook-lesson.ts`, in sola lettura sulle fonti. |
| `Append` | «Salva un esempio» del laboratorio invia un normale `append`. |
| Fuori dal modello | `apps/web/src/lib/adopt-path.ts` `insertNotebookCopy` scrive in un progetto creato nella stessa transazione; `packages/db/src/deletion-register.ts` `applyDeletionRegister` cancella in un database ripristinato che nessuno usa ancora. Nessuna scheda è aperta su quelle copie. |

Due schede dello stesso titolare, un progetto attivo, file inizialmente presente oppure assente. Il controllo esplora tutti gli ordini fino a **tre commit riusciti** complessivi, sufficienti anche per rimozione, ricreazione e salvataggio tardivo. Una lettura può vedere la versione precedente durante una transazione. Lo stato iniziale rappresenta entrambe le letture; le schede possono conservare quel dato oppure rileggerlo. Un comando per volta per scheda. `Generation` è l’identità logica dell’ultima scrittura, indipendente dal campo `version` confrontato dal prodotto; zero indica assenza. `pending.basis` registra su quale copia si basa il comando. `stale` ricorda una sostituzione di una generazione diversa.

PostgreSQL in READ COMMITTED, id freschi, sequenza senza riuso: i salti numerici non contano. Le scritture non confermate non sono visibili, quindi restano in `pending` fino al commit. Rifiuti, errori e replay della stessa ricevuta senza mutazione equivalgono a rollback o nessun cambiamento. Non si dimostrano l’idempotenza del trasporto, il contenuto Markdown, il comportamento dell’editor, la conservazione di bozze locali, la cancellazione dell’intero progetto, il progresso o più di tre commit.

La versione elencata dal Notebook può essere più recente della copia visibile. `NoStaleWrite` non basta a dimostrare che la persona abbia visto ciò che sta per eliminare. `notebook-page.tsx` usa identità e versione lette, poi `Remove` le ricontrolla alla scrittura. Il formato delle didascalie cambia la costruzione del Markdown nell’append, non la lettura sotto lock o la versione attesa. Verifica separatamente le due schede e il recupero della bozza in `tests/e2e/N05.spec.ts`, il riordino delle immagini in `tests/NOTEBOOK.test.ts` e il file esportato in `tests/F22-export.test.ts`.

La correttezza della posizione di note e citazioni è una proprietà distinta: `NoStaleWrite` riguarda il file, non la scelta del passaggio. Per i casi di segni ripetuti, aggiunta in coda, ricollegamento e concorrenza esegui le prove N02 in `tests/NOTEBOOK.test.ts` e `tests/T03-tutor-reads.test.ts`.

La verifica dei rinvii del Tutor e la provenienza delle note sono distinte da `NoStaleWrite`. In `packages/db/migrations/0172_N06_notebook_reads.sql` cambia l’unicità di `notebook_links`, che riceve anche i ritagli di `Append`. La migrazione non scrive `notebook_sources` e non cambia la sequenza. `saveNotebookReads` registra solo riferimenti e `editNote` può staccarne il segno senza sostituire la pagina. La cancellazione della fonte elimina i suoi riferimenti in cascata. Verifica la distinzione tra lettura e ritaglio, le note sovrapposte e gli invii fra progetti in `tests/T03-tutor-reads.test.ts` e `tests/e2e/N06.spec.ts`.


## Se cambia il codice

1. Confronta i file indicati dalla verifica con il commit di riferimento, inclusi spostamenti, nuovi chiamanti e nuovi percorsi SQL. Per modifiche accumulate usa `/maintain-formal-verification-skill`.
2. Aggiorna azioni, confini delle transazioni e copertura **dal codice**. Non ridurre i limiti e non allentare `NoStaleWrite` per ottenere un verde. Prova il modello candidato con `/statechart` prima della riconferma.
3. Controprova in una copia eliminabile. Togli da `applyChange` il rifiuto di `save` con versione diversa. Il comando deve prima rifiutare `notebook.ts`. Nella sola copia, dopo avere confrontato il cambiamento, togli anche il confronto di versione da `Save`, non da `Remove`. Ripeti la procedura di conferma della copia. Il controllo deve trovare `NoStaleWrite`: si apre una copia, si aggiunge un ritaglio, arriva la vecchia bozza e ne prende il posto. Sul prodotto di prova esegui anche `pnpm exec vitest run tests/NOTEBOOK.test.ts --project integration --maxWorkers=2 -t 'non crea gli Appunti|il primo ritaglio prevale'`: deve mancare il 409 sia per una versione positiva superata sia per la creazione vuota con versione zero. Scarta la copia.
4. Solo dopo il confronto di **ogni** modifica con il modello porta il commit di riferimento al codice controllato. Come ultimo atto di riconferma, adegua i percorsi se necessario e rigenera le impronte dalla radice con il comando sotto. Non farlo solo per sbloccare un controllo. Un file nuovo va aggiunto alla copertura, non ignorato.

```sh
pnpm verify:models --confirm verify-notebook-appunti
```

Ripeti la verifica del codice integro. Un commento, una rinomina o la rimozione di un file coperto devono invece fermarla prima del modello e indicare il percorso.
