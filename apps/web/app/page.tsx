'use client';

import { FormEvent, useEffect, useMemo, useState } from 'react';
import type { ProjectEvent, ProjectSummary, Session, TelemetryPreferences } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { TelemetrySettings } from './telemetry-settings';

interface PendingCommand {
  readonly commandId: string;
  readonly name: string;
}

export default function HomePage() {
  const client = useMemo(() => new MentatClient(), []);
  const [account, setAccount] = useState<Session | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryPreferences | null>(null);
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([]);
  const [name, setName] = useState('');
  const [pending, setPending] = useState<PendingCommand | null>(null);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    let authenticated = false;
    const streams: EventSource[] = [];
    void (async () => {
      try {
        const session = await client.getSession();
        authenticated = true;
        if (!active) return;
        setAccount(session);
        if (session.passwordChangeRequired) return;
        const choices = await client.getTelemetryPreferences();
        if (!active) return;
        setTelemetry(choices);
        if (choices.requiresChoice) return;
        const listed = await client.listProjects();
        if (!active) return;
        setProjects(listed);
        for (const project of listed) {
          if (project.status === 'creating') {
            streams.push(client.subscribeProject(project.projectId, project.asOfSeq, (event) => applyEvent(event)));
          }
        }
      } catch {
        if (active && !authenticated) setAccount(null);
        else if (active) setMessage('Le scelte telemetriche non sono disponibili.');
      } finally {
        if (active) setLoading(false);
      }
    })();

    function applyEvent(event: ProjectEvent) {
      const summary: ProjectSummary = {
        projectId: event.data.projectId,
        name: event.data.name,
        status: event.data.status,
        asOfSeq: event.data.asOfSeq,
      };
      setProjects((current) => [summary, ...current.filter((project) => project.projectId !== summary.projectId)]);
      if (event.type === 'project_created') {
        setMessage(`Progetto creato: ${event.data.name}.`);
      } else if (event.type === 'project_creation_failed') {
        setMessage(`Creazione non riuscita: ${event.data.name}.`);
      }
    }

    return () => {
      active = false;
      for (const stream of streams) stream.close();
    };
  }, [client]);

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
      const stream = client.subscribeProject(receipt.projectId, receipt.seq, (update) => {
        const summary: ProjectSummary = {
          projectId: update.data.projectId,
          name: update.data.name,
          status: update.data.status,
          asOfSeq: update.data.asOfSeq,
        };
        setProjects((current) => [summary, ...current.filter((project) => project.projectId !== summary.projectId)]);
        if (update.type === 'project_created') {
          setMessage(`Progetto creato: ${update.data.name}.`);
          stream.close();
        } else if (update.type === 'project_creation_failed') {
          setMessage(`Creazione non riuscita: ${update.data.name}.`);
          stream.close();
        }
      });
    } catch (error) {
      const detail = error instanceof MentatApiError ? error.message : 'Il comando non è stato confermato. Riprova.';
      setMessage(detail);
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return <main><h1>Mentat</h1><p role="status">Caricamento sessione…</p></main>;
  }
  if (!account) {
    return (
      <main>
        <h1>Mentat</h1>
        <p>Accedi con il tuo account per continuare.</p>
        <p><a href="/login">Accedi</a> · <a href="/bootstrap">Configura il primo account</a></p>
      </main>
    );
  }
  if (account.passwordChangeRequired) {
    return (
      <main>
        <h1>Mentat</h1>
        <h2>È richiesta una nuova password</h2>
        <p>La password temporanea consente solo di aggiornare la password. Gli altri accessi sono stati chiusi.</p>
        <a href="/account">Scegli una nuova password e controlla gli accessi</a>
      </main>
    );
  }


  if (!telemetry) {
    return <main><h1>Mentat</h1><p role="status">{message || 'Le scelte telemetriche non sono disponibili.'}</p><a href="/telemetry">Apri le preferenze telemetriche</a></main>;
  }
  if (telemetry.requiresChoice) {
    return (
      <TelemetrySettings
        initial={telemetry}
        required
        onSaved={(saved) => {
          setTelemetry(saved);
          if (!saved.requiresChoice) window.location.reload();
        }}
      />
    );
  }

  return (
    <main>
      <h1>Mentat</h1>
      <p>Accesso effettuato come {account.email}.</p>
      {account.isTestAccount && <p>Account di prova: resta escluso da Qualità, Contenuti e metriche di prodotto.</p>}
      <p><a href="/telemetry">Preferenze telemetriche</a></p>
      <p><a href="/account">Account e accessi</a></p>
      {account.isAdmin && <p><a href="/admin">Amministrazione</a></p>}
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
