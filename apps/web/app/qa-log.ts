import { providerRoleName, type ExerciseView, type ProjectEvent, type ProjectSnapshot, type ProviderSimulationReceipt, type TestClock, type TestClockReceipt, type TestProjectResetReceipt, type TesterOperationsView } from '@mentat/contract';
import type { CommandExchange } from '@mentat/sdk';

/**
 * I20: the tester's QA surface on the integrated screens. Every entry and every panel value is made of identifiers, sequences, versions and
 * codes only: never the learner's text, a solution, a criterion or a provider's message.
 */
export type QaKind = 'command' | 'receipt' | 'sse' | 'resync' | 'job' | 'invocation' | 'silence_cap' | 'no_content' | 'total_duration' | 'quota' | 'simulation';
export type QaRecord = { readonly mentat: 'qa'; readonly kind: QaKind } & Readonly<Record<string, string | number | null | Readonly<Record<string, string>>>>;
export interface QaEntry { readonly kind: QaKind; readonly text: string; readonly record: QaRecord }

/** The entries the log keeps on screen; older ones leave it (the console keeps every line). */
export const QA_LOG_LIMIT = 300;

const statusWords: Readonly<Record<number, string>> = { 200: 'completato', 202: 'accettato', 409: 'conflitto' };

export function commandEntry(exchange: CommandExchange): QaEntry {
  const where = exchange.projectId ? `, progetto ${exchange.projectId}` : '';
  if (exchange.phase === 'sent') {
    return {
      kind: 'command',
      text: `Comando ${exchange.command} inviato: commandId ${exchange.commandId}${where}.`,
      record: { mentat: 'qa', kind: 'command', command: exchange.command, commandId: exchange.commandId, projectId: exchange.projectId },
    };
  }
  const details = [
    exchange.seq !== null ? `seq ${exchange.seq}` : '',
    exchange.workId ? `workId ${exchange.workId}` : '',
    exchange.code ? `codice ${exchange.code}` : '',
  ].filter(Boolean).join(', ');
  return {
    kind: 'receipt',
    text: `Ricevuta ${exchange.status} (${statusWords[exchange.status] ?? 'rifiutato'}) per ${exchange.command}: commandId ${exchange.commandId}${where}${details ? `, ${details}` : ''}.`,
    record: {
      mentat: 'qa', kind: 'receipt', command: exchange.command, commandId: exchange.commandId, projectId: exchange.projectId,
      status: exchange.status, code: exchange.code, workId: exchange.workId, seq: exchange.seq,
    },
  };
}

/** A confirmed fact of the project stream: its type, sequence, causing command and references, never its data. */
export function factEntry(event: ProjectEvent): QaEntry {
  const refs = Object.entries(event.refs).map(([name, id]) => `${name} ${id}`).join(', ');
  return {
    kind: 'sse',
    text: `Evento ${event.type}, seq ${event.seq}: progetto ${event.projectId}${event.causedBy ? `, comando ${event.causedBy}` : ''}${refs ? `, ${refs}` : ''}.`,
    record: { mentat: 'qa', kind: 'sse', type: event.type, seq: event.seq, projectId: event.projectId, commandId: event.causedBy ?? null, refs: { ...event.refs } },
  };
}

export function resyncEntry(projectId: string, reason: string): QaEntry {
  return {
    kind: 'resync',
    text: `Riallineamento (resync, ${reason}): progetto ${projectId}, vista riletta dallo snapshot.`,
    record: { mentat: 'qa', kind: 'resync', projectId, reason },
  };
}

const OUTCOME_WORDS: Readonly<Record<ProviderSimulationReceipt['outcome'], string>> = {
  provider_failure: 'guasto del provider', timeout: 'timeout (tetto di silenzio)', quota_exhausted: 'quota esaurita',
};

