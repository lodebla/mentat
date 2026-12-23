# Mentat — istruzioni per gli agenti

Mentat è un prodotto per studiare, solo in italiano: Tutor in chat, esercizi, pretest, mappa di nodi con i loro target.

## Da leggere

- `docs/README.md`: indice della documentazione.
- `docs/development.md`: comandi, seam di test, procedure.
- `docs/architecture/<area>.md`: come funziona un'area oggi (una frase per riga).
- `docs/open-points.md`: punti aperti e limiti accettati.
- Specifiche: `learning-harness-mvp-spec.md` (solo le sezioni citate dall'incarico). Le spec di area e le decisioni dell'autore sono appunti privati, fuori da questo repository: sulla macchina di sviluppo stanno in `.scratch/mentat-<area>/spec.md` e `.scratch/mentat-<area>/issues/` (cartella ignorata da git).
- Sulla macchina di sviluppo dell'owner, anche `/workspace/mentat-shared/CONVENTIONS.md`: dove girano i comandi (mai quelli pesanti in locale), flusso di un nodo, produzione.

## Controlli

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm sql:check
pnpm test --project unit
pnpm exec vitest run <file>… --project integration --maxWorkers=2
pnpm -s test:e2e <nome del file spec>
```

- I test di integrazione ed e2e si eseguono per file: quelli del lavoro e dei moduli toccati. La suite intera la esegue la CI a ogni push, su ogni ramo: dopo il push leggi il suo esito (`gh run watch`).
- Servono Node 24 o più recente, Postgres 17 e `MENTAT_TEST_DATABASE_URL` (URL amministrativa). Su una macchina cloud vuota: `bash scripts/cloud-setup.sh` prepara tutto in circa un minuto; `bash scripts/cloud-setup.sh --start` riavvia solo Postgres. L'ultima riga che lo script stampa dice che cosa manca su quella macchina e che cosa impostare in ogni shell nuova.
- Salva l'output intero di un test su file e filtralo dopo: un rosso intermittente senza messaggio non si può indagare.

## Regole del codice e dei test

- **Per intero:** tutti i criteri dell'incarico, senza stub, TODO, mock nel prodotto o API di test. Riusa i modelli già presenti. Non toccare codice estraneo all'incarico.
- **Test:** comportamento osservabile ai seam (Engine, API pubblica, browser, CLI), deterministico, isolato, tempo iniettato. Niente test di cablaggio, del testo dei prompt, di tabelle o di gestori interni. Nessun timeout alzato, nessun retry. Un test nuovo deve fallire sul codice di prima.
- **Test del browser:** non aspettare nel DOM il risultato di un lavoro del worker. Aspetta prima il fatto lato server (snapshot via API con `expect.poll`), poi controlla il DOM. Un file `tests/e2e/<ID>-<slug>.spec.ts` per lavoro, autosufficiente.
- **Database di test:** ogni processo crea un database dal nome unico e lo elimina alla fine. Mai il database `postgres`, mai nomi o porte fissi.
- **Tempo:** il lint vieta `Date.now()` e `new Date()` senza argomenti.
- **Testo del prodotto:** solo italiano.
- **Prompt con impronta:** `tests/T25-prompt-revision-hashes.test.ts` lega ogni revisione dei prompt all'impronta di ciò che il modello legge. L'impronta di una revisione rilasciata non cambia mai: chi tocca quei file aggiunge una revisione nuova in `packages/llm/src/prompt-revisions.ts` e la sua riga nel test. Vedi `docs/development.md`, «Revisioni di prompt e regole».
- **Migrazioni:** file `NNNN_<ID>_<slug>.sql` con il numero successivo all'ultimo di `main`. Mai modificare una migrazione già in `main`. Un backfill dichiara quali righe esistenti cambia.
- **Corpus storico dei fatti:** chi cambia `packages/contract/src` (forma di un fatto di progetto) riesegue `pnpm exec tsx packages/contract/scripts/history-corpus.ts <ramo>` e fa commit del nuovo `tests/fixtures/history-corpus/NNN-<chiave8>.json`. Le epoche esistenti non cambiano; se rigeneri nello stesso lavoro, cancella l'epoca intermedia. Un fatto salvato che il contratto nuovo non legge si corregge con una normalizzazione in lettura (`apps/web/src/lib/project-events.ts`), mai con un 503.
- **Cancellazione mirata:** chi introduce una tabella, una proiezione o un evento che conserva evidenze, messaggi o contenuti del learner estende nello stesso lavoro `targeted-erasure.ts` e lo copre con un test.
- **Dopo un merge di `main`:** cerca import doppi e marcatori di conflitto. In `packages/testing/src/index.ts` deve esserci una sola firma `restart(options?: {...})`: git fonde le dichiarazioni sovrapposte senza conflitto e lascia il file rotto. Riesegui il typecheck.
- **Documentazione:** un lavoro che cambia un comportamento aggiorna la pagina di `docs/architecture/` dell'area e la specifica che lo descrive. In un file `issues/` non si riscrive la decisione: si aggiunge sotto una nota `> Aggiornamento AAAA-MM-GG: …`. Un punto aperto nuovo va in `docs/open-points.md`.

## Rami e commit

- Un lavoro sta sul ramo `node/<ID>`, nato da `main`. Commit piccoli, messaggio `<ID>: …`.
- Consegna: includi l'ultimo `main`, lascia l'albero pulito e riporta i comandi e i codici di uscita. Prima del fast-forward servono revisione, gate e CI completa verdi sul commit da integrare.
- Mai `git stash`. Gli agenti pubblicano solo il ramo assegnato, mai `main`. L'orchestratore pubblica `main` e avvia il rilascio automatico dopo il merge.
- Il repository è pubblico senza licenza esplicita: tutti i diritti sono riservati. Niente DCO. Per ora si accettano solo segnalazioni, non contributi di codice esterni.
