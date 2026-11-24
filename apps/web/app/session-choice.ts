import type { LearningSession } from '@mentat/contract';

/**
 * The session that choosing a node resumes: the study session suspended there, the latest one if several. A suspended review session is
 * never resumed this way (start_review reopens it): with no study session to resume, the node gets a new study session.
 */
export function suspendedStudySession(sessions: readonly LearningSession[], nodeId: string): LearningSession | undefined {
  return sessions
    .filter((session) => session.nodeId === nodeId && session.status === 'suspended' && session.kind === 'study')
    .reduce<LearningSession | undefined>((latest, session) => !latest || (session.suspendedAt ?? '') > (latest.suspendedAt ?? '') ? session : latest, undefined);
}
