'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectEvent, ProjectSnapshot, TesterOperationsView } from '@mentat/contract';
import { observeCommands, type MentatClient } from '@mentat/sdk';
import {
  QA_FIELDS, QA_ID_FIELDS, QA_LOG_LIMIT, commandEntry, factEntry, operationsEntries, panelValues, resyncEntry, screenOf, valueText, type QaEntry,
} from './qa-log';

/** An entry with its arrival number: a stable key, so a full log does not rewrite (and re-announce) every row when the oldest leaves. */
interface KeyedEntry { readonly key: number; readonly entry: QaEntry }

interface QaState {
  readonly entries: readonly KeyedEntry[];
  /** Per project, the last sequence the stream delivered. */
  readonly seq: ReadonlyMap<string, number>;
  /** Per project, the last command this page sent. */
  readonly commands: ReadonlyMap<string, string>;
  /** Per project, how many facts and realignments arrived: the operations are read again when it moves. */
  readonly revisions: ReadonlyMap<string, number>;
}

export interface QaLog {
  readonly state: QaState;
  readonly fact: (event: ProjectEvent) => void;
  readonly resync: (projectId: string, reason: string) => void;
  readonly operations: (projectId: string, view: TesterOperationsView) => void;
}

const EMPTY: QaState = { entries: [], seq: new Map(), commands: new Map(), revisions: new Map() };
const bump = (revisions: ReadonlyMap<string, number>, projectId: string) => new Map(revisions).set(projectId, (revisions.get(projectId) ?? 0) + 1);

/**
 * I20: the event log of the tester view, live while the view is on and empty otherwise. Every entry is also one structured console line
 * (`{"mentat":"qa",...}`) with its correlation identifiers. Its methods are stable, so the project streams can call them.
 */
export function useQaLog(active: boolean): QaLog {
  const [state, setState] = useState<QaState>(EMPTY);
  const activeRef = useRef(active);
  activeRef.current = active;
  /** Per project, the operations already logged. */
  const seen = useRef(new Map<string, Set<string>>());
  /** Arrival number of the next entry. */
  const nextKey = useRef(0);

  const methods = useMemo(() => {
    const push = (entries: readonly QaEntry[], update: (current: QaState) => Partial<QaState> = () => ({})) => {
      if (!activeRef.current) return;
      for (const entry of entries) console.info(JSON.stringify(entry.record));
      const keyed = entries.map((entry) => ({ key: nextKey.current++, entry }));
      setState((current) => ({ ...current, ...update(current), entries: [...current.entries, ...keyed].slice(-QA_LOG_LIMIT) }));
    };
    return {
      push,
      // With the view off nothing is built: no entry, no console line.
      fact: (event: ProjectEvent) => {
        if (!activeRef.current) return;
        push([factEntry(event)], (current) => ({
          seq: new Map(current.seq).set(event.projectId, Math.max(current.seq.get(event.projectId) ?? 0, event.seq)),
          revisions: bump(current.revisions, event.projectId),
        }));
      },
      resync: (projectId: string, reason: string) => {
        if (!activeRef.current) return;
        push([resyncEntry(projectId, reason)], (current) => ({ revisions: bump(current.revisions, projectId) }));
      },
      operations: (projectId: string, view: TesterOperationsView) => {
        if (!activeRef.current) return;
        const known = seen.current.get(projectId);
        const keys = known ?? new Set<string>();
        seen.current.set(projectId, keys);
        push(operationsEntries(projectId, view, keys, known === undefined));
      },
    };
  }, []);

  useEffect(() => {
    if (!active) {
      seen.current.clear();
      setState(EMPTY);
      return;
    }
    return observeCommands((exchange) => methods.push([commandEntry(exchange)], (current) => (
      exchange.phase === 'sent' && exchange.projectId ? { commands: new Map(current.commands).set(exchange.projectId, exchange.commandId) } : {}
    )));
  }, [active, methods]);

  return useMemo(() => ({ state, fact: methods.fact, resync: methods.resync, operations: methods.operations }), [state, methods]);
}

