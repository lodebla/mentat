'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectArchiveImpact, ProjectSnapshot, ProjectSummary } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';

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
      ? <button type="button" data-testid={`project-archive-${projectId}`} disabled={busy} onClick={() => void ask()}>Archivia</button>
      : <div className="confirm-box" role="dialog" aria-modal="false" aria-label={`Conferma l’archiviazione di ${topic}`}>
          <p>{impact.notice}</p>
          <button type="button" data-testid={`project-archive-confirm-${projectId}`} disabled={busy} onClick={() => void confirm()}>Archivia</button>
          {' '}<button type="button" data-testid={`project-archive-cancel-${projectId}`} disabled={busy} onClick={() => { setImpact(null); commandId.current = null; }}>Annulla</button>
        </div>}
    <p aria-live="polite">{message}</p>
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

  return <section aria-label="Progetti in archivio">
    <h2>Progetti archiviati</h2>
    <button type="button" data-testid="archived-projects-toggle" aria-expanded={open} onClick={() => { setOpen(!open); setSelected(null); }}>
      {open ? 'Nascondi i progetti archiviati' : 'Mostra i progetti archiviati'}
    </button>
    <p aria-live="polite">{message}</p>
    {open && projects !== null && (projects.length === 0 ? <p>Nessun progetto archiviato.</p> : <ul>
      {projects.map((project) => <li key={project.projectId}>
        <strong>{project.topic}</strong> — archiviato il {dateFormat.format(new Date(project.archivedAt!))}
        {' '}<button type="button" data-testid={`archived-project-consult-${project.projectId}`} onClick={() => void consult(project.projectId)}>Consulta</button>
      </li>)}
    </ul>)}
    {open && selected && <ArchivedProjectView snapshot={selected} />}
  </section>;
}

function ArchivedProjectView({ snapshot }: { snapshot: ProjectSnapshot }) {
  const proposal = snapshot.roadmap?.proposal;
  const patch = snapshot.roadmapPatch;
  const entries = snapshot.conversation?.entries ?? [];
  return <article aria-label={`Archivio di ${snapshot.topic}`}>
    <h3>{snapshot.topic}</h3>
    <p>Progetto archiviato{snapshot.archivedAt ? ` il ${dateFormat.format(new Date(snapshot.archivedAt))}` : ''}: storico, copia e risposte restano conservati, ma il progetto non riceve nuove attività e non entra nelle ricerche degli altri progetti.</p>
    {proposal && <section aria-label="Roadmap archiviata">
      <h4>Roadmap</h4>
      <ul>{proposal.concepts.map((concept) => <li key={concept.id}>{concept.title}</li>)}</ul>
      {(proposal.archivedConcepts?.length ?? 0) > 0 && <>
        <h4>Nodi archiviati</h4>
        <ul>{proposal.archivedConcepts!.map((entry) => <li key={entry.concept.id}>{entry.concept.title}</li>)}</ul>
      </>}
    </section>}
    {patch && <section aria-label="Patch archiviata">
      <h4>Ultima patch</h4>
      <p>{patch.request} — {patch.status === 'applied' ? 'applicata' : patch.status === 'proposed' ? 'proposta, non confermata' : patch.status === 'failed' ? 'non riuscita' : 'interrotta dall’archiviazione'}</p>
    </section>}
    <section aria-label="Storico archiviato">
      <h4>Storico</h4>
      {entries.length === 0 ? <p>Nessun messaggio.</p> : <ol>
        {entries.map((entry) => <li key={entry.entryId}><strong>{entry.author === 'learner' ? 'Tu' : 'Tutor'}:</strong> {entry.text}</li>)}
      </ol>}
    </section>
  </article>;
}