/** I21: the granularity of a simulation in words: what it replaces, its expiry, and that everything is real again afterwards. */
export function simulationScopeText(role: ProviderSimulationReceipt['scope']['role']): string {
  return role === 'tutor'
    ? 'Ogni simulazione vale solo per la prossima invocazione del Tutor in questo progetto (anche il turno automatico dopo una valutazione): il provider non viene chiamato e l’esito segue il percorso del guasto reale. Guasto e timeout valgono una sola invocazione: la ripetizione automatica del turno è reale, quindi di solito il learner riceve comunque una risposta; la quota ferma il turno. Se nessuna invocazione la usa entro 15 minuti, o spegni la vista tester, si disarma. Altri progetti e account non cambiano.'
    : 'Ogni simulazione vale solo per il prossimo ciclo di valutazione del Reviewer in questo progetto (tutte le sue invocazioni, come un guasto reale che persiste; la quota ferma il ciclo alla prima): poi tutto torna reale e «Riprova» valuta davvero. Se nessuna valutazione la usa entro 15 minuti, o spegni la vista tester, si disarma. Altri progetti e account non cambiano.';
}

/** «armata fino alle HH:MM UTC», from an ISO instant. */
export const armedUntilText = (expiresAt: string): string => `armata fino alle ${expiresAt.slice(11, 16)} UTC`;

/** I21: a simulation the page armed, with its scope, its expiry and its effect in words. */
export function simulationEntry(receipt: ProviderSimulationReceipt): QaEntry {
  const { scope } = receipt;
  const target = scope.role === 'tutor' ? 'la prossima invocazione del Tutor' : `il prossimo ciclo di valutazione del Reviewer (${scope.invocations} invocazioni)`;
  return {
    kind: 'simulation',
    text: `Simulazione di ${OUTCOME_WORDS[receipt.outcome]} accettata (simulationId ${receipt.simulationId}, comando ${receipt.commandId}), ${armedUntilText(receipt.expiresAt)}: vale per ${target} nel progetto ${scope.projectId}, poi tutto torna reale.`,
    record: { mentat: 'qa', kind: 'simulation', projectId: scope.projectId, commandId: receipt.commandId, simulationId: receipt.simulationId, outcome: receipt.outcome, role: scope.role, invocations: scope.invocations, expiresAt: receipt.expiresAt },
  };
}

/** I21: the simulations of a project the page cancelled. */
export function simulationsCancelledEntry(projectId: string): QaEntry {
  return { kind: 'simulation', text: `Simulazioni del progetto ${projectId} annullate: le prossime invocazioni sono reali.`, record: { mentat: 'qa', kind: 'simulation', projectId, status: 'cancelled' } };
}

/** I23: the advance of the test clock, in words: it moves this test account's learning only. */
export function testClockEntry(receipt: TestClockReceipt): QaEntry {
  return {
    kind: 'simulation',
    text: `Orologio di prova avanzato di ${receipt.days} giorni (comando ${receipt.commandId}): ora +${receipt.offsetDays} giorni, ${receipt.now}. Vale solo per lo studio di questo account di prova; l’istanza e gli altri account restano sull’orologio vero.`,
    record: { mentat: 'qa', kind: 'simulation', commandId: receipt.commandId, testClockDays: receipt.days, testClockOffsetDays: receipt.offsetDays, testClockNow: receipt.now },
  };
}

export const RESET_WORDS: Readonly<Record<TestProjectResetReceipt['removed'][number], string>> = {
  exercises: 'esercizi', evidences: 'evidenze', evaluations: 'valutazioni', sessions: 'sessioni',
  conversation: 'conversazione', memory: 'memoria', review_plans: 'piani di review', elo: 'Elo', artifacts: 'artefatti', open_jobs: 'lavori aperti',
  simulations: 'simulazioni armate', reference_cases: 'casi di riferimento', test_out: 'test-out', pretest: 'pretest', summaries: 'riassunti',
};

