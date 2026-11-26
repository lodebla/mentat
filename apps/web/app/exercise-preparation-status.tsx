'use client';

import { useState } from 'react';
import type { ProjectSnapshot } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';

export function ExercisePreparationStatus({ snapshot, targetId, level, client, onReload }: {
  snapshot: ProjectSnapshot; targetId: string; level: 1 | 2 | 3; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const preparations = (snapshot.exercisePreparations ?? []).filter((entry) => entry.targetId === targetId && entry.level === level);
  const latest = preparations.at(-1);
  if (!latest) return null;
  const pending = preparations.some((entry) => entry.status === 'pending');
  const unavailable = !pending && (latest.status === 'failed' || latest.status === 'hold');
  if (!pending && !unavailable) return null;
  return <div aria-label={`Preparazione esercizio livello ${level}`}>
    <p role="status">{pending ? 'Preparazione della verifica in corso. Puoi continuare con la chat.' : 'Verifica non disponibile. Puoi continuare con la chat.'}</p>
    {unavailable && <><p>{latest.failure ?? 'L’esercizio è rimasto fuori dal pool dopo la validazione.'}</p><button type="button" data-testid={`exercise-prepare-${snapshot.projectId}-${targetId}-${level}`} disabled={busy} onClick={() => {
      setBusy(true); setMessage('');
      void client.prepareExercise(snapshot.projectId, { commandId: newCommandId(), targetId, level })
        .then(() => client.getProject(snapshot.projectId)).then(onReload)
        .catch(() => setMessage('Preparazione non accettata. Riprova.'))
        .finally(() => setBusy(false));
    }}>{busy ? 'Richiesta in corso…' : 'Prepara un nuovo esercizio'}</button></>}
    <p role="status">{message}</p>
  </div>;
}
