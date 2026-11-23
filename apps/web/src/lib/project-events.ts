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
    data: withoutRemovedSelectionFields(row.data),
  };
  return Value.Check(ProjectEventSchema, event) ? (event as ProjectEvent) : null;
}

export function confirmedProjectEvent(event: ProjectEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function controlEvent(type: 'resync' | 'client_outdated' | 'closed', data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}