/** I23: what a reset removed (with how many rows) and the state it restored, in words. */
export function resetReportText(receipt: TestProjectResetReceipt): string {
  const removed = receipt.removed.length > 0 ? receipt.removed.map((entry) => `${RESET_WORDS[entry]} (${receipt.removedCounts[entry] ?? 0})`).join(', ') : 'nulla';
  return `Progetto ${receipt.projectId} azzerato: rimossi ${removed}. Stato iniziale: roadmap approvata (versione ${receipt.roadmapVersion}), con obiettivo, performance, repository ed esercizi già preparati. La spesa del provider resta registrata (${receipt.providerAttemptsKept} invocazioni conservate senza contenuti).`;
}

export function resetEntry(receipt: TestProjectResetReceipt): QaEntry {
  return {
    kind: 'simulation',
    text: `${resetReportText(receipt)} Comando ${receipt.commandId}.`,
    record: { mentat: 'qa', kind: 'simulation', projectId: receipt.projectId, commandId: receipt.commandId, status: 'reset', initialState: receipt.initialState, roadmapVersion: receipt.roadmapVersion },
  };
}

/**
 * The entries a new reading of the operations adds: jobs, evaluation cycles (the runs of an evaluation job, one per state), invocations
 * of the cycles, quota refusals and silence ceilings not seen yet. `seen` holds the keys already logged and is updated; with `seed` the
 * current state is only remembered, so the log starts from the page's arrival.
 */
export function operationsEntries(projectId: string, view: TesterOperationsView, seen: Set<string>, seed: boolean): QaEntry[] {
  const entries: QaEntry[] = [];
  const add = (key: string, entry: () => QaEntry) => {
    if (seen.has(key)) return;
    seen.add(key);
    if (!seed) entries.push(entry());
  };
  // I21: what a QA simulation caused says so in words, and in the console record (`origin`).
  const simulatedWords = (simulated: true | undefined) => simulated ? ' (simulato)' : '';
  const origin = (simulated: true | undefined): Readonly<Record<string, string>> => simulated ? { origin: 'simulation' } : {};
  for (const job of [...view.jobs].reverse()) {
    add(`job:${job.workId}:${job.startedAt}:${job.outcome}`, () => ({
      kind: 'job',
      text: `Lavoro ${job.type} ${job.workId}${simulatedWords(job.simulated)}: esito ${job.outcome}, tentativi ${job.attempt}${job.interruptionReason ? `, interruzione ${job.interruptionReason}` : ''}.`,
      record: { mentat: 'qa', kind: 'job', projectId, workId: job.workId, type: job.type, outcome: job.outcome, attempt: job.attempt, interruptionReason: job.interruptionReason, ...origin(job.simulated) },
    }));
    // A Tutor turn refused for quota: its invocations are not listed by cycle, the turn says it.
    if (job.type === 'tutor_turn' && job.interruptionReason === 'quota_exhausted') {
      add(`quota:${job.workId}`, () => ({
        kind: 'quota',
        text: `Rifiuto di quota${simulatedWords(job.simulated)}: invocazione del Tutor nel turno ${job.workId} non eseguita, quota_exhausted.`,
        record: { mentat: 'qa', kind: 'quota', projectId, workId: job.workId, role: 'tutor', reason: 'quota_exhausted', ...origin(job.simulated) },
      }));
    }
  }
  for (const administration of view.administrations) {
    for (const cycle of administration.cycles) {
      add(`cycle:${cycle.cycleId}:${cycle.status}`, () => ({
        kind: 'job',
        text: `Ciclo di valutazione ${cycle.cycleId}, esercizio ${administration.exerciseId}: stato ${cycle.status}${cycle.failureReason ? `, motivo ${cycle.failureReason}` : ''}.`,
        record: { mentat: 'qa', kind: 'job', projectId, exerciseId: administration.exerciseId, evaluationRunId: cycle.cycleId, status: cycle.status, reason: cycle.failureReason },
      }));
      for (const invocation of cycle.invocations) {
        const correlation = { projectId, exerciseId: administration.exerciseId, evaluationRunId: cycle.cycleId, providerAttemptId: invocation.providerAttemptId, role: invocation.role };
        const where = `ciclo di valutazione ${cycle.cycleId}, esercizio ${administration.exerciseId}`;
        if (invocation.unavailability === 'quota_exhausted') {
          add(`quota:${invocation.providerAttemptId}`, () => ({
            kind: 'quota',
            text: `Rifiuto di quota${simulatedWords(invocation.simulated)}: invocazione ${invocation.providerAttemptId} (${providerRoleName(invocation.role)}) non eseguita, ${invocation.unavailability}; ${where}.`,
            record: { mentat: 'qa', kind: 'quota', ...correlation, reason: 'quota_exhausted', ...origin(invocation.simulated) },
          }));
        } else {
          add(`invocation:${invocation.providerAttemptId}:${invocation.status}`, () => ({
            kind: 'invocation',
            text: `Invocazione ${invocation.providerAttemptId} (${providerRoleName(invocation.role)})${simulatedWords(invocation.simulated)}: ${invocation.status}${invocation.cause ? `, causa ${invocation.cause}` : ''}; ${where}.`,
            record: { mentat: 'qa', kind: 'invocation', ...correlation, status: invocation.status, cause: invocation.cause, ...origin(invocation.simulated) },
          }));
        }
      }
    }
  }
  for (const problem of view.technicalProblems) {
    const { kind } = problem;
    if (kind !== 'silence_cap' && kind !== 'no_content' && kind !== 'total_duration') continue;
    const label = kind === 'silence_cap' ? 'Tetto di silenzio raggiunto' : kind === 'no_content' ? 'Nessun contenuto entro il tempo previsto' : 'Durata massima della chiamata raggiunta';
    add(`${kind}:${problem.workId}:${problem.occurredAt}`, () => ({
      kind,
      text: `${label}${simulatedWords(problem.simulated)}: lavoro ${problem.workId} interrotto${problem.reason ? `, ${problem.reason}` : ''}.`,
      record: { mentat: 'qa', kind, projectId, workId: problem.workId, reason: problem.reason, ...origin(problem.simulated) },
    }));
  }
  return entries;
}

