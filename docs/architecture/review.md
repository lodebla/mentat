# Review (V03)

**Piano.** Ogni learner ha un piano del giorno, unico per tutti i progetti (`review_plans`, `reviews`; `packages/db/src/review-plan.ts`).
- Il piano è pigro: `GET /api/review-plan`, `set_review_duration` e `start_review` lo ricalcolano dai fatti correnti, sotto l'advisory lock `review-plan:<account>`.
- Il calcolo è puro (`composeReviewPlan` in `packages/engine/src/review-plan.ts`). L'ordine è quello di Fondamenta: prima le riconferme, poi il ritardo relativo decrescente, poi `targetId`. Le proposte sono raggruppate per progetto e restano entro `budget − già prenotato`.
- Una versione nuova nasce solo se cambiano giorno, budget, fuso o proposte. Il bisogno reale (`need`) viene salvato con ogni versione per le metriche, ma resta fuori dall'impronta e dalla vista.
- Una versione nuova sostituisce (`superseded`) solo le proposte non iniziate del giorno. Le righe dei giorni precedenti non vengono mai toccate.

**Sessione di review.** Una review avviata è una `learning_sessions` con `kind = 'review'` (`packages/db/src/review-sessions.ts`).
- `start_review` fa lo scambio atomico di sessione. Un esercizio aperto si lascia solo con `dontKnowExerciseId` («Non lo so»).
- L'avvio rivendica la proposta con `UPDATE … WHERE status = 'proposed'`; se la proposta è già superata risponde `409 stale`. Poi prenota la stima con `reserveReviewSeconds` (F14) e somministra il primo item pianificato che Exercises serve subito entro il tempo residuo. In review non si attende mai una preparazione.
- `next_review` passa all'item successivo. La review si chiude a fine piano (`plan_completed`) o quando nessun item idoneo entra nel tempo (`no_item_fits`).
- Il `node_id` della sessione segue il concetto corrente.
- Gli stati degli item (`current`, `evaluating`, `verified`, `not_measured`, `pending`, `not_done`) si calcolano in lettura dalle somministrazioni della sessione.
- Fatti emessi: `review_started`, `review_advanced`, `review_completed`. Lo snapshot espone `review`.

**Interfaccia.** `apps/web/app/review-session.tsx` mostra:
- prima dell'avvio: «Inizia la review · circa N min»;
- durante la review: «Review · N di M · circa X min» (X = stima degli item ancora da fare), la mappa ridotta con il concetto corrente, l'esercizio corrente e «Prossimo ripasso»;
- alla fine: «Review di oggi fatte», con gli obiettivi verificati, non misurati e non fatti, in parole;
- in ogni momento della review: «Riprendi la sessione su X».

**Cancellazione mirata.**
- La sessione cancellata porta con sé la sua review e i fatti `review_*`. Le review che offrivano di riprenderla perdono `resumeSession`.
- Il progetto cancellato esce dal `need` di ogni versione del piano.
