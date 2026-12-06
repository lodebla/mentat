'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { PROVIDER_ROLE_NAMES, PROVIDER_SIMULATION_OUTCOMES, type ArmedProviderSimulations, type ProjectEvent, type ProjectSnapshot, type ProviderSimulationOutcome, type TestClock, type TestProjectResetReceipt, type TesterOperationsView, type TutorTrace, type TutorTraceStep } from '@mentat/contract';
import { newCommandId, observeCommands, type MentatClient } from '@mentat/sdk';
import {
  QA_FIELDS, QA_ID_FIELDS, QA_LOG_LIMIT, armedUntilText, commandEntry, factEntry, operationsEntries, panelValues, resetEntry, resetReportText, resyncEntry, screenOf, simulationEntry, simulationScopeText, simulationsCancelledEntry,
  testClockEntry, valueText, type QaEntry,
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
  /** I21: a simulation the page armed or cancelled. */
  readonly simulation: (entry: QaEntry) => void;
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
      simulation: (entry: QaEntry) => push([entry]),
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

  return useMemo(() => ({ state, fact: methods.fact, resync: methods.resync, operations: methods.operations, simulation: methods.simulation }), [state, methods]);
}

const STEP_WORDS: Readonly<Record<TutorTraceStep['kind'], string>> = {
  prompt: 'Prompt', tool_call: 'Strumento chiamato', rejected_arguments: 'Argomenti rifiutati', code_block: 'Bloccato dal codice', correction: 'Correzione del loop', raw_output: 'Risposta grezza',
};
const SIMULATION_LABELS: Readonly<Record<ProviderSimulationOutcome, string>> = {
  provider_failure: 'Simula un guasto del provider', timeout: 'Simula un timeout', quota_exhausted: 'Simula la quota esaurita',
};

/**
 * The screen panel and the event log; only rendered with the tester view on. `dialogProjectId` is the project whose modal view is open:
 * the surface is then rendered inside that modal and describes its study. On the study it also shows the Tutor's turn trace (I21), with
 * «Copia diagnostica» and the download of the session's trace; on a test account (`simulations`) the simulations of provider outcomes.
 */