export type QaScreen = { readonly kind: 'today' } | { readonly kind: 'study' | 'repository'; readonly projectId: string };

/**
 * The screen the dashboard shows, from its real state: the study of the project whose modal view is open (however it was opened: from
 * «Oggi», a node link or the project), otherwise the project in view (`#project-<id>`) or its Repository section (`#repository-<id>`),
 * otherwise «Oggi». Only the account's own projects count.
 */
export function screenOf(hash: string, ownProjects: ReadonlySet<string>, dialogProjectId: string | null = null): QaScreen {
  if (dialogProjectId && ownProjects.has(dialogProjectId)) return { kind: 'study', projectId: dialogProjectId };
  const match = /^#(project|repository)-([0-9a-f-]{36})(?:-(?:ripasso|progressi|esperienza|costi|obiettivi|sessioni))?$/i.exec(hash);
  if (!match || !ownProjects.has(match[2]!)) return { kind: 'today' };
  return { kind: match[1] === 'project' ? 'study' : 'repository', projectId: match[2]! };
}

export const QA_FIELDS = ['screen', 'phase', 'activationVersion', 'roadmapVersion', 'seq', 'asOfSeq',
  'projectId', 'sessionId', 'exerciseId', 'evidenceId', 'workId', 'evaluationRunId', 'providerAttemptId', 'commandId', 'testClock'] as const;
export type QaField = typeof QA_FIELDS[number];
export const QA_ID_FIELDS: Readonly<Partial<Record<QaField, true>>> = {
  projectId: true, sessionId: true, exerciseId: true, evidenceId: true, workId: true, evaluationRunId: true, providerAttemptId: true, commandId: true,
};

/** A value of the panel: present, «non applicabile» (the screen has no such object) or «mancante» (it should be there and is not). */
export type QaValue = { readonly state: 'present'; readonly value: string } | { readonly state: 'not_applicable' | 'missing' };

export interface QaCorrelation {
  /** The last sequence the stream delivered for the project. */
  readonly seq: number | undefined;
  /** The last command this page sent for the project. */
  readonly commandId: string | undefined;
  /** I23: the test clock of a test account, in words; absent on a real account. */
  readonly testClock?: TestClock | undefined;
}

