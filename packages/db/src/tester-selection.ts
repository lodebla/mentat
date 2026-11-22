import type { Pool } from 'pg';
import { explainSelection as explain, normalizeStoredSelection, type SelectionExplainable } from '@mentat/engine';
import type { TesterSelection, TesterSelectionBlock, TesterSelectionsView } from '@mentat/contract';
import { inTesterSnapshot } from './tester-elo';

export type TesterSelectionOutcome<T> = { kind: 'ok'; view: T } | { kind: 'forbidden' } | { kind: 'not_found' };

interface AdministrationRow { id: string; shown_at: Date; selection_decision: unknown }
interface BlockRow { id: string; decided_at: Date; tutor_turn_id: string | null; decision: unknown }

const administrationOrder = `ORDER BY (SELECT min(ev.seq) FROM project_events ev WHERE ev.project_id = a.project_id AND ev.event_type = 'exercise_administered' AND ev.refs->>'exerciseId' = a.id::text) NULLS LAST, a.shown_at, a.id`;

/** The explanation as the public contract types it (mutable arrays). */
/** A decision of any policy version is first read as stored: the first version nested its candidate and kept the band fallback only as a note. */
const explainSelection = (stored: unknown) => { const explained = explain(normalizeStoredSelection(stored)); return { ...explained, notes: [...explained.notes], steps: explained.steps.map((step) => ({ ...step })) }; };

const selectionOf = (row: AdministrationRow): TesterSelection => ({ exerciseId: row.id, shownAt: row.shown_at.toISOString(), ...explainSelection(row.selection_decision) });

/**
 * The reasons of the choices of a project, read by its owner with the tester view enabled and on. Every sentence is built from the decision stored
 * with the administration before the answer (or with the block that refused the exercise): nothing is read from what happened since, and Elo is
 * not part of it. Same access rule and the same snapshot as the Elo read.
 */
export async function readTesterSelections(pool: Pool, accountId: string, projectId: string): Promise<TesterSelectionOutcome<TesterSelectionsView>> {
  const outcome = await inTesterSnapshot(pool, accountId, projectId, async (client): Promise<TesterSelectionsView> => {
    const administrations = await client.query<AdministrationRow>(
      `SELECT a.id, a.shown_at, a.selection_decision FROM exercise_administrations a WHERE a.project_id = $1 AND a.selection_decision IS NOT NULL ${administrationOrder}`, [projectId]);
    const blocks = await client.query<BlockRow>('SELECT id, decided_at, tutor_turn_id, decision FROM exercise_selection_blocks WHERE project_id = $1 ORDER BY seq', [projectId]);
    return {
      selections: administrations.rows.map(selectionOf),
      blocks: blocks.rows.map((row): TesterSelectionBlock => ({ blockId: row.id, decidedAt: row.decided_at.toISOString(), tutorTurnId: row.tutor_turn_id, ...explainSelection(row.decision) })),
    };
  });
  return outcome.kind === 'ok' ? { kind: 'ok', view: outcome.value } : outcome;
}

export async function readTesterSelection(pool: Pool, accountId: string, projectId: string, exerciseId: string): Promise<TesterSelectionOutcome<TesterSelection>> {
  const outcome = await inTesterSnapshot(pool, accountId, projectId, async (client): Promise<TesterSelection | null> => {
    const found = await client.query<AdministrationRow>(
      'SELECT a.id, a.shown_at, a.selection_decision FROM exercise_administrations a WHERE a.project_id = $1 AND a.id = $2 AND a.selection_decision IS NOT NULL', [projectId, exerciseId]);
    return found.rows[0] ? selectionOf(found.rows[0]) : null;
  });
  if (outcome.kind !== 'ok') return outcome;
  return outcome.value ? { kind: 'ok', view: outcome.value } : { kind: 'not_found' };
}
