import { Value } from '@sinclair/typebox/value';
import { EXERCISE_FAILURE_MESSAGE, EXERCISE_RETRY_LABEL, ProjectEventSchema, type ProjectEvent } from '@mentat/contract';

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

type StoredObject = Record<string, unknown>;
const isStoredObject = (value: unknown): value is StoredObject => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * One object of a stored payload in the current contract, for the projections whose shape changed without a rewrite of the stored
 * facts (the history corpus checks them all, decisions/CORPUS.md):
 * - a selection record stored before the public record dropped the recall and the ceiling still carries them (the tester reads them
 *   from the stored decision now): they are read without;
 * - a node's availability before FIXR10 has no `reconfirmTargetIds`: it is read with none, which is what the interface showed then
 *   (revisions to reconfirm could already exist with R10, but the availability did not list them);
 * - a roadmap patch before R10 has no `appliedAt`/`appliedRoadmapVersion`: no patch could then be applied;
 * - an exercise view before E05 holds a numeric `targetRevision`: the same revision as text;
 * - an exercise error view before E10 holds `failure: { reason }`: the message and the retry label are the contract's fixed wording.
 */
function inCurrentShape(object: StoredObject): StoredObject {
  let next = object;
  const selection = next.selection;
  if (isStoredObject(selection) && REMOVED_SELECTION_FIELDS.some((field) => field in selection)) {
    next = { ...next, selection: Object.fromEntries(Object.entries(selection).filter(([field]) => !REMOVED_SELECTION_FIELDS.includes(field))) };
  }
  if ('conceptId' in next && 'isOpen' in next && 'availability' in next && !('reconfirmTargetIds' in next)) next = { ...next, reconfirmTargetIds: [] };
  if ('workId' in next && 'baseVersion' in next && 'operations' in next && (!('appliedAt' in next) || !('appliedRoadmapVersion' in next))) {
    next = { ...next, appliedAt: next.appliedAt ?? null, appliedRoadmapVersion: next.appliedRoadmapVersion ?? null };
  }
  if ('exerciseId' in next && 'phase' in next) {
    if (typeof next.targetRevision === 'number') next = { ...next, targetRevision: String(next.targetRevision) };
    if (next.phase === 'error' && isStoredObject(next.failure) && !('message' in next.failure)) {
      next = { ...next, failure: { ...next.failure, message: EXERCISE_FAILURE_MESSAGE, retryLabel: EXERCISE_RETRY_LABEL } };
    }
  }
  return next;
}

/** Every object of a stored payload, innermost first, through `inCurrentShape`; untouched branches keep their identity. */
function withHistoricalProjections(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(withHistoricalProjections);
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (!isStoredObject(value)) return value;
  let changed = false;
  const entries = Object.entries(value).map(([key, entry]): [string, unknown] => {
    const next = withHistoricalProjections(entry);
    if (next !== entry) changed = true;
    return [key, next];
  });
  return inCurrentShape(changed ? Object.fromEntries(entries) : value);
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
    data: withHistoricalReviewMode(row.event_type, withSessionKindsIn(row.event_type, withHistoricalProjections(row.data))),
  };
  return Value.Check(ProjectEventSchema, event) ? (event as ProjectEvent) : null;
}

export function confirmedProjectEvent(event: ProjectEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function controlEvent(type: 'resync' | 'client_outdated' | 'closed', data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}
