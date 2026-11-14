---
title: Contratti transazionali dei lavori valutativi
lastUpdated: 2026-11-20
knowledge:
  - decision
  - observed
---

# Contratti transazionali dei lavori valutativi

Codice: `packages/db/src/assessment.ts` (comandi), `packages/db/src/evaluation-runs.ts` (lato worker), `apps/worker/src/exercise-evaluations.ts` (Reviewer e correzione deterministica), route sotto `apps/web/app/api/projects/[projectId]/{commands,exercises}`.

## Regole

- **Risposta immutabile.** `submit_exercise_answer` salva risposta e fatto di invio una sola volta (trigger SQL sulle colonne). Una ripetizione con altro `commandId` salva solo la propria ricevuta e restituisce lo stesso `workId`/`evaluationRunId`; una risposta diversa è `409 conflict` (`exercise_answer_already_submitted`, `factId` = fatto di invio).
- **Barriera dei metadati.** Il lavoro nasce `blocked`. `close_exercise_difficulty` chiude la difficoltà e porta il lavoro a `accepted` nella stessa transazione; non esiste altra via. «Non lo so» chiude la difficoltà come `skipped/dont_know` e abilita subito il lavoro. Stessa scelta ripetuta = ricevuta, scelta diversa = `409`.
- **Possesso.** Ogni acquisizione (`acquireEvaluationLease`) rinnova `work_items.lease_token`. `commitEvaluation` blocca progetto → lavoro → somministrazione → ciclo e ricontrolla account attivo, lavoro `running`, token, ciclo attivo e `version` della somministrazione: altrimenti scarta il risultato.
- **Un solo commit.** Evidenza (unica per somministrazione, immutabile), ciclo, lavoro, somministrazione e fatto `exercise_evaluation_completed` nascono insieme. Elo/FSRS/permessi sono di E05 e si agganciano qui.
- **Recupero.** L'output grezzo è salvato in `provider_attempts` prima della validazione: una riconsegna con tentativo `received` riprende la validazione senza nuova chiamata (`decideNextInvocation`); un tentativo `sending` al riavvio diventa `uncertain` e consuma il limite del ruolo. I contatori vengono sempre dai tentativi persistiti del ciclo. Un fallimento tecnico chiude il ciclo in `error` senza evidenza né `fail`; `retry_exercise_evaluation` apre un nuovo `evaluationRunId` sullo stesso lavoro e risposta (nessun limite, un solo ciclo attivo) e dopo `evaluated` restituisce l'evidenza esistente.
- **Chiamate esterne fuori dalle transazioni.** Il provider è chiamato solo dal worker, fra due transazioni brevi.
- **Coda.** `queueForWorkType` sceglie la coda; il claim condizionale e l'inserimento del messaggio pg-boss con ID casuale condividono una transazione, così API e dispatcher non accodano due volte e un crash non lascia un claim orfano. All'avvio si recuperano anche i claim orfani creati dalle versioni precedenti.

## Budget per learner

`reserveReviewBudget` prenota secondi sulla riga `learner_review_budgets(account_id, budget_day)` con un UPDATE condizionale dentro la transazione breve del comando. Progetti diversi dello stesso learner si serializzano solo su quella riga; i lavori (chiamate provider) non la tengono mai. Il budget giornaliero viene da `MENTAT_REVIEW_BUDGET_SECONDS` (default 600). Il comando pubblico `reserve_review_budget` è il percorso minimo verificabile; V03 lo sostituirà col piano di Review.

## Vista

`GET /api/projects/{id}/exercises/{exerciseId}` e i fatti `exercise_*` portano la stessa vista per fase (`awaiting_answer`, `difficulty_pending`, `evaluating`, `evaluated`, `error`): soluzione, criteri ed esito compaiono solo in `evaluated`.

## Test

`tests/assessment-commit.test.ts`: API pubblica, Postgres e worker reali, provider HTTP controllato. La somministrazione è una fixture SQL finché E05 non ha il comando di presentazione; crash e secondo worker usano `environment.killWorkers()`/`startWorker()`.
