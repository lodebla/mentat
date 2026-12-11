'use client';

import { useState } from 'react';
import type { ProjectSnapshot } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';


const reasonText = { revision_changed: 'cambio di revisione del target', contested: 'contestazione del voto', manual: 'ritiro a mano', source_archived: 'fonte archiviata' } as const;

/** The pool of a project as the tester sees it: active and retired items, their replacements, and the commands that act on them. */
export function TesterPool({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const preparations = snapshot.exercisePreparations ?? [];
  const items = preparations.filter((entry) => entry.status === 'admitted' && entry.itemId);
  const replacements = preparations.filter((entry) => entry.replacesItemId);
  if (items.length === 0 && replacements.length === 0) return null;

  /** `done` is the confirmation, read from the reloaded project when it depends on what the command actually did. */
  async function run(action: () => Promise<unknown>, done: string | ((reloaded: ProjectSnapshot) => string)) {
    setBusy(true); setMessage('');
    try {
      await action();
      const reloaded = await client.getProject(snapshot.projectId);
      onReload(reloaded);
      setMessage(typeof done === 'string' ? done : done(reloaded));
    } catch (error) {
      setMessage(error instanceof MentatApiError && error.status === 409 ? 'Operazione già eseguita o non più possibile.' : error instanceof MentatApiError && error.status === 400 ? 'Scrivi una nota per ritirare l’esercizio.' : 'Operazione non riuscita. Riprova.');
    } finally { setBusy(false); }
  }

  return <section aria-label={`Esercizi del pool del progetto ${snapshot.topic}`} data-testid={`tester-pool-${snapshot.projectId}`}>
    <h4>Esercizi del pool: {snapshot.topic}</h4>
    {(snapshot.targetReviews ?? []).map((review) => <p key={`${review.targetId}:${review.targetRevision}:${review.level}`} role="status" data-testid={`target-review-${review.targetId}-${review.level}`}>
      Target da rivedere: {review.targetId}, revisione {review.targetRevision}, livello {review.level} — {review.chain.length} contestazioni consecutive ({review.chain.map(({ itemId, reason }) => reason ? `${itemId}: ${reason}` : itemId).join('; ')}). Non verranno generati altri esercizi automaticamente: correggi il target con una patch della roadmap, che ne crea una revisione nuova.
    </p>)}
    <ul>
      {items.map((entry) => {
        const itemId = entry.itemId!;
        const retirement = entry.retirement;
        return <li key={entry.workId} data-testid={`tester-item-${itemId}`}>
          <code>{itemId}</code> — target {entry.targetId}, revisione {entry.targetRevision}, livello {entry.level}{entry.purpose ? ' — sonda del pretest' : ''} — {retirement
            ? `Ritirato per sempre (${reasonText[retirement.reason]}${retirement.newRevision ? `, nuova revisione ${retirement.newRevision}` : ''})${retirement.note ? `: ${retirement.note}` : ''}. ${retirement.evidenceIds.length} ${retirement.evidenceIds.length === 1 ? 'evidenza resta attiva' : 'evidenze restano attive'} e contestabili una per una.`
            : 'Attivo'}
          {entry.replacesItemId && <> — sostituisce <code>{entry.replacesItemId}</code></>}
          {!retirement && <form onSubmit={(event) => { event.preventDefault(); void run(() => client.retireExerciseItem(snapshot.projectId, { commandId: newCommandId(), itemId, note: notes[itemId] ?? '' }),
            // A key under review (E18) gets no replacement: the confirmation announces one only when the retirement queued it.
            (reloaded) => (reloaded.exercisePreparations ?? []).some((other) => other.replacesItemId === itemId) ? 'Esercizio ritirato: la sostituzione è in preparazione.' : 'Esercizio ritirato: nessuna sostituzione in preparazione.'); }}>
            <label htmlFor={`tester-note-${itemId}`}>Nota del ritiro per {itemId}</label>
            <input id={`tester-note-${itemId}`} data-testid={`tester-note-${itemId}`} value={notes[itemId] ?? ''} maxLength={2000} onChange={(event) => setNotes({ ...notes, [itemId]: event.target.value })} />
            <button type="submit" data-testid={`tester-retire-${itemId}`} aria-label={`Ritira l’esercizio ${itemId}`} disabled={busy || !(notes[itemId] ?? '').trim()}>Ritira</button>
          </form>}
        </li>;
      })}
    </ul>
    {replacements.length > 0 && <ul aria-label="Sostituzioni">
      {replacements.map((entry) => {
        const failed = entry.status === 'hold' || entry.status === 'failed';
        const retried = preparations.some((other) => other.retryOfWorkId === entry.workId);
        return <li key={entry.workId} data-testid={`tester-replacement-${entry.workId}`}>
          Sostituzione di <code>{entry.replacesItemId}</code>{entry.retryOfWorkId ? ' (nuovo tentativo)' : ''}: {entry.status === 'pending' ? 'in preparazione' : entry.status === 'admitted' ? <>pronta (<code>{entry.itemId}</code>)</> : `sostituzione non riuscita${entry.failure ? `: ${entry.failure}` : ''}`}
          {failed && !retried && <button type="button" data-testid={`tester-retry-${entry.workId}`} aria-label={`Riprova generazione della sostituzione di ${entry.replacesItemId}`} disabled={busy}
            onClick={() => void run(() => client.retryItemReplacement(snapshot.projectId, { commandId: newCommandId(), workId: entry.workId }), 'Nuovo tentativo di generazione avviato.')}>Riprova generazione</button>}
        </li>;
      })}
    </ul>}
    <p role="status" data-testid="tester-pool-status">{message}</p>
  </section>;
}
