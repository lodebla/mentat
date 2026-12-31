import type { LearningSession, ProjectSnapshot } from '@mentat/contract';

function latestPausedStudy(sessions: readonly LearningSession[], accepts: (nodeId: string) => boolean): LearningSession | undefined {
  let latest: LearningSession | undefined;
  for (const session of sessions) {
    if (session.status !== 'suspended' || session.kind !== 'study' || !accepts(session.nodeId)) continue;
    if (!latest || (session.suspendedAt ?? '') > (latest.suspendedAt ?? '')) latest = session;
  }
  return latest;
}

/**
 * The session that choosing a node resumes: the study session suspended there, the latest one if several. A suspended review session is
 * never resumed this way (start_review reopens it): with no study session to resume, the node gets a new study session.
 */
export function suspendedStudySession(sessions: readonly LearningSession[], nodeId: string): LearningSession | undefined {
  return latestPausedStudy(sessions, (id) => id === nodeId);
}

type Concept = { readonly id: string; readonly title: string };
export type StudyStep = {
  readonly nodeId: string;
  readonly title: string;
  readonly source: 'active' | 'paused' | 'pretest' | 'learning' | 'available';
};

/** One destination for the project, the pretest and the conversation. The first choice consumes the advice; it is not a bookmark. */
export function nextStudyStep(
  concepts: readonly Concept[],
  focus: Pick<ProjectSnapshot['focus'], 'activeSessionId' | 'sessions' | 'availability'>,
  pretest?: Pick<NonNullable<ProjectSnapshot['pretest']>, 'status' | 'proposal' | 'selectedConceptId'>,
): StudyStep | null {
  const active = focus.sessions.find((session) => session.sessionId === focus.activeSessionId && session.kind === 'study');
  if (active) return { nodeId: active.nodeId, title: concepts.find(({ id }) => id === active.nodeId)?.title ?? active.nodeId, source: 'active' };

  const advice = pretest?.status === 'concluded' && pretest.selectedConceptId === null ? pretest.proposal : null;
  const readiness = new Map(focus.availability.map((entry) => [entry.conceptId, entry]));
  const eligible = focus.sessions.length ? new Map<string, Concept>() : null;
  let begun: Concept | undefined;
  let open: Concept | undefined;
  let recommended: Concept | undefined;
  for (const concept of concepts) {
    const entry = readiness.get(concept.id);
    if (!entry || entry.availability === 'locked' || entry.progress === 'learned') continue;
    if (concept.id === advice?.conceptId) return { nodeId: concept.id, title: concept.title, source: 'pretest' };
    eligible?.set(concept.id, concept);
    if (entry.progress === 'learning') begun ??= concept;
    if (entry.availability === 'available') open ??= concept;
    if (entry.recommendation) recommended ??= concept;
  }
  if (eligible) {
    const paused = latestPausedStudy(focus.sessions, (id) => eligible.has(id));
    if (paused) return { nodeId: paused.nodeId, title: eligible.get(paused.nodeId)!.title, source: 'paused' };
  }
  const next = begun ?? open ?? recommended;
  return next ? { nodeId: next.id, title: next.title, source: begun ? 'learning' : 'available' } : null;
}

/** A matching node and version can also belong to a review started in another tab. Only a study session fulfills this request. */
export function studyOpening(request: { readonly nodeId: string; readonly atVersion: number }, version: number, step: StudyStep | null) {
  if (version < request.atVersion) return 'pending';
  return version === request.atVersion && step?.source === 'active' && step.nodeId === request.nodeId ? 'open' : 'discard';
}
