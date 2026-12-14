'use client';

import { useState } from 'react';
import { PROVIDER_ROLE_NAMES, type ProjectSnapshot } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';

/** The worker's preparation failure codes, said in words. A held item carries a written explanation, shown as written; a failed one
 * with any other reason carries the provider's own error text, which is replaced by what the learner can do. */
const FAILURE_TEXT: Readonly<Record<string, string>> = {
  independent_models_required: `${PROVIDER_ROLE_NAMES.exercise_generator} e ${PROVIDER_ROLE_NAMES.solver} devono usare due modelli diversi: chiedi all’amministratore di configurarli in Amministrazione › Modelli.`,
  misconfigured: 'La configurazione del modello per gli esercizi non è valida: chiedi all’amministratore di controllarla.',
  work_superseded: 'Una preparazione più recente ha sostituito questa.',
  invalid_draft: 'La bozza dell’esercizio non ha superato i controlli.',
  invalid_solver_feedback: `La verifica del ${PROVIDER_ROLE_NAMES.solver} non era valida.`,
  invalid_decision: 'La decisione finale sull’esercizio non era valida.',
  invalid_final_item: 'L’esercizio finale non ha superato i controlli.',
  duplicate_item_id: 'L’esercizio generato ripeteva uno già presente nel progetto: preparane un altro.',
  roadmap_changed: 'La roadmap è cambiata durante la preparazione: preparane un altro.',
  source_archived: 'Il materiale usato dall’esercizio è stato archiviato: preparane un altro.',
  target_under_review: 'Questo obiettivo è in revisione: per ora non si preparano altri esercizi.',
  preparation_time_exhausted: 'La preparazione è rimasta in coda troppo a lungo: preparane un altro.',
};

type Preparation = NonNullable<ProjectSnapshot['exercisePreparations']>[number];

/**
 * The preparation that stops a learner's request on a target at a level, as the server decides it (`snapshot.preparationStops`): the panels
 * say «Verifica non disponibile» with «Prepara un nuovo esercizio» only then. Absent: a request starts or joins a preparation.
 */
export function preparationStop(snapshot: ProjectSnapshot, targetId: string, level: 1 | 2 | 3): Preparation | undefined {
  const stop = snapshot.preparationStops?.find((entry) => entry.targetId === targetId && entry.level === level);
  return stop && snapshot.exercisePreparations?.find((entry) => entry.workId === stop.workId);
}

export function ExercisePreparationStatus({ snapshot, targetId, level, client, onReload }: {
  snapshot: ProjectSnapshot; targetId: string; level: 1 | 2 | 3; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const stop = preparationStop(snapshot, targetId, level);
  // Study readiness: a pretest probe is prepared for the pretest only.
  const pending = !stop && (snapshot.exercisePreparations ?? []).some((entry) => !entry.purpose && entry.targetId === targetId && entry.level === level && entry.status === 'pending');
  if (!stop && !pending) return null;
  return <div className="exercise-preparation" data-state={stop ? 'unavailable' : 'pending'} aria-label={`Preparazione esercizio livello ${level}`}>
    <p role="status">{stop ? 'Verifica non disponibile. Puoi continuare con la chat.' : 'Preparazione della verifica in corso. Puoi continuare con la chat.'}</p>
    {stop && <><p className="exercise-preparation-failure">{!stop.failure ? 'L’esercizio è rimasto fuori dal pool dopo la validazione.'
      : FAILURE_TEXT[stop.failure] ?? (stop.status === 'hold' ? stop.failure : 'Il servizio del modello non ha completato la risposta. Di solito è un problema temporaneo: prepara un nuovo esercizio.')}</p><button type="button" className="small" data-testid={`exercise-prepare-${snapshot.projectId}-${targetId}-${level}`} disabled={busy} aria-busy={busy} onClick={() => {
      setBusy(true); setMessage('');
      void client.prepareExercise(snapshot.projectId, { commandId: newCommandId(), targetId, level })
        .then(() => client.getProject(snapshot.projectId)).then(onReload)
        .catch(() => setMessage('Preparazione non accettata. Riprova.'))
        .finally(() => setBusy(false));
    }}>{busy ? 'Richiesta in corso…' : 'Prepara un nuovo esercizio'}</button></>}
    <p role="status">{message}</p>
  </div>;
}
