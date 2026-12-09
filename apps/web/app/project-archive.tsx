'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectArchiveImpact, ProjectSnapshot, ProjectSummary } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';
import { Icon } from './icons';
import { Spinner } from './ui';

const dateFormat = new Intl.DateTimeFormat('it-IT', { dateStyle: 'long' });

/** «Archivia»: one action, one informed confirmation, one idempotent command (the same commandId until it is confirmed). */
export function ArchiveProjectControl({ client, projectId, topic, onArchived }: {
  client: MentatClient; projectId: string; topic: string; onArchived: (projectId: string) => void;
}) {
  const [impact, setImpact] = useState<ProjectArchiveImpact | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const commandId = useRef<string | null>(null);

  async function ask() {
    setBusy(true);
    setMessage('');
    try {
      setImpact(await client.getProjectArchiveImpact(projectId));
    } catch {
      setMessage('Impossibile preparare la conferma. Riprova.');
    } finally { setBusy(false); }
  }

  async function confirm() {
    commandId.current ??= newCommandId();
    setBusy(true);
    try {
      await client.archiveProject(projectId, { commandId: commandId.current });
      commandId.current = null;
      setImpact(null);
      onArchived(projectId);
    } catch {
      setMessage('Archiviazione non confermata. Riprova.');
    } finally { setBusy(false); }
  }

  return <section className="project-archive" aria-label={`Archiviazione di ${topic}`}>
    {impact === null
      ? <button type="button" className="ghost small" data-testid={`project-archive-${projectId}`} disabled={busy} aria-busy={busy} onClick={() => void ask()}><Icon name="archive" />Archivia</button>
      : <div className="confirm-box project-archive-confirm" role="dialog" aria-modal="false" aria-label={`Conferma l’archiviazione di ${topic}`}>
          <p className="project-archive-title"><Icon name="archive" />{`Archiviare «${topic}»?`}</p>
          <p>{impact.notice}</p>
          <div className="actions">
            <button type="button" className="danger solid" data-testid={`project-archive-confirm-${projectId}`} disabled={busy} aria-busy={busy} onClick={() => void confirm()}>Archivia</button>
            <button type="button" className="ghost" data-testid={`project-archive-cancel-${projectId}`} disabled={busy} onClick={() => { setImpact(null); commandId.current = null; }}>Annulla</button>
          </div>
        </div>}
    <p role="alert">{message}</p>
  </section>;
}

/** The archive area: the archived projects stay readable, never as current activity. */
export function ArchivedProjects({ client, revision }: { client: MentatClient; revision: number }) {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<readonly ProjectSummary[] | null>(null);
  const [selected, setSelected] = useState<ProjectSnapshot | null>(null);
  const [message, setMessage] = useState('');
  const load = useCallback(async () => {
    try {
      const all = await client.listProjects({ includeArchived: true });
      setProjects(all.filter((project) => project.archivedAt));
      setMessage('');
    } catch {
      setMessage('Impossibile leggere i progetti archiviati. Riprova.');
    }
  }, [client]);

  async function consult(projectId: string) {
    try {
      setSelected(await client.getProject(projectId, { includeArchived: true }));
      setMessage('');
    } catch {
      setMessage('Impossibile aprire il progetto archiviato. Riprova.');
    }
  }

  // Opened, and again whenever a project is archived from the active list.
  useEffect(() => { if (open) void load(); }, [open, revision, load]);

  return <section className="archive-area" aria-label="Progetti in archivio">
    <header className="archive-area-head">
      <span className="archive-area-icon"><Icon name="archive" /></span>
      <div className="archive-area-text">
        <h2>Progetti archiviati</h2>
        <p>Restano leggibili qui, senza nuove attività.</p>
      </div>
      <button type="button" className="ghost small" data-testid="archived-projects-toggle" aria-expanded={open} onClick={() => { setOpen(!open); setSelected(null); }}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} />{open ? 'Nascondi i progetti archiviati' : 'Mostra i progetti archiviati'}
      </button>
    </header>
    <p role="alert">{message}</p>
    {open && projects === null && !message && <p className="archive-area-loading"><Spinner />Caricamento dei progetti archiviati…</p>}
    {open && projects !== null && (projects.length === 0 ? <p className="archive-area-empty">Nessun progetto archiviato.</p> : <ul className="list-rows">
      {projects.map((project) => <li key={project.projectId} aria-current={selected?.projectId === project.projectId || undefined}>
        <span className="row-main">
          <strong className="row-title">{project.topic}</strong>
          <span className="row-meta"><span className="visually-hidden"> — </span>archiviato il {dateFormat.format(new Date(project.archivedAt!))}</span>
        </span>
        <button type="button" className="small" data-testid={`archived-project-consult-${project.projectId}`} onClick={() => void consult(project.projectId)}>Consulta</button>
      </li>)}
    </ul>)}
    {open && selected && <ArchivedProjectView snapshot={selected} />}
  </section>;
}

function ArchivedProjectView({ snapshot }: { snapshot: ProjectSnapshot }) {
  const proposal = snapshot.roadmap?.proposal;
  const patch = snapshot.roadmapPatch;
  const entries = snapshot.conversation?.entries ?? [];
  return <article className="archive-view" aria-label={`Archivio di ${snapshot.topic}`}>
    <h3>{snapshot.topic}</h3>
    <p className="archive-view-note">Progetto archiviato{snapshot.archivedAt ? ` il ${dateFormat.format(new Date(snapshot.archivedAt))}` : ''}: storico, copia e risposte restano conservati, ma il progetto non riceve nuove attività e non entra nelle ricerche degli altri progetti.</p>
    <div className="archive-view-grid">
      {proposal && <section aria-label="Roadmap archiviata">
        <h4>Roadmap</h4>
        <ul className="archive-view-list">{proposal.concepts.map((concept) => <li key={concept.id}>{concept.title}</li>)}</ul>
        {(proposal.archivedConcepts?.length ?? 0) > 0 && <>
          <h4>Nodi archiviati</h4>
          <ul className="archive-view-list">{proposal.archivedConcepts!.map((entry) => <li key={entry.concept.id}>{entry.concept.title}</li>)}</ul>
        </>}
      </section>}
      {patch && <section aria-label="Modifica della roadmap archiviata">
        <h4>Ultima modifica della roadmap</h4>
        <p>{patch.request} — {patch.status === 'applied' ? 'applicata' : patch.status === 'proposed' ? 'proposta, non confermata' : patch.status === 'failed' ? 'non riuscita' : 'interrotta dall’archiviazione'}</p>
      </section>}
    </div>
    <section aria-label="Storico archiviato">
      <h4>Storico</h4>
      {entries.length === 0 ? <p className="archive-area-empty">Nessun messaggio.</p> : <ol className="archive-view-history">
        {entries.map((entry) => <li key={entry.entryId} data-author={entry.author}><strong>{entry.author === 'learner' ? 'Tu' : 'Tutor'}:</strong> {entry.text}</li>)}
      </ol>}
    </section>
  </article>;
}
