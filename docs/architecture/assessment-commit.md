---
title: Contratti transazionali dei lavori valutativi
lastUpdated: 2026-12-28
knowledge:
  - decision
  - observed
---

# Contratti transazionali dei lavori valutativi

Codice: `packages/db/src/assessment.ts` (comandi), `packages/db/src/evaluation-runs.ts` (lato worker), `apps/worker/src/exercise-evaluations.ts` (Reviewer e correzione deterministica), route sotto `apps/web/app/api/projects/[projectId]/{commands,exercises}`.

## Regole

- **Risposta immutabile.**
  `submit_exercise_answer` salva risposta e fatto di invio una sola volta (trigger SQL sulle colonne).
  Una ripetizione con altro `commandId` salva solo la propria ricevuta e restituisce lo stesso `workId`/`evaluationRunId`; una risposta o stima diversa, anche rimossa, è `409 conflict` (`exercise_answer_already_submitted`, `factId` = fatto di invio).
- **Barriera dei metadati.**
  La web app invia `scorePredictions: true` alla creazione, anche per «Impara Mentat». Un client SDK può fare la stessa scelta. Senza questa opzione le nuove prove chiedono solo la difficoltà. Vale anche per i progetti già presenti all’aggiornamento. Ripetere il comando di creazione non cambia la scelta.

  Nei progetti con stime, `selfAssessment` identifica la domanda assegnata dalla presentazione fino al risultato e nell’archivio scaricato. Senza l’opzione, il normale percorso risposta e difficoltà omette `selfAssessment` e la stima non richiesta dalla vista. Un client A04 può leggere quel percorso. Per i progetti con stime, i nuovi motivi di chiusura e il riepilogo personale serve un client aggiornato.

  - `confidence` accetta un intero da 0 a 100, `cannot_say` se la stima è incerta o `skip` se la persona la salta. Se il client non ha chiesto la stima omette il campo. Mentat registra `not_asked`, senza inventare un salto. In tutti questi casi il lavoro nasce `accepted` e la difficoltà è `skipped/not_asked`.
  - `difficulty` rifiuta una stima con `400`, senza consumare la risposta. Dopo la consegna il lavoro è `blocked`. `close_exercise_difficulty` lo porta ad `accepted` insieme alla scelta. «Non so dirlo» e «Salta» hanno motivi distinti. La stessa scelta restituisce la ricevuta, una diversa dà `409`.
  - «Non lo so» non ammette alcuna stima. Chiude la difficoltà come `skipped/dont_know` e abilita subito il lavoro.

  Una prova A04 ancora aperta e senza asse accetta il vecchio comando. Se contiene la stima non si chiede la difficoltà. Le probabilità A04 restano leggibili ma non entrano nella media dei punteggi previsti. Le prove storiche senza numero non dichiarano un motivo retroattivo. Se era presente una stima e la difficoltà era ancora in attesa, la migrazione chiude la difficoltà come `skipped/superseded` e libera lo stesso lavoro. `reportedAt` indica quando lo ha fatto il sistema, non un gesto della persona. Se entrambi i giudizi erano già chiusi, restano quelli originali.
- **Possesso.**
  Ogni acquisizione (`acquireEvaluationLease`) rinnova `work_items.lease_token`.
  `commitEvaluation` blocca progetto → lavoro → somministrazione → ciclo e ricontrolla account attivo, lavoro `running`, token, ciclo attivo e `version` della somministrazione: altrimenti scarta il risultato.
- **Un solo commit.**
  Evidenza (unica per somministrazione, immutabile), richiamo/rating/versioni, aggiornamento Elo osservativo, replay FSRS V01, concessioni e cache, ciclo, lavoro, somministrazione e fatto `exercise_evaluation_completed` nascono insieme.
  `memory_snapshots` conserva evento/sequenza, revisione, stato e policy completa; nessun lavoro successivo aggiorna la memoria.
