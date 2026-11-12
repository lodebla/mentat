'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { ProjectEvent, ProjectSnapshot, ProjectSummary, Session, TesterViewState } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';

interface PendingCommand {
  readonly commandId: string;
  readonly name: string;
}

interface ProjectDashboardProps {
  readonly account: Session;
  readonly initialProjects: readonly ProjectSummary[];
}

function summaryFromSnapshot(snapshot: ProjectSnapshot): ProjectSummary {
  return {
    projectId: snapshot.projectId,
    name: snapshot.name,
    status: snapshot.status,
    asOfSeq: snapshot.asOfSeq,
  };
}

export default function ProjectDashboard({ account, initialProjects }: ProjectDashboardProps) {
  const client = useMemo(() => new MentatClient(), []);
  const [projects, setProjects] = useState<readonly ProjectSummary[]>(initialProjects);
  const [testerView, setTesterView] = useState<TesterViewState | null>(null);
  const [name, setName] = useState('');
  const [pending, setPending] = useState<PendingCommand | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const streams = useRef(new Map<string, EventSource>());
  const active = useRef(false);

  const applySnapshot = useCallback((snapshot: ProjectSnapshot) => {
    const summary = summaryFromSnapshot(snapshot);
    setProjects((current) => [summary, ...current.filter((project) => project.projectId !== summary.projectId)]);
  }, []);

  const applyEvent = useCallback((event: ProjectEvent) => {
    applySnapshot(event.data);
    if (event.type === 'project_creation_accepted') {
      setMessage(`Progetto in creazione: ${event.data.name}.`);
    } else if (event.type === 'project_created') {
      setMessage(`Progetto creato: ${event.data.name}.`);
    } else if (event.type === 'project_creation_failed') {
      setMessage(`Creazione non riuscita: ${event.data.name}.`);
    }
  }, [applySnapshot]);

  const refreshTesterView = useCallback(async () => {
    try {
      setTesterView(await client.getTesterView());
    } catch {
      setTesterView(null);
    }
  }, [client]);

  const subscribeProject = useCallback((projectId: string, after: number) => {
    if (!active.current || streams.current.has(projectId)) return;
    const source = client.subscribeProject(projectId, after, {
      onFact: applyEvent,
      onProvisional: () => undefined,
      onResync: () => {
        if (streams.current.get(projectId) !== source) return;
        source.close();
        streams.current.delete(projectId);
        void client.getProject(projectId).then((snapshot) => {
          if (!active.current) return;
          applySnapshot(snapshot);
          subscribeProject(projectId, snapshot.asOfSeq);
        }).catch(() => {
          if (active.current) setMessage('La vista non è aggiornata. Ricarica la pagina per riallinearla.');
        });
      },
      onClientOutdated: () => {
        source.close();
        streams.current.delete(projectId);
        if (active.current) setMessage('È disponibile una nuova versione. Ricarica la pagina per continuare.');
      },
      onClosed: () => {
        source.close();
        streams.current.delete(projectId);
        if (active.current) setMessage('L’account è in chiusura; il flusso è stato terminato.');
      },
    });
    streams.current.set(projectId, source);
  }, [applyEvent, applySnapshot, client]);

  useEffect(() => {
    void refreshTesterView();
  }, [refreshTesterView]);

  useEffect(() => {
    if (testerView?.active) void refreshTesterView();
  }, [projects, refreshTesterView, testerView?.active]);
  useEffect(() => {
    active.current = true;
    for (const project of initialProjects) {
      subscribeProject(project.projectId, project.asOfSeq);
    }
    const refreshProjects = () => {
      if (document.visibilityState !== 'visible') return;
      void refreshTesterView();
      void client.listProjects().then((listed) => {
        if (!active.current) return;
        setProjects((current) => {
          const currentById = new Map(current.map((project) => [project.projectId, project]));
          return listed.map((project) => {
            const currentProject = currentById.get(project.projectId);
            return currentProject && currentProject.asOfSeq > project.asOfSeq ? currentProject : project;
          });
        });
        for (const project of listed) {
          subscribeProject(project.projectId, project.asOfSeq);
        }
      }).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', refreshProjects);
    return () => {
      active.current = false;
      document.removeEventListener('visibilitychange', refreshProjects);
      for (const stream of streams.current.values()) stream.close();
      streams.current.clear();
    };
  }, [client, initialProjects, refreshTesterView, subscribeProject]);


  async function toggleTesterView() {
    if (!testerView) return;
    setBusy(true);
    try {
      setTesterView(await client.setTesterView({ active: !testerView.active }));
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile cambiare la vista tester.');
    } finally {
      setBusy(false);
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const command = pending ?? { commandId: newCommandId(), name: name.trim() };
    if (!command.name) return;
    setPending(command);
    setBusy(true);
    setMessage('Invio del comando…');
    try {
      const receipt = await client.createProject(command);
      setPending(null);
      setName('');
      setMessage('Comando accettato. Creazione del progetto in corso.');
      subscribeProject(receipt.projectId, receipt.seq - 1);
    } catch (error) {
      if (error instanceof MentatApiError && (error.code === 'stale' || error.code === 'conflict' || error.code === 'command_id_reused')) {
        setPending(null);
        setMessage(error.code === 'stale'
          ? 'Questa scheda non era aggiornata. Lo stato è stato rifiutato; ricarica prima di riprovare.'
          : error.code === 'command_id_reused'
            ? 'Questo identificatore è già stato usato con dati diversi. La bozza non è stata applicata.'
            : 'Conflitto: lo stato già confermato ha priorità. La bozza non è stata applicata.');
      } else {
        const detail = error instanceof MentatApiError ? error.message : 'Il comando non è stato confermato. Riprova.';
        setMessage(detail);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Mentat</h1>
      <p>Accesso effettuato come {account.email}.</p>
      <p><a href="/account">Account e accessi</a></p>
      {account.isAdmin && <p><a href="/admin">Amministrazione</a></p>}

      {testerView && (
        <section aria-label="Vista tester" data-testid="tester-view-panel">
          <h2>Vista tester</h2>
          <p role="status">{testerView.active ? 'Vista tester accesa.' : 'Vista tester spenta.'}</p>
          <button
            type="button"
            aria-label={testerView.active ? 'Spegni vista tester' : 'Accendi vista tester'}
            aria-pressed={testerView.active}
            data-testid="tester-view-toggle"
            disabled={busy}
            onClick={() => void toggleTesterView()}
          >
            {testerView.active ? 'Spegni vista tester' : 'Accendi vista tester'}
          </button>
          {testerView.panel && (
            <div>
              <h3>Diagnostica per la schermata</h3>
              <dl>
                <dt>Fase</dt>
                <dd><code>{testerView.panel.phase}</code></dd>
                <dt>Schermata</dt>
                <dd><code>{testerView.panel.screen}</code></dd>
                <dt>Account titolare</dt>
                <dd><code>{testerView.panel.accountId}</code></dd>
              </dl>
              <h4>Progetti della schermata</h4>
              {testerView.panel.projects.length === 0 ? <p>Nessun progetto.</p> : (
                <ul>
                  {testerView.panel.projects.map((project) => (
                    <li key={project.projectId}>
                      <code>{project.projectId}</code> — {project.status} — sequenza {project.asOfSeq}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      )}
      <h2>Crea un progetto vuoto</h2>
      <form onSubmit={submit}>
        <label htmlFor="project-name">Nome progetto</label>
        <input
          id="project-name"
          name="name"
          value={pending?.name ?? name}
          onChange={(event) => setName(event.target.value)}
          disabled={busy || pending !== null}
          required
          maxLength={100}
        />
        <button type="submit" data-testid="create-project" disabled={busy}>
          {pending ? 'Riprova creazione' : 'Crea progetto'}
        </button>
      </form>
      <p role="status" aria-live="polite">{message}</p>
      <h2>Progetti</h2>
      {projects.length === 0 ? <p>Nessun progetto.</p> : (
        <ul>
          {projects.map((project) => (
            <li key={project.projectId}>
              <strong>{project.name}</strong> — {project.status === 'ready' ? 'Pronto' : project.status === 'creating' ? 'Creazione in corso' : 'Creazione non riuscita'}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