export function QaSurface({ log, client, snapshots, dialogProjectId, simulations }: { log: QaLog; client: MentatClient; snapshots: ReadonlyMap<string, ProjectSnapshot>; dialogProjectId: string | null; simulations: boolean }) {
  const [hash, setHash] = useState('');
  const [operations, setOperations] = useState<{ projectId: string; view: TesterOperationsView } | null>(null);
  const [trace, setTrace] = useState<TutorTrace | null>(null);
  const [simulationRole, setSimulationRole] = useState<'tutor' | 'reviewer'>('tutor');
  const [simulationStatus, setSimulationStatus] = useState('');
  const [armed, setArmed] = useState<{ projectId: string; view: ArmedProviderSimulations } | null>(null);
  const [copied, setCopied] = useState('');
  // I23: the test clock of a test account, the advance being typed, and the reset of the project on screen (asked, then confirmed).
  const [testClock, setTestClock] = useState<TestClock | null>(null);
  const [advanceDays, setAdvanceDays] = useState('');
  const [clockStatus, setClockStatus] = useState('');
  const [resetAsked, setResetAsked] = useState(false);
  const [resetReport, setResetReport] = useState<TestProjectResetReceipt | null>(null);
  const [resetStatus, setResetStatus] = useState('');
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
  useEffect(() => {
    if (!simulations) return;
    let current = true;
    void client.getTestClock().then((value) => { if (current) setTestClock(value); }).catch(() => undefined);
    return () => { current = false; };
  }, [client, simulations]);
  const screen = screenOf(hash, new Set(snapshots.keys()), dialogProjectId);
  const projectId = screen.kind === 'today' ? null : screen.projectId;
  const revision = projectId ? log.state.revisions.get(projectId) ?? 0 : 0;
  const { operations: logOperations, simulation: logSimulation } = log;
  const sessionId = screen.kind === 'study' ? snapshots.get(screen.projectId)?.focus.activeSessionId ?? null : null;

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

  // I21: the trace of the active session, read shortly after the project's facts, as the operations.
  useEffect(() => {
    if (!projectId || !sessionId) return;
    let current = true;
    const timer = setTimeout(() => {
      void client.getTesterTrace(projectId, sessionId).then((value) => { if (current) setTrace(value); }).catch(() => undefined);
    }, 400);
    return () => { current = false; clearTimeout(timer); };
  }, [client, projectId, sessionId, revision]);
  const shownTrace = trace && trace.projectId === projectId && trace.sessionId === sessionId ? trace : null;
  const lastTurn = shownTrace?.turns.at(-1);

  const values = panelValues(
    screen,
    projectId ? snapshots.get(projectId) : undefined,
    { seq: projectId ? log.state.seq.get(projectId) : undefined, commandId: projectId ? log.state.commands.get(projectId) : undefined, testClock: simulations ? testClock ?? undefined : undefined },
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
  // «Copia diagnostica»: the state the surface shows, in the very words it shows (identity, versions, sequence), with the log's records.
  const diagnostics = () => JSON.stringify({
    mentat: 'qa-diagnostics',
    values: Object.fromEntries(QA_FIELDS.map((field) => [field, valueText(values[field])])),
    trace: shownTrace ? { sessionId: shownTrace.sessionId, expired: shownTrace.expired, turns: shownTrace.turns.length } : null,
    log: log.state.entries.map(({ entry }) => entry.record),
  }, null, 2);
  async function simulate(outcome: ProviderSimulationOutcome) {
    if (!projectId) return;
    setSimulationStatus('');
    try {
      const receipt = await client.simulateProviderOutcome({ commandId: newCommandId(), projectId, role: simulationRole, outcome });
      logSimulation(simulationEntry(receipt));
      setSimulationStatus(`${SIMULATION_LABELS[outcome]}: ${armedUntilText(receipt.expiresAt)}, vedi il registro.`);
      setArmed({ projectId, view: await client.getArmedSimulations(projectId) });
    } catch {
      setSimulationStatus(`${SIMULATION_LABELS[outcome]}: rifiutata dal server.`);
    }
  }
  async function cancelSimulations() {
    if (!projectId) return;
    try {
      setArmed({ projectId, view: await client.cancelSimulations(projectId) });
      logSimulation(simulationsCancelledEntry(projectId));
      setSimulationStatus('Simulazioni annullate: le prossime invocazioni sono reali.');
    } catch {
      setSimulationStatus('Annullamento non riuscito.');
    }
  }
  const shownArmed = armed && armed.projectId === projectId ? armed.view.armed : [];
  async function advanceClock() {
    const days = Number(advanceDays);
    if (!Number.isInteger(days) || days < 1 || days > 400) {
      setClockStatus('Scrivi un numero intero di giorni fra 1 e 400.');
      return;
    }
    setClockStatus('');
    try {
      const receipt = await client.advanceTestClock({ commandId: newCommandId(), days });
      logSimulation(testClockEntry(receipt));
      setTestClock({ offsetDays: receipt.offsetDays, now: receipt.now });
      setAdvanceDays('');
      setClockStatus(`Orologio di prova avanzato di ${days} giorni: ora +${receipt.offsetDays} giorni. Scadenze e piano di oggi seguono questo orologio.`);
    } catch {
      setClockStatus('Avanzamento rifiutato dal server.');
    }
  }
  async function resetProject() {
    if (!projectId) return;
    setResetAsked(false);
    setResetStatus('');
    try {
      const receipt = await client.resetTestProject({ commandId: newCommandId(), projectId });
      logSimulation(resetEntry(receipt));
      setResetReport(receipt);
    } catch {
      setResetStatus('Azzeramento rifiutato dal server.');
    }
  }
  const shownReset = resetReport && resetReport.projectId === projectId ? resetReport : null;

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
      <p role="status" aria-label="Esito della copia" data-testid="qa-copy-status">{copied}</p>
      <button type="button" data-testid="qa-copy-diagnostics" onClick={() => copy('JSON di diagnostica', diagnostics())}>Copia diagnostica</button>
    </section>
    <section aria-label="Registro eventi" data-testid="qa-event-log">
      <h3>Registro eventi</h3>
      <p data-testid="qa-event-count">{count === 1 ? '1 voce' : `${count} voci`}{count >= QA_LOG_LIMIT ? `, le più vecchie oltre ${QA_LOG_LIMIT} sono uscite dal registro` : ''}.</p>
      <ol role="log" aria-label="Voci del registro eventi">
        {log.state.entries.map(({ key, entry }) => <li key={key} data-testid="qa-log-entry" data-kind={entry.kind}>{entry.text}</li>)}
      </ol>
    </section>
    {projectId && sessionId && <section aria-label="Traccia del turno" data-testid="qa-trace">
      <h3>Traccia del turno</h3>
      <p data-testid="qa-trace-status">{!shownTrace ? 'Traccia in lettura.'
        : `${lastTurn ? `Ultimo turno ${lastTurn.turnId}, stato ${lastTurn.status}; ` : 'Nessun turno con traccia; '}turni con traccia nella sessione: ${shownTrace.turns.length}.${shownTrace.expired ? ' Registro tecnico non disponibile per i turni conclusi da più di 90 giorni: traccia, prompt e risposta grezza sono scaduti.' : ''}`}</p>
      {lastTurn && <ol aria-label="Passi dell’ultimo turno">
        {lastTurn.steps.map((step, index) => <li key={`${step.providerAttemptId}-${index}`} data-testid="qa-trace-step" data-kind={step.kind}>
          {STEP_WORDS[step.kind]} (invocazione {step.attempt}{step.simulated ? ', simulata' : ''}){step.tool ? `: ${step.tool}` : ''}{step.reason ? `, motivo ${step.reason}` : ''}
          {step.credential && `, credenziale ${step.credential.kind} che termina con ${step.credential.last4}, collegata il ${step.credential.linkedAt}`}
          {step.text && <pre>{step.text}</pre>}
        </li>)}
      </ol>}
      <a data-testid="qa-download-trace" href={client.testerTraceDownloadPath(projectId, sessionId)} download>Scarica la traccia della sessione</a>
    </section>}
    {simulations && projectId && <section aria-label="Simulazioni" data-testid="qa-simulations">
      <h3>Simulazioni</h3>
      <label>Ruolo simulato{' '}
        <select data-testid="qa-simulation-role" value={simulationRole} onChange={(event) => setSimulationRole(event.target.value === 'reviewer' ? 'reviewer' : 'tutor')}>
          <option value="tutor">{PROVIDER_ROLE_NAMES.tutor}</option>
          <option value="reviewer">{PROVIDER_ROLE_NAMES.reviewer}</option>
        </select>
      </label>
      <p data-testid="qa-simulation-scope">{simulationScopeText(simulationRole)}</p>
      {PROVIDER_SIMULATION_OUTCOMES.map((outcome) => <button key={outcome} type="button" data-testid={`qa-simulate-${outcome}`} onClick={() => void simulate(outcome)}>{SIMULATION_LABELS[outcome]}</button>)}
      <p role="status" aria-label="Esito della simulazione" data-testid="qa-simulation-status">{simulationStatus}</p>
      <ul aria-label="Simulazioni armate" data-testid="qa-simulations-armed">
        {shownArmed.map((entry) => <li key={entry.simulationId}>{SIMULATION_LABELS[entry.outcome]} ({entry.role === 'tutor' ? 'Tutor' : 'Reviewer'}), invocazioni rimaste {entry.remaining}, {armedUntilText(entry.expiresAt)}</li>)}
      </ul>
      {shownArmed.length > 0 && <button type="button" data-testid="qa-simulations-cancel" onClick={() => void cancelSimulations()}>Annulla le simulazioni armate</button>}
    </section>}
    {simulations && <section aria-label="Orologio di prova" data-testid="qa-test-clock">
      <h3>Orologio di prova</h3>
      <p>Sposta in avanti il tempo dello studio di questo account di prova (scadenze, piano di oggi, finestre di ritenzione, rientro). L’istanza e gli altri account restano sull’orologio vero; l’orologio di prova non torna indietro.</p>
      <label>Giorni da avanzare{' '}
        <input type="number" inputMode="numeric" min={1} max={400} step={1} data-testid="qa-advance-days" value={advanceDays} onChange={(event) => setAdvanceDays(event.target.value)} />
      </label>
      <button type="button" data-testid="qa-advance-clock" onClick={() => void advanceClock()}>Avanza l’orologio</button>
      <p role="status" aria-label="Esito dell’orologio di prova" data-testid="qa-advance-status">{clockStatus}</p>
    </section>}
    {simulations && projectId && <section aria-label="Azzeramento del progetto" data-testid="qa-reset">
      <h3>Azzeramento del progetto</h3>
      <p>Riporta il progetto alla roadmap approvata per ripetere un percorso: rimuove esercizi, evidenze e valutazioni, sessioni, conversazione, memoria, piani di review, Elo, casi di riferimento, test-out, pretest, riassunti, artefatti, lavori aperti e simulazioni armate; restano progetto, obiettivo, performance, roadmap, repository, esercizi già preparati e la spesa registrata del provider. Lo storico dei fatti del progetto non viene riscritto. Nessun altro progetto o account cambia.</p>
      <button type="button" data-testid="qa-reset-project" aria-expanded={resetAsked} onClick={() => { setResetAsked(true); setResetStatus(''); }}>Azzera il progetto</button>
      {resetAsked && <>
        <p>Confermi l’azzeramento? I dati rimossi non tornano.</p>
        <button type="button" data-testid="qa-reset-confirm" onClick={() => void resetProject()}>Conferma l’azzeramento</button>
        <button type="button" data-testid="qa-reset-cancel" onClick={() => setResetAsked(false)}>Annulla</button>
      </>}
      <p role="status" aria-label="Esito dell’azzeramento" data-testid="qa-reset-status">{resetStatus}</p>
      {shownReset && <p data-testid="qa-reset-report">{resetReportText(shownReset)} Lo studio aperto mostra ancora lo stato precedente finché non lo riapri o ricarichi la pagina.</p>}
    </section>}
  </>;
}
