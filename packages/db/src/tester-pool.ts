import type { Pool, PoolClient } from 'pg';
import { poolSignal, type PoolItemObservation, type PoolSignalThresholds } from '@mentat/engine';
import type { FailedReplacementView, PoolItemDiagnostic, TargetReview, TesterPoolDiagnosticsView } from '@mentat/contract';
import { readEvidenceValidity, readProjectEvidence } from './learning-progress';
import { inTesterSnapshot } from './tester-elo';

export type TesterPoolDiagnosticsOutcome = { kind: 'ok'; view: TesterPoolDiagnosticsView } | { kind: 'forbidden' } | { kind: 'not_found' };

interface PreparationRow {
  work_id: string; target_id: string; target_revision: string; level: 1 | 2 | 3; status: 'pending' | 'admitted' | 'hold' | 'failed'; item_id: string | null;
  failure: string | null; replaces_item_id: string | null; retry_of_work_id: string | null; band: PoolItemDiagnostic['band']; purpose: 'study' | 'pretest_probe';
}

/** Peers share target × revision × level × band and purpose: a pretest probe is compared with probes only. */
const keyOf = (row: { target_id: string; target_revision: string; level: number; band: unknown; purpose: string }) => JSON.stringify([row.target_id, row.target_revision, row.level, row.band, row.purpose]);

export interface ErrorEvidence { readonly itemId: string; readonly targetId: string; readonly targetRevision: string; readonly answeredAt: number }

/**
 * The openings on the learner's request that followed an error on each item. A grant records the prerequisite targets (and revisions) it was asked on and when it was
 * granted; what it follows are the valid, non-pass evidences of those targets answered by then, on whichever item. The evidences it cites as support are not the measure: the
 * producer cites the first valid attempt of each target, which can be a pass at a lower level followed by the errors that made the learner ask. One grant counts once for an item.
 */
export async function requestedOpeningsAfterErrors(client: PoolClient, projectId: string, errors: readonly ErrorEvidence[]): Promise<Map<string, number>> {
  const grants = await client.query<{ fact: { grantedAt?: string; scope?: { prerequisiteTargetRevisions?: { targetId: string; revision: string }[] } } }>(
    `SELECT fact FROM learning_concessions WHERE project_id = $1 AND fact_type = 'RelaxedUnlock' AND fact->>'reason' = 'learner_request'`, [projectId]);
  const counts = new Map<string, number>();
  for (const { fact } of grants.rows) {
    const grantedAt = Date.parse(fact.grantedAt ?? '');
    const scope = fact.scope?.prerequisiteTargetRevisions ?? [];
    const items = new Set(errors.filter((error) => error.answeredAt <= grantedAt && scope.some(({ targetId, revision }) => targetId === error.targetId && revision === error.targetRevision)).map((error) => error.itemId));
    for (const itemId of items) counts.set(itemId, (counts.get(itemId) ?? 0) + 1);
  }
  return counts;
}

/**
 * The pool of a project as the tester reads it (I05), in one snapshot: every admitted item with its retirement and lineage, the valid non-contested evidences that stay on it, the
 * questions asked about its text, and (for an active one) the statistical signal against the other active items of the same target × revision × level × band. Held or failed
 * replacements with their reason, and the targets under review with the chain. Nothing here retires an item, changes the selection or starts a generation.
 */
