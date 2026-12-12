'use client';

import { useState } from 'react';
import { PROVIDER_ROLE_NAMES, type ProjectSnapshot } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';
import { stoppingPreparation } from './preparation-stop';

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
};

export function ExercisePreparationStatus({ snapshot, targetId, level, client, onReload }: {
  snapshot: ProjectSnapshot; targetId: string; level: 1 | 2 | 3; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  // Study readiness: a pretest probe is prepared for the pretest only.
  const preparations = (snapshot.exercisePreparations ?? []).filter((entry) => !entry.purpose && entry.targetId === targetId && entry.level === level);
  const latest = stoppingPreparation(preparations);
  if (!latest) return null;
  const pending = preparations.some((entry) => entry.status === 'pending');
  const unavailable = !pending && (latest.status === 'failed' || latest.status === 'hold');
  if (!pending && !unavailable) return null;
  return <div className="exercise-preparation" data-state={pending ? 'pending' : 'unavailable'} aria-label={`Preparazione esercizio livello ${level}`}>
    <p role="status">{pending ? 'Preparazione della verifica in corso. Puoi continuare con la chat.' : 'Verifica non disponibile. Puoi continuare con la chat.'}</p>
    {unavailable && <><p className="exercise-preparation-failure">{!latest.failure ? 'L’esercizio è rimasto fuori dal pool dopo la validazione.'
      : FAILURE_TEXT[latest.failure] ?? (latest.status === 'hold' ? latest.failure : 'Il servizio del modello non ha completato la risposta. Di solito è un problema temporaneo: prepara un nuovo esercizio.')}</p><button type="button" className="small" data-testid={`exercise-prepare-${snapshot.projectId}-${targetId}-${level}`} disabled={busy} aria-busy={busy} onClick={() => {
      setBusy(true); setMessage('');
      void client.prepareExercise(snapshot.projectId, { commandId: newCommandId(), targetId, level })
        .then(() => client.getProject(snapshot.projectId)).then(onReload)
        .catch(() => setMessage('Preparazione non accettata. Riprova.'))
        .finally(() => setBusy(false));
    }}>{busy ? 'Richiesta in corso…' : 'Prepara un nuovo esercizio'}</button></>}
    <p role="status">{message}</p>
  </div>;
}
