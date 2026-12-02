'use client';

import { useId, useState, type ReactNode } from 'react';
import type { AcceptedReceipt, CompletedReceipt, ProjectSnapshot, RepositoryUpdateState } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { Icon } from './icons';
import { Field, fieldHintIds } from './ui';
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
  // The command in flight («update», «follow», «cancel», «exclusions», «reference:<name>»): its button shows the spinner.
  const [busy, setBusy] = useState<string | null>(null);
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
    setBusy(action.cancel ? 'cancel' : action.follow ? 'follow' : action.excludedPaths ? 'exclusions' : action.reference ? `reference:${action.reference}` : 'update');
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
      setBusy(null);
    }
  }

  const working = busy !== null;
  const leavesId = `update-leaves-follow-${snapshot.projectId}`;
  return (
    <section className="repo-update" aria-label="Aggiornamento del repository" data-testid={`repository-update-${snapshot.projectId}`}>
      {update && <p role="status">{outcome(update)}</p>}
      {/* G20: the notice appears on its own after a background update, so it is announced like the update status. */}
      {notice && <p role="status" data-testid={`learn-mentat-notice-${snapshot.projectId}`}>{notice.text}</p>}
      {missing && <p className="repo-update-note">La copia corrente resta quella del commit <code>{update.previousCommit.slice(0, 7)}</code>.</p>}
      <div className="actions repo-update-actions">
        {notice && 'action' in notice
          && <button type="button" className="primary" data-testid={`learn-mentat-follow-${snapshot.projectId}`} disabled={working || updating} aria-busy={busy === 'follow'} onClick={() => void run({ follow: true })}>{notice.action}</button>}
        {fixed || missing
          ? !choosing && !missing && (
            <button type="button" data-testid={`repository-update-choose-${snapshot.projectId}`} disabled={working || updating} onClick={() => setChoosing(true)}><Icon name="branch" />Scegli un altro riferimento</button>
          )
          : <button type="button" className={notice && 'action' in notice ? undefined : 'primary'} data-testid={`repository-update-run-${snapshot.projectId}`} disabled={working || updating} aria-busy={busy === 'update' || updating}
            onClick={() => void run()}><Icon name="download" />Aggiorna</button>}
        {updating &&
          <button type="button" className="ghost" data-testid={`repository-update-cancel-${snapshot.projectId}`} disabled={working} aria-busy={busy === 'cancel'} onClick={() => void run({ cancel: true })}>Annulla</button>}
      </div>
      {(choosing || missing) && (
        <form className="repo-update-choose" onSubmit={(event) => {
          event.preventDefault();
          if (reference.trim()) void run({ reference: reference.trim(), ...(url.trim() ? { url: url.trim() } : {}) });
        }}>
          {learnMentat && <p className="repo-update-note" id={leavesId}>Scegliendo un altro riferimento o repository il progetto smette di seguire la versione installata.</p>}
          {missing && update.availableReferences.length > 0 && (
            <ul className="repo-update-references" aria-label="Riferimenti disponibili">
              {update.availableReferences.map((entry) => (
                <li key={entry.name}>
                  <button type="button" className="small" data-testid={`repository-update-reference-${snapshot.projectId}-${entry.name}`} disabled={working || updating} aria-busy={busy === `reference:${entry.name}`}
                    onClick={() => void run({ reference: entry.name })}>
                    {shortReference(entry.name)} — {entry.commit.slice(0, 7)}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="field-row">
            {learnMentat && (
              <Field id={`update-url-${snapshot.projectId}`} label="Repository (vuoto: lo stesso)">
                <input id={`update-url-${snapshot.projectId}`} data-testid={`repository-update-url-input-${snapshot.projectId}`} value={url} onChange={(event) => setUrl(event.currentTarget.value)}
                  aria-describedby={leavesId} />
              </Field>
            )}
            <Field id={`update-reference-${snapshot.projectId}`} label="Branch, tag o commit">
              <input id={`update-reference-${snapshot.projectId}`} data-testid={`repository-update-reference-input-${snapshot.projectId}`} value={reference} onChange={(event) => setReference(event.currentTarget.value)}
                required placeholder="main, v1.2.3 o un commit" aria-describedby={learnMentat ? leavesId : undefined} />
            </Field>
          </div>
          <div className="actions">
            <button type="submit" data-testid={`repository-update-reference-submit-${snapshot.projectId}`} disabled={working || updating || !reference.trim()} aria-busy={busy === `reference:${reference.trim()}`}>Aggiorna a questo riferimento</button>
            {choosing && !missing && <button type="button" className="ghost" data-testid={`repository-update-close-${snapshot.projectId}`} disabled={working} onClick={() => { setChoosing(false); setReference(''); setUrl(''); }}>Chiudi</button>}
          </div>
        </form>
      )}
      <RepositoryExclusionsEditor key={source.snapshot.snapshotId} projectId={snapshot.projectId}
        excludedPaths={source.excludedPaths ?? []} disabled={working || updating} applying={busy === 'exclusions'}
        onApply={(excludedPaths) => void run({ excludedPaths })} />
      {source.snapshot.changeReport && <RepositoryReferenceReport key={source.snapshot.snapshotId}
        projectId={snapshot.projectId} client={client} current={source.snapshot.changeReport} />}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function RepositoryExclusionsEditor({ projectId, excludedPaths, disabled, applying, onApply }: {
  projectId: string; excludedPaths: readonly string[]; disabled: boolean; applying: boolean; onApply: (paths: string[]) => void;
}) {
  const [draft, setDraft] = useState(excludedPaths.join('\n'));
  const id = `repository-exclusions-${useId()}`;
  const paths = [...new Set(draft.split(/\r?\n/).filter(Boolean))];
  const unchanged = paths.length === excludedPaths.length && paths.every((path) => excludedPaths.includes(path));
  const hint = 'Un percorso relativo per riga. Applica reimporta il commit corrente, senza chiederti di riconfermare il codice.';
  return <form className="repo-exclusions" onSubmit={(event) => { event.preventDefault(); if (!disabled && !unchanged) onApply(paths); }}>
    <Field id={id} label="Percorsi da escludere" hint={hint}>
      <textarea id={id} data-testid={`repository-exclusions-${projectId}`} className="repo-exclusions-input" aria-describedby={fieldHintIds(id, { hint })} rows={3} value={draft} disabled={disabled}
        placeholder={'node_modules\nvendor/'} spellCheck={false} onChange={(event) => setDraft(event.currentTarget.value)} />
    </Field>
    <div className="actions">
      <button type="submit" className="secondary" data-testid={`repository-exclusions-apply-${projectId}`} disabled={disabled || unchanged} aria-busy={applying}>Applica</button>
      <span className="repo-exclusions-meta">{unchanged
        ? (excludedPaths.length === 0 ? 'Nessun percorso escluso.' : excludedPaths.length === 1 ? '1 percorso escluso.' : `${excludedPaths.length} percorsi esclusi.`)
        : 'Modifiche da applicare.'}</span>
    </div>
  </form>;
}