/**
 * The screen panel and the event log; only rendered with the tester view on. `dialogProjectId` is the project whose modal view is open:
 * the surface is then rendered inside that modal and describes its study.
 */
export function QaSurface({ log, client, snapshots, dialogProjectId }: { log: QaLog; client: MentatClient; snapshots: ReadonlyMap<string, ProjectSnapshot>; dialogProjectId: string | null }) {
  const [hash, setHash] = useState('');
  const [operations, setOperations] = useState<{ projectId: string; view: TesterOperationsView } | null>(null);
  const [copied, setCopied] = useState('');
  const announcement = useRef<number>(undefined);
  useEffect(() => {
    const read = () => setHash(window.location.hash);
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);
  useEffect(() => {
    const pending = announcement;
    return () => window.clearTimeout(pending.current);
  }, []);
  const screen = screenOf(hash, new Set(snapshots.keys()), dialogProjectId);
  const projectId = screen.kind === 'today' ? null : screen.projectId;
  const revision = projectId ? log.state.revisions.get(projectId) ?? 0 : 0;
  const { operations: logOperations } = log;

  // The operations of the project on screen are read at once when this surface has none for it (opening the screen, or the surface
  // mounted again when the study dialog opens or closes), then again shortly after its facts: never on «Oggi».
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!projectId) return;
    let current = true;
    const timer = setTimeout(() => {
      void client.getTesterOperations(projectId).then((view) => {
        if (!current) return;
        loadedFor.current = projectId;
        setOperations({ projectId, view });
        logOperations(projectId, view);
      }).catch(() => undefined);
    }, loadedFor.current === projectId ? 400 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [client, logOperations, projectId, revision]);

  const values = panelValues(
    screen,
    projectId ? snapshots.get(projectId) : undefined,
    { seq: projectId ? log.state.seq.get(projectId) : undefined, commandId: projectId ? log.state.commands.get(projectId) : undefined },
    operations && operations.projectId === projectId ? operations.view : null,
  );

  // The status is emptied first, so the same outcome twice in a row is announced again.
  function announce(text: string) {
    window.clearTimeout(announcement.current);
    setCopied('');
    announcement.current = window.setTimeout(() => setCopied(text), 100);
  }
  function copy(field: string, text: string) {
    // Outside https and localhost the browser has no clipboard API: the value stays selectable and the reason is said.
    const clipboard: Clipboard | undefined = navigator.clipboard;
    if (!clipboard) {
      announce(`Copia di ${field} non disponibile in questa pagina (serve https o localhost): seleziona il valore e copialo a mano.`);
      return;
    }
    clipboard.writeText(text).then(() => announce(`${field} copiato negli appunti.`), () => announce(`Copia di ${field} non riuscita.`));
  }
  const count = log.state.entries.length;

  return <>
    <section aria-label="Diagnostica della schermata" data-testid="qa-panel">
      <h3>Diagnostica della schermata</h3>
      <dl>
        {QA_FIELDS.map((field) => {
          const value = values[field];
          return <div key={field}>
            <dt>{field}</dt>
            <dd>
              <code data-testid={`qa-value-${field}`}>{valueText(value)}</code>
              {QA_ID_FIELDS[field] && value.state === 'present' && <> <button type="button" data-testid={`qa-copy-${field}`} aria-label={`Copia ${field}`}
                onClick={() => copy(field, value.value)}>
                Copia
              </button></>}
            </dd>
          </div>;
        })}
      </dl>
      <p aria-live="polite" data-testid="qa-copy-status">{copied}</p>
    </section>
    <section aria-label="Registro eventi" data-testid="qa-event-log">
      <h3>Registro eventi</h3>
      <p data-testid="qa-event-count">{count === 1 ? '1 voce' : `${count} voci`}{count >= QA_LOG_LIMIT ? `, le più vecchie oltre ${QA_LOG_LIMIT} sono uscite dal registro` : ''}.</p>
      <ol role="log" aria-label="Voci del registro eventi">
        {log.state.entries.map(({ key, entry }) => <li key={key} data-testid="qa-log-entry" data-kind={entry.kind}>{entry.text}</li>)}
      </ol>
    </section>
  </>;
}
