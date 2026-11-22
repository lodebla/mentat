import { Value } from '@sinclair/typebox/value';
import { ProjectEventSchema, type ProjectEvent } from '@mentat/contract';

export interface ProjectEventRow {
  seq: number;
  event_id: string;
  project_id: string;
  schema_version: number;
  session_id: string | null;
  event_type: string;
  occurred_at: Date;
  recorded_at: Date;
  caused_by: string | null;
  refs: Record<string, string>;
  data: Record<string, unknown>;
  support_deleted: boolean;
}

export function isProjectSnapshotEventType(type: string): boolean {
  return type === 'project_creation_accepted'
    || type === 'project_created'
    || type === 'project_archived'
    || type === 'project_creation_failed';
}

/** Sessions stored before V03 name no `kind`: every session was then a study session. */
function withSessionKinds(sessions: unknown): unknown {
  return Array.isArray(sessions)
    ? sessions.map((session: unknown) => session && typeof session === 'object' && !('kind' in session) ? { ...session, kind: 'study' } : session)
    : sessions;
}

/** A stored payload in the current contract: the sessions of a switch, and those of every project snapshot copy, get their kind. */
function currentEventData(type: string, data: Record<string, unknown>): Record<string, unknown> {
  const focus = data.focus;
  return {
    ...data,
    ...(type === 'session_switched' && 'sessions' in data ? { sessions: withSessionKinds(data.sessions) } : {}),
    ...(focus && typeof focus === 'object' && 'sessions' in focus ? { focus: { ...focus, sessions: withSessionKinds(focus.sessions) } } : {}),
  };
}

export function projectEventFromRow(row: ProjectEventRow): ProjectEvent | null {
  const event: unknown = {
    v: row.schema_version,
    seq: row.seq,
    eventId: row.event_id,
    projectId: row.project_id,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    type: row.event_type,
    occurredAt: row.occurred_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    ...(row.caused_by ? { causedBy: row.caused_by } : {}),
    refs: row.refs,
    ...(row.support_deleted ? { supportDeletionNote: 'supporto cancellato su richiesta' } : {}),
    data: currentEventData(row.event_type, row.data),
  };
  return Value.Check(ProjectEventSchema, event) ? (event as ProjectEvent) : null;
}

export function confirmedProjectEvent(event: ProjectEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function controlEvent(type: 'resync' | 'client_outdated' | 'closed', data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}