export async function readTesterPoolDiagnostics(pool: Pool, accountId: string, projectId: string, thresholds: PoolSignalThresholds): Promise<TesterPoolDiagnosticsOutcome> {
  const outcome = await inTesterSnapshot(pool, accountId, projectId, async (client): Promise<TesterPoolDiagnosticsView> => {
    const preparations = (await client.query<PreparationRow>(
      `SELECT ep.work_id, ep.target_id, ep.target_revision, ep.level, ep.status, ep.item_id, ep.failure, ep.replaces_item_id, ep.retry_of_work_id, ep.final_item->>'difficultyBand' AS band, ep.purpose
       FROM exercise_preparations ep JOIN work_items w ON w.id = ep.work_id WHERE ep.project_id = $1 ORDER BY w.accepted_seq`, [projectId])).rows;
    const retirements = new Map((await client.query<{ item_id: string; reason: 'revision_changed' | 'contested' | 'manual' | 'source_archived'; note: string | null; retired_at: Date; new_revision: string | null }>(
      'SELECT item_id, reason, note, retired_at, new_revision FROM exercise_item_retirements WHERE project_id = $1', [projectId])).rows.map((row) => [row.item_id, row]));

    // The evidence an item keeps is the one nothing has contested or invalidated (`activeEvidenceIds`, the same as the snapshot's `retirement.evidenceIds`); what
    // a retired item keeps is the same evidence: retiring never excludes any. The signals measure fewer: one given after a clarification is practice without a
    // measure (spec Esercizi, «Osservazioni escluse»; E11), out of the pass rates and of the errors the openings follow.
    const evidence = await readProjectEvidence(client, projectId);
    const validity = await readEvidenceValidity(client, projectId, evidence);
    const valid = evidence.filter((entry) => (validity.get(entry.id) ?? 'active') === 'active');
    const evidencesOf = new Map<string, typeof valid>();
    for (const entry of valid) evidencesOf.set(entry.poolItemId, [...(evidencesOf.get(entry.poolItemId) ?? []), entry]);
    const measured = valid.filter((entry) => !entry.afterClarification);
    const errors = measured.filter((entry) => entry.verdict !== 'pass').map((entry): ErrorEvidence => ({ itemId: entry.poolItemId, targetId: entry.targetId, targetRevision: entry.targetRevision, answeredAt: Date.parse(entry.answeredAt) }));
    const openings = await requestedOpeningsAfterErrors(client, projectId, errors);

    const clarifications = await client.query<{ item_id: string; exercise_id: string; round: number; question: string; asked_at: Date }>(
      `SELECT a.item->>'itemId' AS item_id, c.exercise_id, c.round, c.question, c.asked_at FROM exercise_clarifications c JOIN exercise_administrations a ON a.id = c.exercise_id
       WHERE c.project_id = $1 ORDER BY c.asked_at, c.exercise_id, c.round`, [projectId]);

    const admitted = preparations.filter((row) => row.status === 'admitted' && row.item_id !== null);
    const observation = (itemId: string): PoolItemObservation => {
      const entries = (evidencesOf.get(itemId) ?? []).filter((entry) => !entry.afterClarification);
      return { evidences: entries.length, passes: entries.filter((entry) => entry.verdict === 'pass').length, requestedOpenings: openings.get(itemId) ?? 0 };
    };
    const active = admitted.filter((row) => !retirements.has(row.item_id!));
    const replacedBy = new Map(preparations.filter((row) => row.status === 'admitted' && row.item_id && row.replaces_item_id).map((row) => [row.replaces_item_id!, row.item_id!]));

    const items: PoolItemDiagnostic[] = admitted.map((row) => {
      const itemId = row.item_id!;
      const retirement = retirements.get(itemId);
      const asked = clarifications.rows.filter((entry) => entry.item_id === itemId);
      const peers = retirement ? [] : active.filter((other) => other.item_id !== itemId && keyOf(other) === keyOf(row)).map((other) => observation(other.item_id!));
      return {
        itemId, workId: row.work_id, targetId: row.target_id, targetRevision: row.target_revision, level: row.level, band: row.band,
        status: retirement ? 'retired' : 'active',
        ...(row.replaces_item_id ? { replacesItemId: row.replaces_item_id } : {}),
        ...(replacedBy.has(itemId) ? { replacedByItemId: replacedBy.get(itemId)! } : {}),
        ...(retirement ? { retirement: { reason: retirement.reason, note: retirement.note, retiredAt: retirement.retired_at.toISOString(), newRevision: retirement.new_revision } } : {}),
        activeEvidenceIds: (evidencesOf.get(itemId) ?? []).map((entry) => entry.id),
        ...(retirement ? {} : { signal: poolSignal(observation(itemId), peers, thresholds) }),
        clarifications: { count: asked.length, entries: asked.map((entry) => ({ exerciseId: entry.exercise_id, round: entry.round, question: entry.question, askedAt: entry.asked_at.toISOString() })) },
      };
    });

    // A replacement stays «sostituzione non riuscita» with its reason until a retry of it exists; the band is the one of the item it replaces.
    const bandOf = new Map(admitted.map((row) => [row.item_id!, row.band]));
    const failedReplacements: FailedReplacementView[] = preparations.filter((row) => (row.status === 'hold' || row.status === 'failed') && row.replaces_item_id).map((row) => ({
      workId: row.work_id, replacesItemId: row.replaces_item_id!, targetId: row.target_id, targetRevision: row.target_revision, level: row.level, band: bandOf.get(row.replaces_item_id!) ?? null,
      status: row.status as 'hold' | 'failed', failure: row.failure, ...(row.retry_of_work_id ? { retryOfWorkId: row.retry_of_work_id } : {}),
      retried: preparations.some((other) => other.retry_of_work_id === row.work_id),
    }));

    const reviews = await client.query<{ target_id: string; target_revision: string; level: 1 | 2 | 3; chain: TargetReview['chain']; marked_at: Date }>(
      'SELECT target_id, target_revision, level, chain, marked_at FROM target_reviews WHERE project_id = $1 ORDER BY marked_at, target_id', [projectId]);
    const targetReviews: TargetReview[] = reviews.rows.map((row) => ({ targetId: row.target_id, targetRevision: row.target_revision, level: row.level, threshold: row.chain.length, chain: row.chain, markedAt: row.marked_at.toISOString() }));

    // Only the three public thresholds cross the boundary: the configuration may carry other fields, and the contract admits no more.
    return { thresholds: { calibrated: false, minEvidence: thresholds.minEvidence, minGapPoints: thresholds.minGapPoints, minRequestedOpenings: thresholds.minRequestedOpenings }, items, failedReplacements, targetReviews };
  });
  return outcome.kind === 'ok' ? { kind: 'ok', view: outcome.value } : outcome;
}
