import type { ProjectSnapshot } from '@mentat/contract';

/**
 * The heading of a session in the consumption panel. Two sessions on the same node (the learner activated it twice, or a review ran on it) are told apart by what the snapshot
 * knows of each: its kind, when it started and whether it is the active one. A session the snapshot no longer lists is told by the start of its id.
 */
export function costSessionTitle(sessions: ProjectSnapshot['focus']['sessions'], sessionId: string): string {
  const session = sessions.find((entry) => entry.sessionId === sessionId);
  if (!session) return `Sessione non più in elenco (${sessionId.slice(0, 8)})`;
  const started = new Date(session.startedAt).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'UTC' });
  return `Sessione di ${session.kind === 'review' ? 'ripasso' : 'studio'} sul nodo ${session.nodeId}, iniziata il ${started} UTC, ${session.status === 'active' ? 'attiva' : 'in pausa'}`;
}
