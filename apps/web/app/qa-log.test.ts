import { describe, expect, it } from 'vitest';
import type { ProjectEvent, ProjectSnapshot, TesterOperationsView } from '@mentat/contract';
import { commandEntry, factEntry, operationsEntries, panelValues, screenOf, valueText, type QaField, type QaValue } from './qa-log';

const projectId = '00000000-0000-4000-8000-0000000000a1';
const sessionId = '00000000-0000-4000-8000-0000000000b1';
const exerciseId = '00000000-0000-4000-8000-0000000000c1';
const workId = '00000000-0000-4000-8000-0000000000d1';
const runId = '00000000-0000-4000-8000-0000000000e1';
const secondRunId = '00000000-0000-4000-8000-0000000000e2';
const commandId = '01900000-0000-7000-8000-000000000001';
const attempt = (id: string, status: 'rejected' | 'received', unavailability: string | null) => ({
  providerAttemptId: `00000000-0000-4000-8000-0000000000f${id}`, role: 'reviewer', status, unavailability, cause: null, startedAt: '2026-02-01T08:00:00.000Z', durationMs: 10,
});
const operations: TesterOperationsView = {
  longestTutorStreak: null,
  latencies: [], providerRejections: { rateLimited: 0, quota: 1 }, artifactChecks: [], artifactGenerations: [], turns: [],
  jobs: [{ workId, type: 'exercise_evaluation', priority: 1, slot: 'interactive', slotNumber: 1, attempt: 1, queuedAt: null, startedAt: '2026-02-01T08:00:00.000Z', finishedAt: null, outcome: 'succeeded', interruptionReason: null, technicalDetails: 'available' }],
  administrations: [{ exerciseId, cycles: [
    { cycleId: runId, status: 'error', failureReason: 'quota_exhausted', startedAt: '2026-02-01T08:00:00.000Z', closedAt: null, invocations: [attempt('1', 'rejected', 'quota_exhausted')], technicalDetails: 'available' },
    { cycleId: secondRunId, status: 'evaluated', failureReason: null, startedAt: '2026-02-01T08:01:00.000Z', closedAt: null, invocations: [attempt('2', 'received', null)], technicalDetails: 'available' },
  ] }],
  technicalProblems: [{ kind: 'silence_cap', occurredAt: '2026-02-01T08:02:00.000Z', workId, reason: 'silence' }],
};
const exerciseBase = { exerciseId, projectId, sessionId, targetId: 't1', targetRevision: '1', version: 1 };
const snapshotWith = (exercise: object): ProjectSnapshot => ({
  projectId, topic: 'Join', goal: null, status: 'ready', asOfSeq: 41, createdAt: '2026-02-01T08:00:00.000Z', updatedAt: '2026-02-01T08:00:00.000Z',
  repositorySource: null, repositoryImport: { status: 'completed', url: 'local:repo', reference: null, availableReferences: [] },
  focus: { projectId, activationVersion: 3, activeSessionId: sessionId, sessions: [], availability: [], access: [] },
  roadmap: { version: 2 }, exercises: [{ ...exerciseBase, ...exercise }],
} as unknown as ProjectSnapshot);
const submitted = { answer: { kind: 'text', text: 'riservata' }, answeredAt: '2026-02-01T08:00:00.000Z', workId, evaluationRunId: runId, difficulty: { status: 'closed', choice: 'easy' } };
const texts = (values: Record<QaField, QaValue>) => Object.fromEntries(Object.entries(values).map(([field, value]) => [field, valueText(value)]));