/** I23: the test clock in words: the days ahead of the instance clock and the time it gives the account's learning. */
export const testClockText = (clock: TestClock): string => `+${clock.offsetDays} giorni, ora ${clock.now}`;

const NOT_APPLICABLE: QaValue = { state: 'not_applicable' };
const MISSING: QaValue = { state: 'missing' };
const present = (value: string | number | null | undefined, otherwise: QaValue = MISSING): QaValue =>
  value === null || value === undefined ? otherwise : { state: 'present', value: String(value) };

/** The exercise of the active session the study screen shows: the latest administered. */
export function currentExercise(snapshot: ProjectSnapshot): ExerciseView | undefined {
  const sessionId = snapshot.focus.activeSessionId;
  return sessionId ? (snapshot.exercises ?? []).findLast((exercise) => exercise.sessionId === sessionId) : undefined;
}

export function panelValues(screen: QaScreen, snapshot: ProjectSnapshot | undefined, correlation: QaCorrelation, operations: TesterOperationsView | null): Record<QaField, QaValue> {
  const values = Object.fromEntries(QA_FIELDS.map((field) => [field, NOT_APPLICABLE])) as Record<QaField, QaValue>;
  if (correlation.testClock) values.testClock = { state: 'present', value: testClockText(correlation.testClock) };
  if (screen.kind === 'today') return { ...values, screen: { state: 'present', value: 'Oggi' } };
  values.screen = { state: 'present', value: screen.kind === 'study' ? 'Studio' : 'Repository' };
  values.projectId = { state: 'present', value: screen.projectId };
  values.seq = present(correlation.seq);
  values.commandId = present(correlation.commandId);
  if (!snapshot) return { ...values, phase: MISSING, activationVersion: MISSING, asOfSeq: MISSING };
  values.activationVersion = present(snapshot.focus.activationVersion);
  values.roadmapVersion = present(snapshot.roadmap?.version, snapshot.roadmap ? MISSING : NOT_APPLICABLE);
  values.asOfSeq = present(snapshot.asOfSeq);
  if (screen.kind === 'repository') {
    const repository = snapshot.repositoryImport;
    const update = snapshot.repositoryUpdate;
    values.phase = repository ? present(update ? `${repository.status}, aggiornamento ${update.status}` : repository.status) : NOT_APPLICABLE;
    const job = operations?.jobs.find((entry) => entry.type === 'repository_import');
    values.workId = repository ? present(job?.workId) : NOT_APPLICABLE;
    return values;
  }
  // A project with no session yet has nothing to show here; a session is expected only once one is active.
  values.sessionId = present(snapshot.focus.activeSessionId, NOT_APPLICABLE);
  const exercise = currentExercise(snapshot);
  values.phase = present(exercise?.phase ?? snapshot.conversation?.status);
  if (!exercise) return values;
  values.exerciseId = { state: 'present', value: exercise.exerciseId };
  if (exercise.phase === 'awaiting_answer') return values;
  values.workId = present(exercise.workId);
  values.evaluationRunId = present(exercise.evaluationRunId);
  // The evidence exists once the evaluation closed: an evaluation closed without it (a technical error) leaves it missing.
  values.evidenceId = exercise.phase === 'evaluated' ? present(exercise.evidence.evidenceId) : exercise.phase === 'error' ? MISSING : NOT_APPLICABLE;
  const run = operations?.administrations.find((entry) => entry.exerciseId === exercise.exerciseId)?.cycles.find((cycle) => cycle.cycleId === exercise.evaluationRunId);
  // While the difficulty question is open the evaluation may not have called the provider yet: no invocation is expected then.
  values.providerAttemptId = present(run?.invocations.at(-1)?.providerAttemptId, exercise.phase === 'difficulty_pending' ? NOT_APPLICABLE : MISSING);
  return values;
}

export function valueText(value: QaValue): string {
  return value.state === 'present' ? value.value : value.state === 'missing' ? 'mancante' : 'non applicabile';
}
