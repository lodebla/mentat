'use client';

import { useId, useState, type ReactNode } from 'react';
import type { AcceptedReceipt, CompletedReceipt, ProjectSnapshot, RepositoryUpdateState } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { RepositoryReferenceReport } from './repository-reference-report';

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
  if (update.status === 'updating') return update.operation === 'exclusions' ? 'Applicazione delle esclusioni in corso.' : 'Aggiornamento del repository in corso.';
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
  onAccepted: (receipt: AcceptedReceipt | CompletedReceipt) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const [reference, setReference] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const source = snapshot.repositorySource;
  if (!source) return null;
  const update = snapshot.repositoryUpdate ?? null;
  const updating = update?.status === 'updating';
  const missing = update?.status === 'reference_missing';
  const fixed = commitPattern.test(source.ref);
  const learnMentat = snapshot.learnMentat;
  const notice = learnMentat?.notice ?? null;

  async function run(action: { reference?: string; url?: string; excludedPaths?: string[]; cancel?: true; follow?: true } = {}): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const commandId = newCommandId();
      const receipt = action.cancel
        ? await client.cancelRepositoryImport(snapshot.projectId, { commandId })
        : action.follow
          ? await client.followInstalledVersion(snapshot.projectId, { commandId })
          : action.excludedPaths
            ? await client.applyRepositoryExclusions(snapshot.projectId, { commandId, excludedPaths: action.excludedPaths })
            : await client.updateRepository(snapshot.projectId, {
              commandId, ...(action.reference ? { reference: action.reference } : {}), ...(action.url ? { url: action.url } : {}),
            });
      setChoosing(false);
      setReference('');
      setUrl('');
      onAccepted(receipt);
    } catch (failure) {
      setError(action.cancel ? 'Non è stato possibile annullare l’applicazione. Controlla lo stato della copia.'
        : failure instanceof MentatApiError && failure.code === 'conflict'
          ? 'Un’importazione o un aggiornamento di questo repository è già in corso.'
          : action.excludedPaths && failure instanceof TypeError
            ? 'Indica percorsi relativi validi, uno per riga.'
            : 'Il comando non è stato accettato: riprova.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Aggiornamento del repository" data-testid={`repository-update-${snapshot.projectId}`}>
      {update && <p role="status">{outcome(update)}</p>}
      {/* G20: the notice appears on its own after a background update, so it is announced like the update status. */}
      {notice && <p role="status" data-testid={`learn-mentat-notice-${snapshot.projectId}`}>{notice.text}</p>}
      {notice && 'action' in notice
        && <button type="button" data-testid={`learn-mentat-follow-${snapshot.projectId}`} disabled={busy || updating} onClick={() => void run({ follow: true })}>{notice.action}</button>}
      {missing && <p>La copia corrente resta quella del commit <code>{update.previousCommit.slice(0, 7)}</code>.</p>}
      {fixed || missing
        ? !choosing && !missing && (
          <button type="button" data-testid={`repository-update-choose-${snapshot.projectId}`} disabled={busy || updating} onClick={() => setChoosing(true)}>Scegli un altro riferimento</button>
        )
        : <button type="button" data-testid={`repository-update-run-${snapshot.projectId}`} disabled={busy || updating} onClick={() => void run()}>Aggiorna</button>}
      {(choosing || missing) && (
        <form onSubmit={(event) => {
          event.preventDefault();
          if (reference.trim()) void run({ reference: reference.trim(), ...(url.trim() ? { url: url.trim() } : {}) });
        }}>
          {learnMentat && <p id={`update-leaves-follow-${snapshot.projectId}`}>Scegliendo un altro riferimento o repository il progetto smette di seguire la versione installata.</p>}
          {missing && update.availableReferences.length > 0 && (
            <ul aria-label="Riferimenti disponibili">
              {update.availableReferences.map((entry) => (
                <li key={entry.name}>
                  <button type="button" data-testid={`repository-update-reference-${snapshot.projectId}-${entry.name}`} disabled={busy || updating} onClick={() => void run({ reference: entry.name })}>
                    {shortReference(entry.name)} — {entry.commit.slice(0, 7)}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {learnMentat && <>
            <label htmlFor={`update-url-${snapshot.projectId}`}>Repository (vuoto: lo stesso)</label>
            <input id={`update-url-${snapshot.projectId}`} data-testid={`repository-update-url-input-${snapshot.projectId}`} value={url} onChange={(event) => setUrl(event.currentTarget.value)}
              aria-describedby={`update-leaves-follow-${snapshot.projectId}`} />
          </>}
          <label htmlFor={`update-reference-${snapshot.projectId}`}>Branch, tag o commit</label>
          <input id={`update-reference-${snapshot.projectId}`} data-testid={`repository-update-reference-input-${snapshot.projectId}`} value={reference} onChange={(event) => setReference(event.currentTarget.value)}
            aria-describedby={learnMentat ? `update-leaves-follow-${snapshot.projectId}` : undefined} />
          <button type="submit" data-testid={`repository-update-reference-submit-${snapshot.projectId}`} disabled={busy || updating || !reference.trim()}>Aggiorna a questo riferimento</button>
        </form>
      )}
      <RepositoryExclusionsEditor key={source.snapshot.snapshotId} projectId={snapshot.projectId}
        excludedPaths={source.excludedPaths ?? []} disabled={busy || updating}
        onApply={(excludedPaths) => void run({ excludedPaths })} />
      {updating &&
        <button type="button" data-testid={`repository-update-cancel-${snapshot.projectId}`} disabled={busy} onClick={() => void run({ cancel: true })}>Annulla</button>}
      {source.snapshot.changeReport && <RepositoryReferenceReport key={source.snapshot.snapshotId}
        projectId={snapshot.projectId} client={client} current={source.snapshot.changeReport} />}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function RepositoryExclusionsEditor({ projectId, excludedPaths, disabled, onApply }: {
  projectId: string; excludedPaths: readonly string[]; disabled: boolean; onApply: (paths: string[]) => void;
}) {
  const [draft, setDraft] = useState(excludedPaths.join('\n'));
  const id = `repository-exclusions-${useId()}`;
  const paths = [...new Set(draft.split(/\r?\n/).filter(Boolean))];
  const unchanged = paths.length === excludedPaths.length && paths.every((path) => excludedPaths.includes(path));
  return <form onSubmit={(event) => { event.preventDefault(); if (!disabled && !unchanged) onApply(paths); }}>
    <label htmlFor={id}>Percorsi da escludere</label>
    <p id={`${id}-hint`}>Un percorso relativo per riga. Applica reimporta il commit corrente, senza chiederti di riconfermare il codice.</p>
    <textarea id={id} data-testid={`repository-exclusions-${projectId}`} aria-describedby={`${id}-hint`} rows={4} value={draft} disabled={disabled} onChange={(event) => setDraft(event.currentTarget.value)} />
    <button type="submit" data-testid={`repository-exclusions-apply-${projectId}`} disabled={disabled || unchanged}>Applica</button>
  </form>;
}