describe('I20 QA panel values', () => {
  it('reads the screen from the hash, only for the account’s own projects', () => {
    const own = new Set([projectId]);
    expect(screenOf(`#project-${projectId}`, own)).toEqual({ kind: 'study', projectId });
    expect(screenOf(`#repository-${projectId}`, own)).toEqual({ kind: 'repository', projectId });
    expect(screenOf(`#project-${sessionId}`, own)).toEqual({ kind: 'today' });
    expect(screenOf('', own)).toEqual({ kind: 'today' });
  });

  it('takes the study from the open modal view, however it was opened, before the hash', () => {
    const own = new Set([projectId]);
    expect(screenOf('', own, projectId)).toEqual({ kind: 'study', projectId });
    expect(screenOf(`#repository-${projectId}`, own, projectId)).toEqual({ kind: 'study', projectId });
    expect(screenOf('#nodo/joins', own, projectId)).toEqual({ kind: 'study', projectId });
    expect(screenOf('', own, sessionId)).toEqual({ kind: 'today' });
  });

  it('says «non applicabile» for a session not started yet and an invocation not expected yet', () => {
    const correlation = { seq: 40, commandId };
    const noSession = { ...snapshotWith({ phase: 'awaiting_answer' }), exercises: [] } as ProjectSnapshot;
    const withoutSession = { ...noSession, focus: { ...noSession.focus, activeSessionId: null } } as ProjectSnapshot;
    expect(texts(panelValues({ kind: 'study', projectId }, withoutSession, correlation, null))).toMatchObject({ sessionId: 'non applicabile' });
    const pending = texts(panelValues({ kind: 'study', projectId }, snapshotWith({ ...submitted, evaluationRunId: secondRunId, phase: 'difficulty_pending' }), correlation, { ...operations, administrations: [] }));
    expect(pending).toMatchObject({ providerAttemptId: 'non applicabile' });
  });

  it('tells «non applicabile» from «mancante» along the exercise', () => {
    const correlation = { seq: 40, commandId };
    expect(texts(panelValues({ kind: 'today' }, undefined, correlation, null))).toMatchObject({ screen: 'Oggi', projectId: 'non applicabile', exerciseId: 'non applicabile', seq: 'non applicabile' });
    const open = texts(panelValues({ kind: 'study', projectId }, snapshotWith({ phase: 'awaiting_answer', shownAt: '2026-02-01T08:00:00.000Z' }), correlation, operations));
    expect(open).toMatchObject({ screen: 'Studio', phase: 'awaiting_answer', exerciseId, sessionId, activationVersion: '3', roadmapVersion: '2', seq: '40', asOfSeq: '41', evidenceId: 'non applicabile', workId: 'non applicabile', commandId });
    const failed = texts(panelValues({ kind: 'study', projectId }, snapshotWith({ ...submitted, phase: 'error', failure: {} }), correlation, operations));
    expect(failed).toMatchObject({ evidenceId: 'mancante', evaluationRunId: runId, workId, providerAttemptId: operations.administrations[0]!.cycles[0]!.invocations[0]!.providerAttemptId });
    const withoutOperations = texts(panelValues({ kind: 'study', projectId }, snapshotWith({ ...submitted, phase: 'error', failure: {} }), { seq: undefined, commandId: undefined }, null));
    expect(withoutOperations).toMatchObject({ providerAttemptId: 'mancante', seq: 'mancante', commandId: 'mancante' });
  });

  it('shows the import phase and job on the Repository screen, with no exercise', () => {
    const repository = texts(panelValues({ kind: 'repository', projectId }, snapshotWith({ phase: 'awaiting_answer' }), { seq: 1, commandId: undefined },
      { ...operations, jobs: [{ ...operations.jobs[0]!, type: 'repository_import' }] }));
    expect(repository).toMatchObject({ screen: 'Repository', phase: 'completed', workId, exerciseId: 'non applicabile', sessionId: 'non applicabile' });
  });
});

describe('I20 event log entries', () => {
  it('logs commands and receipts with ids and codes only', () => {
    const sent = commandEntry({ phase: 'sent', command: 'send_tutor_message', commandId, projectId });
    expect(sent.record).toEqual({ mentat: 'qa', kind: 'command', command: 'send_tutor_message', commandId, projectId });
    const refused = commandEntry({ phase: 'received', command: 'send_tutor_message', commandId, projectId, status: 409, code: 'stale', workId: null, seq: null });
    expect(refused.text).toMatch(/^Ricevuta 409 \(conflitto\) per send_tutor_message: commandId .*codice stale/);
  });

  it('logs a fact by type, sequence, command and references, never its data', () => {
    const event = { v: 1, seq: 7, eventId: workId, projectId, occurredAt: '', recordedAt: '', causedBy: commandId, refs: { exerciseId }, type: 'exercise_answer_submitted', data: { answer: 'riservata' } } as unknown as ProjectEvent;
    const entry = factEntry(event);
    expect(entry.record).toEqual({ mentat: 'qa', kind: 'sse', type: 'exercise_answer_submitted', seq: 7, projectId, commandId, refs: { exerciseId } });
    expect(JSON.stringify(entry)).not.toContain('riservata');
  });

  it('starts from the state found, then adds each job, evaluation cycle state, invocation, quota refusal and silence ceiling once', () => {
    const seen = new Set<string>();
    expect(operationsEntries(projectId, { ...operations, administrations: [], jobs: [], technicalProblems: [] }, seen, true)).toEqual([]);
    const entries = operationsEntries(projectId, operations, seen, false);
    expect(entries.map((entry) => entry.kind)).toEqual(['job', 'job', 'quota', 'job', 'invocation', 'silence_cap']);
    // The quota cycle has no invocation that ran: its run is named by its own job entry.
    expect(entries[1]!.text).toMatch(new RegExp(`${runId}.*stato error, motivo quota_exhausted`));
    expect(entries[1]!.record).toMatchObject({ kind: 'job', evaluationRunId: runId, exerciseId, status: 'error' });
    expect(entries[2]!.text).toMatch(/non eseguita/);
    expect(entries[2]!.record).toMatchObject({ evaluationRunId: runId, exerciseId });
    expect(entries[3]!.text).toContain(secondRunId);
    expect(entries[5]!.text).toMatch(/^Tetto di silenzio/);
    expect(operationsEntries(projectId, operations, seen, false)).toEqual([]);
    const closed = { ...operations, administrations: [{ exerciseId, cycles: [{ ...operations.administrations[0]!.cycles[1]!, status: 'error' as const, failureReason: 'invalid_output' }] }] };
    expect(operationsEntries(projectId, closed, seen, false).map((entry) => entry.text)).toEqual([`Ciclo di valutazione ${secondRunId}, esercizio ${exerciseId}: stato error, motivo invalid_output.`]);
  });

  it('distinguishes no content from a call that ran too long even at the same instant', () => {
    const problems = (['no_content', 'total_duration'] as const).map((kind) => ({ ...operations.technicalProblems[0]!, kind }));
    const entries = operationsEntries(projectId, { ...operations, administrations: [], jobs: [], technicalProblems: problems }, new Set(), false);
    expect(entries.map((entry) => entry.record.kind)).toEqual(['no_content', 'total_duration']);
    expect(entries[0]!.text).toContain('Nessun contenuto');
    expect(entries[1]!.text).toContain('Durata massima');
  });
});
