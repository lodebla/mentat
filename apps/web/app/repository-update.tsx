'use client';

import { useState, type ReactNode } from 'react';
import type { AcceptedReceipt, ProjectSnapshot, RepositoryUpdateState } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';

const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function shortReference(reference: string): string {
  if (reference.startsWith('refs/heads/')) return reference.slice('refs/heads/'.length);
  if (reference.startsWith('refs/tags/')) return reference.slice('refs/tags/'.length);
  return reference;
}

/** The worker writes names and commits between backticks («`main`: da `a1b2c3d` a `e4f5a6b`»): they are shown as code. */
function withCode(text: string): ReactNode[] {
  return text.split('`').map((part, index) => (index % 2 === 1 ? <code key={index}>{part}</code> : part));
}

function outcome(update: RepositoryUpdateState): ReactNode {
  if (update.status === 'updating') return 'Aggiornamento del repository in corso.';
  if (update.message) return withCode(update.message);
  if (update.status === 'up_to_date') return 'Già aggiornato.';
  if (update.status === 'updated' && update.newCommit) {
    return <><code>{shortReference(update.reference)}</code>: da <code>{update.previousCommit.slice(0, 7)}</code> a <code>{update.newCommit.slice(0, 7)}</code></>;
  }
  if (update.status === 'cancelled') return 'Aggiornamento annullato.';
  return 'Aggiornamento non riuscito: la copia corrente resta.';
}

/**
 * G17 «Aggiorna»: the project stays on its commit until the learner asks. With a reference that is a commit, or one the origin no longer
 * publishes, the learner chooses another reference instead; the current copy stays until the new one is installed.
 */
export function RepositoryUpdate({ snapshot, client, onAccepted }: {
  snapshot: ProjectSnapshot;
  client: MentatClient;
  onAccepted: (receipt: AcceptedReceipt) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const source = snapshot.repositorySource;
  if (!source) return null;
  const update = snapshot.repositoryUpdate ?? null;
  const updating = update?.status === 'updating';
  const missing = update?.status === 'reference_missing';
  const fixed = commitPattern.test(source.ref);

  async function run(chosen?: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const receipt = await client.updateRepository(snapshot.projectId, { commandId: newCommandId(), ...(chosen ? { reference: chosen } : {}) });
      setChoosing(false);
      setReference('');
      onAccepted(receipt);
    } catch (failure) {
      setError(failure instanceof MentatApiError && failure.code === 'conflict'
        ? 'Un’importazione o un aggiornamento di questo repository è già in corso.'
        : 'L’aggiornamento non è stato accettato: riprova.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Aggiornamento del repository" data-testid={`repository-update-${snapshot.projectId}`}>
      {update && <p role="status">{outcome(update)}</p>}
      {missing && <p>La copia corrente resta quella del commit <code>{update.previousCommit.slice(0, 7)}</code>.</p>}
      {fixed || missing
        ? !choosing && !missing && (
          <button type="button" disabled={busy || updating} onClick={() => setChoosing(true)}>Scegli un altro riferimento</button>
        )
        : <button type="button" disabled={busy || updating} onClick={() => void run()}>Aggiorna</button>}
      {(choosing || missing) && (
        <form onSubmit={(event) => { event.preventDefault(); if (reference.trim()) void run(reference.trim()); }}>
          {missing && update.availableReferences.length > 0 && (
            <ul aria-label="Riferimenti disponibili">
              {update.availableReferences.map((entry) => (
                <li key={entry.name}>
                  <button type="button" disabled={busy || updating} onClick={() => void run(entry.name)}>
                    {shortReference(entry.name)} — {entry.commit.slice(0, 7)}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <label htmlFor={`update-reference-${snapshot.projectId}`}>Branch, tag o commit</label>
          <input id={`update-reference-${snapshot.projectId}`} value={reference} onChange={(event) => setReference(event.currentTarget.value)} />
          <button type="submit" disabled={busy || updating || !reference.trim()}>Aggiorna a questo riferimento</button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
