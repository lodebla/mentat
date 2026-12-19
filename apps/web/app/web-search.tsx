'use client';

import { useContext, useEffect, useRef, useState } from 'react';
import type { ProjectSnapshot, WebResource } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { NotebookContext } from './notebook-context';
import { Icon } from './icons';
import { Spinner } from './ui';

interface WebSearchCommand { commandId: string; provider: string; expectedVersion: number; enabled: boolean }

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** The Tutor's web search for one project: opt-in, shown only when the operator configured a provider. */
export function WebSearchSettings({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const { projectId } = snapshot;
  const setting = snapshot.webSearch;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [intent, setIntent] = useState<boolean | null>(null);
  const [retry, setRetry] = useState<boolean | null>(null);
  const pending = useRef<WebSearchCommand | null>(null);
  const current = useRef(projectId);
  current.current = projectId;
  // Another project is another setting: nothing of the previous one's attempt carries over.
  useEffect(() => {
    pending.current = null;
    setBusy(false);
    setMessage('');
    setFailed(false);
    setIntent(null);
    setRetry(null);
  }, [projectId]);
  if (!setting) return null;
  const { provider, version, enabled } = setting;

  async function save(want: boolean) {
    if (busy) return;
    // Retry an unconfirmed command only for the same intention on the same version; anything else is a new command.
    const previous = pending.current;
    const command = previous && previous.enabled === want && previous.expectedVersion === version && previous.provider === provider
      ? previous : { commandId: newCommandId(), provider, expectedVersion: version, enabled: want };
    pending.current = command;
    const project = projectId;
    setBusy(true);
    setIntent(want);
    setRetry(null);
    setMessage('');
    setFailed(false);
    const reload = async () => {
      try {
        const next = await client.getProject(project);
        if (current.current === project) onReload(next);
        return true;
      } catch { return false; }
    };
    try {
      await client.setWebSearch(project, command);
      if (current.current !== project) return;
      pending.current = null;
      const fresh = await reload();
      if (current.current === project) setMessage(!fresh ? 'Preferenza salvata, ma la pagina non si è aggiornata: ricaricala.'
        : want ? 'Ricerca web attivata.' : 'Ricerca web disattivata.');
    } catch (error) {
      if (current.current !== project) return;
      if (error instanceof MentatApiError && error.status === 409 && error.code !== 'command_id_reused') {
        // The setting changed elsewhere (another tab, another device): show what holds now, the learner chooses again.
        pending.current = null;
        const fresh = await reload();
        if (current.current === project) setMessage(!fresh ? 'La preferenza era cambiata nel frattempo e la pagina non si è aggiornata: ricaricala.' : 'La preferenza era cambiata nel frattempo: ora vedi quella attuale. Scegli di nuovo se serve.');
      } else if (error instanceof MentatApiError && error.status < 500) {
        pending.current = null;
        setMessage(error.code === 'command_id_reused' ? 'Preferenza non applicata. Riprova.' : error.message);
        setFailed(true);
      } else {
        setMessage('Preferenza non confermata. Riprova.');
        setFailed(true);
        setRetry(want);
      }
    } finally {
      if (current.current === project) { setBusy(false); setIntent(null); }
    }
  }

  const host = hostOf(provider);
  const hintId = `web-search-hint-${projectId}`;
  const shown = intent ?? enabled;
  return <section className="search-exclusion web-search" aria-label={`Ricerca web per ${snapshot.topic}`} aria-busy={busy || undefined}>
    <div className="search-exclusion-row">
      <label className="search-exclusion-label">
        <input type="checkbox" className="switch" data-testid={`web-search-${projectId}`} aria-describedby={hintId} checked={shown} aria-disabled={busy || undefined}
          onChange={(event) => void save(event.currentTarget.checked)} />
        Ricerca web del Tutor
      </label>
      {busy && <Spinner label="Salvataggio in corso" />}
    </div>
    <p className="search-exclusion-hint" id={hintId}>
      Se è attiva, il Tutor invia da solo brevi ricerche sull’argomento a <span className="web-search-host">{host}</span> e ai motori di ricerca che usa.
      Le ricerche possono rivelare temi che consideri privati; non inviano mai interi file né le conversazioni.
    </p>
    <p role="status">{failed ? '' : message}</p>
    {failed && <p role="alert" className="web-search-error">{message}{' '}
      {retry !== null && <button type="button" className="small" data-testid={`web-search-retry-${projectId}`} disabled={busy}
        onClick={() => void save(retry)}>Riprova</button>}
    </p>}
  </section>;
}

const TYPE_LABEL: Record<WebResource['contentType'], string> = {
  video: 'Video', article: 'Articolo', guide: 'Guida', documentation: 'Documentazione', diagram: 'Diagramma',
  simulation: 'Simulazione', demo: 'Demo', paper: 'Articolo scientifico', course: 'Corso',
};

function durationLabel(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return 'meno di 1 min';
  if (minutes < 60) return `${minutes} min`;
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
export function WebResources({ entryId, resources }: { entryId: string; resources: WebResource[] }) {
  const notes = useContext(NotebookContext);
  const [saving, setSaving] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Confirmed by a receipt: told apart from what the Notebook shows only while the Notebook could not be reloaded.
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(new Set());
  const shown = resources.filter((resource) => safeHttps(resource.url)).slice(0, 2);
  if (!shown.length) return null;
  const linked = new Set((notes?.byEntry.get(entryId) ?? []).map((link) => link.sourceId));
  const savedUrls = new Set((notes?.data?.sources ?? []).filter((source) => linked.has(source.sourceId) && source.url).map((source) => source.url));

  async function bookmark(resource: WebResource) {
    if (!notes) return;
    setSaving(resource.resourceId);
    setErrors((previous) => ({ ...previous, [resource.resourceId]: '' }));
    try {
      await notes.change({ action: 'bookmark', entryId, resourceId: resource.resourceId });
      setConfirmed((previous) => new Set(previous).add(resource.resourceId));
    } catch (reason) {
      setErrors((previous) => ({ ...previous, [resource.resourceId]: reason instanceof MentatApiError && reason.status < 500
        ? reason.status === 409 ? 'Il Notebook era cambiato nel frattempo: ora è aggiornato. Riprova.' : reason.message
        : 'Link non salvato nel Notebook. Riprova.' }));
    } finally {
      setSaving(null);
    }
  }

  const headingId = `web-resources-${entryId}`;
  return <section className="web-resources" aria-labelledby={headingId} data-testid={`web-resources-${entryId}`}>
    <p className="web-resources-heading" id={headingId}><Icon name="search" />Dal web · pagine esterne trovate dal Tutor, non verificate</p>
    <ul>
      {shown.map((resource) => {
        const saved = savedUrls.has(resource.url);
        const error = errors[resource.resourceId];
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
            {saved
              ? <span className="web-resource-saved" data-testid={`web-saved-${resource.resourceId}`}><Icon name="check" />Link salvato nel Notebook</span>
              : confirmed.has(resource.resourceId) && notes.error
              ? <span className="web-resource-saved" data-testid={`web-saved-${resource.resourceId}`}><Icon name="check" />Link salvato, ma il Notebook non si è aggiornato.
                <button type="button" className="small" data-testid={`web-refresh-${resource.resourceId}`} onClick={() => void notes.refresh()}>Aggiorna</button></span>
              : <button type="button" className="small" data-testid={`web-save-${resource.resourceId}`} disabled={saving !== null}
                aria-busy={saving === resource.resourceId || undefined} onClick={() => void bookmark(resource)}>
                {saving === resource.resourceId ? <Spinner /> : <Icon name="book" />}Salva link nel Notebook
              </button>}
            {error && !saved && <span role="alert" className="web-resource-error">{error}</span>}
          </div>}
        </li>;
      })}
    </ul>
  </section>;
}
