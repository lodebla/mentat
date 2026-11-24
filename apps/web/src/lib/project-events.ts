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
function withSessionKindsIn(type: string, data: unknown): unknown {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
  const focus = 'focus' in data ? data.focus : undefined;
  return {
    ...data,
    ...(type === 'session_switched' && 'sessions' in data ? { sessions: withSessionKinds(data.sessions) } : {}),
    ...(focus && typeof focus === 'object' && 'sessions' in focus ? { focus: { ...focus, sessions: withSessionKinds(focus.sessions) } } : {}),
  };
}

const REMOVED_SELECTION_FIELDS = ['recallDue', 'hardCeiling'];

/**
 * Facts stored before the public selection record dropped the recall and the ceiling still carry them (the tester reads them from the
 * stored decision now): they are read without, wherever an exercise view sits in the fact, so the history and the stream stay readable.
 */
function withoutRemovedSelectionFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(withoutRemovedSelectionFields);
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (value === null || typeof value !== 'object') return value;
  let changed = false;
  const entries = Object.entries(value).map(([key, entry]): [string, unknown] => {
    let next = withoutRemovedSelectionFields(entry);
    if (key === 'selection' && next !== null && typeof next === 'object' && !Array.isArray(next) && REMOVED_SELECTION_FIELDS.some((field) => field in (next as object))) {
      next = Object.fromEntries(Object.entries(next).filter(([field]) => !REMOVED_SELECTION_FIELDS.includes(field)));
    }
    if (next !== entry) changed = true;
    return [key, next];
  });
  return changed ? Object.fromEntries(entries) : value;
}

const REVIEW_VIEW_EVENT_TYPES = ['review_started', 'review_advanced', 'review_completed'];

/** A review session view recorded before V04 has no mode: every review was then the ordinary one. */
function withReviewMode(view: unknown): unknown {
  if (view === null || typeof view !== 'object' || Array.isArray(view) || 'mode' in view || !('reviewId' in view) || !('planDay' in view)) return view;
  return { ...view, mode: 'ordinary' };
}

/**
 * Review facts and stored snapshots written before V04 carry the review session without `mode`: they are read as the ordinary review
 * they were, at the top of a review fact and under `review` in a snapshot, so the history and the stream stay readable.
 */
function withHistoricalReviewMode(type: string, data: unknown): unknown {
  if (REVIEW_VIEW_EVENT_TYPES.includes(type)) return withReviewMode(data);
  if (data === null || typeof data !== 'object' || Array.isArray(data) || !('review' in data)) return data;
  const review = withReviewMode(data.review);
  return review === data.review ? data : { ...data, review };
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
    data: withHistoricalReviewMode(row.event_type, withSessionKindsIn(row.event_type, withoutRemovedSelectionFields(row.data))),
  };
  return Value.Check(ProjectEventSchema, event) ? (event as ProjectEvent) : null;
}

export function confirmedProjectEvent(event: ProjectEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function controlEvent(type: 'resync' | 'client_outdated' | 'closed', data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}
