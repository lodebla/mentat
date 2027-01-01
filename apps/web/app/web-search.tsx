'use client';

import { useContext, useRef, useState } from 'react';
import type { ProjectSnapshot, SetWebSearchRequest, WebResource, WebSearchIssue } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { CurrentCitation, NotebookContext } from './notebook-context';
import { citationPath } from './notebook-navigation';
import { workspaceHash } from './workspace-nav';
import { Icon } from './icons';
import { Spinner } from './ui';
import { approvedWords } from '../src/lib/public-search-terms';

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** The Tutor's web search for one project: opt-in, shown only when the operator configured a provider. */
export function WebSearchSettings({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const { projectId } = snapshot;
  const setting = snapshot.webSearch;
  const [draft, setDraft] = useState<{ projectId: string; version: number; text: string }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef<SetWebSearchRequest | null>(null);
  if (!setting) return null;
  const { provider, version, enabled } = setting;
  const words = draft?.projectId === projectId && draft.version === version ? draft.text : setting.publicTerms ?? '';
  const publicTerms = approvedWords(words);
  const invalid = Boolean(words.trim()) && !publicTerms;

  async function save(want: boolean) {
    if (busy) return;
    // Retry an unconfirmed command only for the same intention on the same version; anything else is a new command.
    const previous = pending.current;
    if (want && !publicTerms) return;
    const allowed = want ? publicTerms ?? undefined : undefined;
    const command = previous && previous.enabled === want && previous.expectedVersion === version && previous.provider === provider && previous.publicTerms === allowed
      ? previous : { commandId: newCommandId(), provider, expectedVersion: version, enabled: want, ...(allowed ? { publicTerms: allowed } : {}) };
    pending.current = command;
    setBusy(true);
    setMessage('');
    const uncertain = want
      ? 'Non posso confermare l’attivazione. La ricerca potrebbe essere attiva. Ricarica il progetto per controllare.'
      : 'Non posso confermare la revoca. La ricerca potrebbe essere ancora attiva. Riprova o ricarica il progetto.';
    try {
      let conflict = false;
      try {
        await client.setWebSearch(projectId, command);
      } catch (error) {
        // A missing receipt is not a rejection: check the server before asking to retry the same command.
        conflict = error instanceof MentatApiError && error.status === 409;
      }
      const current = await client.getProject(projectId);
      onReload(current);
      const saved = current.webSearch;
      if (!conflict && saved?.provider === provider && saved.version === version) {
        setMessage(uncertain);
        return;
      }
      pending.current = null;
      if (conflict || saved?.provider !== provider || saved.version !== version + 1 || saved.enabled !== want || saved.publicTerms !== allowed) {
        setMessage('La preferenza è cambiata altrove. Controlla lo stato aggiornato prima di riprovare.');
      } else if (!want) {
        setDraft({ projectId, version: saved.version, text: words });
      }
    } catch {
      setMessage(uncertain);
    } finally {
      setBusy(false);
    }
  }

  const host = hostOf(provider);
  const hintId = `web-search-hint-${projectId}`;
  const invalidId = `web-search-invalid-${projectId}`;
  return <section className="search-exclusion web-search" aria-label={`Ricerca web per ${snapshot.topic}`} aria-busy={busy || undefined}>
    <div className="search-exclusion-row">
      <label className="search-exclusion-label">
        <input type="checkbox" className="switch" data-testid={`web-search-${projectId}`} aria-describedby={hintId} checked={enabled} disabled={busy || (!enabled && !publicTerms)}
          onChange={(event) => void save(event.currentTarget.checked)} />
        Ricerca web del Tutor
      </label>
      {busy && <Spinner label="Salvataggio in corso" />}
    </div>
    <p className="search-exclusion-hint" id={hintId}>
      Per questo progetto il Tutor può inviare fino a 12 parole dell’elenco e i filtri di ricerca a <span className="web-search-host">{host}</span> e ai motori che usa, senza chiedertelo ogni volta.
      {enabled ? ' Disattiva per fermare le nuove ricerche o cambiare le parole.' : ' Scegli solo parole che puoi rendere pubbliche.'}
    </p>
    <label className="web-search-terms">Parole pubbliche
      <textarea rows={2} maxLength={960} readOnly={enabled} disabled={busy} value={words} placeholder="Esempio: particelle alfa Rutherford"
        aria-invalid={invalid || undefined} aria-describedby={invalid ? `${hintId} ${invalidId}` : hintId}
        onChange={(event) => setDraft({ projectId, version, text: event.currentTarget.value })} />
    </label>
    {invalid && <p className="web-search-error" id={invalidId}>
      {enabled ? 'Disattiva la ricerca e correggi l’elenco. ' : ''}Usa fino a 96 parole separate da spazi, senza indirizzi, link, telefoni o codici. Separa le sigle dai numeri, per esempio RFC 9110.
    </p>}
    {message && <p role="alert" className="web-search-error">{message}</p>}
  </section>;
}

const TYPE_LABEL: Record<WebResource['contentType'], string> = {
  video: 'Video', article: 'Articolo', guide: 'Guida', documentation: 'Documentazione', diagram: 'Diagramma',
  simulation: 'Simulazione', demo: 'Demo', paper: 'Articolo scientifico', course: 'Corso',
};

function durationLabel(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`;
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function languageLabel(code: string): string {
  try {
    const name = new Intl.DisplayNames(['it'], { type: 'language' }).of(code);
    if (name && name !== code) return name.charAt(0).toUpperCase() + name.slice(1);
  } catch { /* An unknown code is shown as given. */ }
  return code;
}

function safeHttps(url: string): string | null {
  try { return new URL(url).protocol === 'https:' ? url : null; } catch { return null; }
}

const normal = (text: string) => text.trim().toLocaleLowerCase('it').replace(/[.\s]+$/, '');

/** The pages the Tutor found on the web for one of its messages: external links, never part of the Tutor's text or of the Notebook until saved. */
const issues: Record<WebSearchIssue, string> = {
  refused: 'Ricerca non inviata. Controlla le parole pubbliche e il consenso nella roadmap del progetto.',
  empty: 'Nessun link pertinente tra i risultati di questa ricerca.',
  unavailable: 'Ricerca web non disponibile. La richiesta potrebbe essere già arrivata al motore.',
};

export function WebSuggestions({ entry }: { entry: { entryId: string; webResources?: WebResource[]; webSearchIssue?: WebSearchIssue } }) {
  if (entry.webResources) return <WebResources entryId={entry.entryId} resources={entry.webResources} />;
  return entry.webSearchIssue ? <p className="tutor-note">{issues[entry.webSearchIssue]}</p> : null;
}

function SaveBookmark({ entryId, resource, existing }: { entryId: string; resource: WebResource; existing: boolean }) {
  const notes = useContext(NotebookContext)!;
  const [status, setStatus] = useState<'idle' | 'pending' | 'confirmed'>('idle');
  const [error, setError] = useState('');
  // One intent per mounted button. A later save after removal must not replay the old receipt.
  const retry = useRef<string | null>(null);

  async function save() {
    setStatus('pending');
    setError('');
    const commandId = retry.current ?? newCommandId();
    retry.current = null;
    try {
      await notes.change({ action: 'bookmark', entryId, resourceId: resource.resourceId }, commandId);
      setStatus('confirmed');
    } catch (reason) {
      if (reason instanceof MentatApiError && reason.status < 500) {
        setError(reason.status === 409 ? 'Il Notebook è cambiato. Controlla la scheda prima di riprovare.' : reason.message);
      } else {
        retry.current = commandId;
        await notes.refresh();
        setError('Salvataggio non confermato. Controlla il Notebook o riprova.');
      }
      setStatus('idle');
    }
  }

  const saving = status === 'pending';
  if (status === 'confirmed' && notes.error) return <span className="web-resource-saved" role="status" data-testid={`web-saved-${resource.resourceId}`}>
    <Icon name="check" />Link salvato, ma il Notebook non si è aggiornato.
    <button type="button" className="small" data-testid={`web-refresh-${resource.resourceId}`} onClick={() => void notes.refresh()}>Aggiorna</button>
  </span>;
  const action = existing ? 'Collega questo messaggio' : 'Salva link nel Notebook';
  return <>
    {existing && <span>Link già nel Notebook</span>}
    <button type="button" className="small" data-testid={`web-save-${resource.resourceId}`} disabled={saving}
      aria-busy={saving || undefined} aria-label={`${action}: ${resource.title} (${resource.source})`} onClick={() => void save()}>
      {saving ? <Spinner /> : <Icon name="book" />}{action}
    </button>
    {error && <span role="alert" className="web-resource-error">{error}</span>}
  </>;
}

function WebResources({ entryId, resources }: { entryId: string; resources: WebResource[] }) {
  const notes = useContext(NotebookContext);
  const current = useContext(CurrentCitation);
  const shown = resources.filter((resource) => safeHttps(resource.url)).slice(0, 2);
  if (!shown.length) return null;
  const linked = notes?.byEntry.get(entryId);

  const headingId = `web-resources-${entryId}`;
  return <section className="web-resources" aria-labelledby={headingId} data-testid={`web-resources-${entryId}`}>
    <p className="web-resources-heading" id={headingId}><Icon name="search" />Dal web · il Tutor non ha letto le pagine</p>
    <ul>
      {shown.map((resource) => {
        const sourceId = notes?.bookmarks.get(resource.url);
        const saved = sourceId && linked?.find((link) => link.clipped && link.sourceId === sourceId);
        const meta = [TYPE_LABEL[resource.contentType], resource.source || hostOf(resource.url),
          resource.estimatedDuration != null && resource.estimatedDuration > 0 ? durationLabel(resource.estimatedDuration) : null,
          resource.language ? languageLabel(resource.language) : null].filter(Boolean).join(' · ');
        const reason = resource.reasonForSelection.trim();
        const target = resource.learningTarget.trim();
        const showTarget = target && !normal(reason).includes(normal(target));
        return <li key={resource.resourceId} className="web-resource">
          <a className="web-resource-link" href={resource.url} target="_blank" rel="external noreferrer noopener" referrerPolicy="no-referrer"
            data-testid={`web-result-${resource.resourceId}`}>
            <span>{resource.title}</span><Icon name="external" /><span className="visually-hidden"> (sito esterno, si apre in una nuova scheda)</span>
          </a>
          <p className="web-resource-meta">{meta}</p>
          {reason && <p className="web-resource-why">{reason}</p>}
          {showTarget && <p className="web-resource-target">Obiettivo: {target}</p>}
          {notes && <div className="web-resource-actions">
            {saved ? <>
              <span role="status" className="web-resource-saved"><Icon name="check" />Link salvato</span>
              <a className="notebook-citation" href={`${workspaceHash(notes.projectId, 'notebook')}/${citationPath(saved)}`}
                aria-current={current?.linkId === saved.linkId ? 'location' : undefined} ref={current?.linkId === saved.linkId ? current.reveal : undefined}
                data-testid={`notebook-citation-${entryId}-clip-${resource.resourceId}`}
                aria-label={`Apri nel Notebook: ${resource.title} (${resource.source})`}>Apri nel Notebook</a>
            </> : <SaveBookmark entryId={entryId} resource={resource} existing={!!sourceId} />}
          </div>}
        </li>;
      })}
    </ul>
  </section>;
}