- **Recupero.**
  L'output grezzo è salvato in `provider_attempts` prima della validazione: una riconsegna con tentativo `received` riprende la validazione senza nuova chiamata (`decideNextInvocation`); un tentativo `sending` al riavvio diventa `uncertain` e consuma il limite del ruolo.
  I contatori vengono sempre dai tentativi persistiti del ciclo.
  Un fallimento tecnico chiude il ciclo in `error` senza evidenza né `fail`; `retry_exercise_evaluation` apre un nuovo `evaluationRunId` sullo stesso lavoro e risposta (nessun limite, un solo ciclo attivo) e dopo `evaluated` restituisce l'evidenza esistente.
- **Chiamate esterne fuori dalle transazioni.**
  Il provider è chiamato solo dal worker, fra due transazioni brevi.
- **Fissata alla copia (G19).**
  La somministrazione conserva item, estratti, `snapshot_id`, revisione ed enunciato del target mostrati al learner; la valutazione legge solo quelli, mai il pool o la copia corrente.
  Un «Aggiorna» (G17) non tocca le somministrazioni aperte: risposta e valutazione, anche tardive, restano sulla copia mostrata e l'evidenza ne porta `snapshotId` e revisione.
  Il commit di valutazione e l'installazione della copia si serializzano sul lock del progetto; in entrambi gli ordini l'evidenza sulla revisione superata resta storica (niente supporto corrente, niente Elo) e non soddisfa la riconferma richiesta sulla revisione nuova.
- **Coda.**
  `queueForWorkType` sceglie la coda; il claim condizionale e l'inserimento del messaggio pg-boss con ID casuale condividono una transazione, così API e dispatcher non accodano due volte e un crash non lascia un claim orfano.
  All'avvio si recuperano anche i claim orfani creati dalle versioni precedenti.

## Budget per learner

`reserveReviewSeconds` prenota secondi sulla riga `learner_review_budgets(account_id, budget_day)` con un UPDATE condizionale dentro la transazione breve del comando.
Progetti diversi dello stesso learner si serializzano solo su quella riga; i lavori (chiamate provider) non la tengono mai.
Il budget giornaliero è la durata preferita del learner (`set_review_duration`) o, in sua assenza, `MENTAT_REVIEW_BUDGET_SECONDS` (default 600), letta da `reviewPlanSettings()` (`packages/instance/src/review-settings.ts`) sia dal web sia dal worker, che distribuisce le review residue di un rientro (V09): va impostata uguale in entrambi i container.
La usano `start_review` (V03, vedi `review.md`) e il comando pubblico `reserve_review_budget`, che resta come percorso minimo verificabile.

## Vista

`GET /api/projects/{id}/exercises/{exerciseId}` e i fatti `exercise_*` portano la stessa vista per fase (`awaiting_answer`, `difficulty_pending`, `evaluating`, `evaluated`, `error`): soluzione, criteri ed esito compaiono solo in `evaluated`.

`administer_exercise` usa solo versioni ammesse del pool, rimescola le opzioni e fissa la previsione Elo prima della risposta.
L'item ordinario è una lista consentita di campi, senza soluzioni o criteri.
POST conserva la ricevuta; snapshot e SSE confermati sono le fonti dello stato.
Il fatto di valutazione include anche la proiezione storica di apprendimento, mentre Elo e la configurazione interna dello scheduler non entrano nelle API ordinarie.

Il registro del Tutor espone `exercise` come azione finale con il solo target: il livello lo sceglie il codice ([livello di un esercizio di studio](exercises.md#difficoltà-produttiva-e03)).
Il turno conferma il proprio messaggio e richiama la stessa somministrazione nella transazione già serializzata sul progetto: un arresto non lascia un'azione confermata senza item, e non si inventa un esercizio fuori dal pool.

Il pannello sostituisce il composer e conserva la chat.
Una sola domanda facoltativa precede l’esito. Il server rifiuta aiuti del Tutor finché la prova è aperta.
La cancellazione mirata rimuove istantanee e copie col supporto cancellato, ricalcola la memoria dalle osservazioni superstiti e conserva le concessioni con il supporto annotato.

## Test

`tests/assessment-commit.test.ts` copre i contratti transazionali e il recupero; `tests/E05-acceptance.test.ts` usa il pool e verifica POST/SSE/snapshot e cancellazione.
`tests/e2e/E05-closed-exercise.spec.ts` percorre il pannello con Postgres, worker e provider HTTP controllato.
Crash e secondo worker usano `environment.killWorkers()`/`startWorker()`.
