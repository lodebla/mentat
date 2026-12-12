import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { retirementsForRoadmapEffects, type ExerciseDifficultyBand, type ItemRetirementReason, type RoadmapPatchEffect } from '@mentat/engine';
import { appendProjectEvent, completedReceipt, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { isTargetUnderReview, requestItemReplacement } from './exercise-preparations';

/**
 * Definitive retirement of pool items (§7). A retirement is a fact kept beside the immutable item: the item, its versions and its evidences
 * are untouched, administrations already open keep their own copy of the item, and nothing reinstates the item. Every retirement queues at
 * most one replacement preparation; a held or failed replacement is never retried by itself.
 */

interface PoolRow {
  work_id: string; item_id: string; target_id: string; target_revision: string; level: 1 | 2 | 3;
  unlock_ordinal: number | null; band: ExerciseDifficultyBand | null;
}

const poolRows = (client: Pool | PoolClient, projectId: string, where: string, parameters: unknown[]) => client.query<PoolRow>(
  `SELECT work_id, item_id, target_id, target_revision, level, unlock_ordinal, final_item->>'difficultyBand' AS band
   FROM exercise_preparations WHERE project_id = $1 AND status = 'admitted' AND item_id IS NOT NULL AND ${where} ORDER BY completed_at, work_id`, [projectId, ...parameters]);

interface RoadmapTarget { id: string; revision: string; statement: string }

async function approvedTarget(client: PoolClient, projectId: string, targetId: string): Promise<{ version: number; target: RoadmapTarget } | null> {
  const roadmap = await client.query<{ version: number; proposal: { targets: RoadmapTarget[] } }>(`SELECT version, proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId]);
  const target = roadmap.rows[0]?.proposal.targets.find(({ id }) => id === targetId);
  return roadmap.rows[0] && target ? { version: roadmap.rows[0].version, target } : null;
}

interface Retirement {
  accountId: string; projectId: string; now: Date; causedBy: string | null; replacementCommandId: string;
  reason: ItemRetirementReason; note: string | null; newRevision: string | null; item: PoolRow; queueReplacement?: boolean;
}

/**
 * The pool slot an item stands for: its own ordinal, or the one of the nearest item it replaces. A manual replacement takes no ordinal of its
 * own (the retired item still holds the slot on the same revision), but it fills that slot: a revision change must hand the slot on, or the
 * pool scheduler sees it free and prepares one item more than the slots need.
 */
async function poolSlot(client: PoolClient, projectId: string, item: PoolRow): Promise<number | null> {
  if (item.unlock_ordinal !== null) return item.unlock_ordinal;
  const chain = await client.query<{ unlock_ordinal: number }>(
    `WITH RECURSIVE chain AS (
       SELECT item_id, unlock_ordinal, replaces_item_id, 0 AS depth FROM exercise_preparations WHERE project_id = $1 AND item_id = $2
       UNION ALL
       SELECT p.item_id, p.unlock_ordinal, p.replaces_item_id, chain.depth + 1 FROM exercise_preparations p JOIN chain ON p.project_id = $1 AND p.item_id = chain.replaces_item_id)
     SELECT unlock_ordinal FROM chain WHERE unlock_ordinal IS NOT NULL ORDER BY depth LIMIT 1`,
    [projectId, item.item_id]);
  return chain.rows[0]?.unlock_ordinal ?? null;
}

/**
 * Work that no public command asked for (a replacement item, the automatic update of «Impara Mentat» at startup) is identified by a fresh
 * UUID in the version 7 shape the event envelope requires for `causedBy`, because the events of that work name the identity as their cause.
 */
export function systemCommandId(now: Date): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now.getTime(), 0, 6);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Caller holds the project lock. Returns null when the item was already retired (nothing happens, nothing is queued). */
async function retireItem(client: PoolClient, input: Retirement): Promise<{ replacementWorkId: string | null } | null> {
  const { item } = input;
  const inserted = await client.query(
    `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, new_revision, retired_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (project_id, item_id) DO NOTHING`,
    [input.projectId, item.item_id, item.work_id, input.reason, input.note, item.target_id, item.target_revision, item.level, input.newRevision, input.now]);
  if (!inserted.rowCount) return null;
  // The replacement is for the revision that is relevant to the event: the new one for a revision change, otherwise the current one.
  const current = await approvedTarget(client, input.projectId, item.target_id);
  if (input.newRevision !== null && current && current.target.revision !== input.newRevision) throw new Error('The approved roadmap does not carry the new target revision yet.');
  let replacementWorkId: string | null = null;
  // E18: no replacement is generated on a key under review, whatever retired the item (a manual retirement or an archived source too).
  if (current && item.band && input.queueReplacement !== false
    && !await isTargetUnderReview(client, { projectId: input.projectId, targetId: current.target.id, targetRevision: current.target.revision, level: item.level })) {
    replacementWorkId = await requestItemReplacement(client, {
      accountId: input.accountId, projectId: input.projectId, commandId: input.replacementCommandId, now: input.now,
      target: current.target, level: item.level, roadmapVersion: current.version, difficultyBand: item.band, replacesItemId: item.item_id,
      unlockOrdinal: input.reason === 'revision_changed' ? await poolSlot(client, input.projectId, item) : null,
    });
  }
  await appendProjectEvent(client, {
    projectId: input.projectId, type: 'exercise_item_retired', now: input.now, causedBy: input.causedBy, refs: { workId: item.work_id },
    data: { itemId: item.item_id, workId: item.work_id, reason: input.reason, ...(input.note === null ? {} : { note: input.note }), targetId: item.target_id, targetRevision: item.target_revision, level: item.level, retiredAt: input.now.toISOString(), replacementWorkId },
  });
  if (replacementWorkId) {
    await appendProjectEvent(client, {
      projectId: input.projectId, type: 'exercise_preparation_requested', now: input.now, causedBy: input.causedBy, refs: { workId: replacementWorkId },
      data: { workId: replacementWorkId, targetId: item.target_id, level: item.level, status: 'pending', replacesItemId: item.item_id },
    });
  }
  return { replacementWorkId };
}

/** Consecutive contestations in one lineage that stop automatic replacement and send the target to review (E18). */
export const CONTEST_CHAIN_THRESHOLD = 2;

/** One contestation of the chain: the item, the contested exercise and its reason. Erasing that exercise leaves `supportDeleted` and no text. */
interface ChainEntry { itemId: string; exerciseId?: string; reason: string | null; retiredAt: string; supportDeleted?: true }

/**
 * The lineage of `itemId` back through `replacesItemId`, newest first, while each ancestor was retired by a contestation on the same
 * target × revision × level: manual retirements, revision changes, archived sources and a link across keys (a retry after a patch) end
 * the chain. The reasons are read from the contestations, which an erasure of their exercise removes.
 */
async function contestedAncestors(client: PoolClient, projectId: string, item: PoolRow): Promise<ChainEntry[]> {
  const lineage = await client.query<{ item_id: string; target_id: string; target_revision: string; level: number; reason: string | null; retired_at: Date | null; exercise_id: string | null; contest_reason: string | null }>(
    `WITH RECURSIVE chain AS (
       SELECT item_id, replaces_item_id, target_id, target_revision, level, 0 AS depth FROM exercise_preparations WHERE project_id = $1 AND item_id = $2
       UNION ALL
       SELECT p.item_id, p.replaces_item_id, p.target_id, p.target_revision, p.level, chain.depth + 1 FROM exercise_preparations p JOIN chain ON p.project_id = $1 AND p.item_id = chain.replaces_item_id)
     SELECT c.item_id, c.target_id, c.target_revision, c.level, r.reason, r.retired_at, contest.exercise_id, contest.reason AS contest_reason
     FROM chain c LEFT JOIN exercise_item_retirements r ON r.project_id = $1 AND r.item_id = c.item_id
     LEFT JOIN LATERAL (SELECT exercise_id, reason FROM evidence_contestations WHERE project_id = $1 AND case_record->'item'->>'itemId' = c.item_id ORDER BY seq LIMIT 1) contest ON true
     WHERE c.depth > 0 ORDER BY c.depth`,
    [projectId, item.item_id]);
  const chain: ChainEntry[] = [];
  for (const row of lineage.rows) {
    const sameKey = row.target_id === item.target_id && row.target_revision === item.target_revision && Number(row.level) === Number(item.level);
    if (!sameKey || row.reason !== 'contested' || !row.retired_at) break;
    chain.push(row.exercise_id
      ? { itemId: row.item_id, exerciseId: row.exercise_id, reason: row.contest_reason, retiredAt: row.retired_at.toISOString() }
      : { itemId: row.item_id, reason: null, retiredAt: row.retired_at.toISOString(), supportDeleted: true });
  }
  return chain;
}

/**
 * Contestation (E16): the contested exercise's item leaves the pool for good and one replacement is queued, exactly as for a manual
 * retirement. Caller holds the project lock. `retired` is false when the item is not in the pool (or was already retired: by hand, by a
 * revision change or by another contestation) and then nothing is queued. The learner's reason stays on the contestation only (erasable
 * with its exercise), not on the retirement.
 * E18: when this contestation makes `CONTEST_CHAIN_THRESHOLD` consecutive ones in the lineage, or the target × revision × level is already
 * under review, no replacement is queued; the first time, the target is marked for review with the whole chain and one event says so.
 */
export async function retireContestedItem(client: PoolClient, input: { accountId: string; projectId: string; commandId: string; itemId: string; exerciseId: string; reason: string | null; now: Date; causedBy: string }): Promise<{ retired: boolean; replacementWorkId: string | null }> {
  const item = (await poolRows(client, input.projectId, 'item_id = $2', [input.itemId])).rows[0];
  if (!item) return { retired: false, replacementWorkId: null };
  const chain: ChainEntry[] = [{ itemId: item.item_id, exerciseId: input.exerciseId, reason: input.reason, retiredAt: input.now.toISOString() }, ...await contestedAncestors(client, input.projectId, item)];
  // A probe chain is the pretest's own: past the threshold it stops replacing, and never marks the ordinary target for review (a probe
  // serves no study, so the study of the target is not held by it).
  const probe = (await client.query('SELECT 1 FROM exercise_preparations WHERE work_id = $1 AND purpose = $2', [item.work_id, 'pretest_probe'])).rowCount !== 0;
  const underReview = !probe && await isTargetUnderReview(client, { projectId: input.projectId, targetId: item.target_id, targetRevision: item.target_revision, level: item.level });
  const stop = underReview || chain.length >= CONTEST_CHAIN_THRESHOLD;
  const retired = await retireItem(client, { accountId: input.accountId, projectId: input.projectId, now: input.now, causedBy: input.causedBy, replacementCommandId: input.commandId, reason: 'contested', note: null, newRevision: null, item, queueReplacement: !stop });
  if (retired && stop && !underReview && !probe) {
    const eventId = randomUUID();
    const ordered = chain.slice().reverse();
    await client.query(
      `INSERT INTO target_reviews (project_id, target_id, target_revision, level, chain, event_id, marked_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [input.projectId, item.target_id, item.target_revision, item.level, JSON.stringify(ordered), eventId, input.now]);
    await appendProjectEvent(client, {
      projectId: input.projectId, eventId, type: 'exercise_target_review_required', now: input.now, causedBy: input.causedBy, refs: { workId: item.work_id },
      data: { targetId: item.target_id, targetRevision: item.target_revision, level: item.level, threshold: CONTEST_CHAIN_THRESHOLD, chain: ordered, markedAt: input.now.toISOString() },
    });
  }
  return { retired: retired !== null, replacementWorkId: retired?.replacementWorkId ?? null };
}

/** The retirement commands are tester actions on the owner's own project (the tester view is on). */
async function testerPermission(client: PoolClient, accountId: string): Promise<CommandOutcome | null> {
  const account = await client.query<{ tester_view_enabled: boolean; tester_view_active: boolean }>('SELECT tester_view_enabled, tester_view_active FROM accounts WHERE id = $1', [accountId]);
  return account.rows[0]?.tester_view_enabled && account.rows[0].tester_view_active ? null : { kind: 'forbidden', message: 'Turn the tester view on to retire exercises or retry a replacement.' };
}

export async function retireExerciseItem(pool: Pool, input: { accountId: string; projectId: string; commandId: string; itemId: string; note: string; now: Date }): Promise<CommandOutcome> {
  return runCommand(pool, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, commandType: 'retire_exercise_item', payload: { itemId: input.itemId, note: input.note }, now: input.now }, async (scope) => {
    const { client } = scope;
    const forbidden = await testerPermission(client, input.accountId);
    if (forbidden) return forbidden;
    const note = input.note.trim();
    if (!note) return { kind: 'invalid_request', message: 'A manual retirement needs a note.' };
    const item = (await poolRows(client, input.projectId, 'item_id = $2', [input.itemId])).rows[0];
    if (!item) return { kind: 'not_found' };
    const retired = await retireItem(client, { accountId: input.accountId, projectId: input.projectId, now: input.now, causedBy: input.commandId, replacementCommandId: input.commandId, reason: 'manual', note, newRevision: null, item });
    if (!retired) return { kind: 'conflict', conflictType: 'item_already_retired', factId: item.work_id, message: 'This exercise is already retired: retirement is final.' };
    const seq = Number((await client.query<{ seq: number }>('SELECT max(seq) AS seq FROM project_events WHERE project_id = $1', [input.projectId])).rows[0]!.seq);
    const receipt = completedReceipt({ commandId: input.commandId, projectId: input.projectId, now: input.now }, { workId: retired.replacementWorkId ?? item.work_id }, seq);
    await storeCommand(scope, receipt, seq, retired.replacementWorkId);
    return { kind: 'completed', receipt, queueWorkId: retired.replacementWorkId };
  });
}

/** «Riprova generazione»: a separate, tracked preparation that repeats one failed replacement. */
export async function retryItemReplacement(pool: Pool, input: { accountId: string; projectId: string; commandId: string; workId: string; now: Date }): Promise<CommandOutcome> {
  return runCommand(pool, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, commandType: 'retry_item_replacement', payload: { workId: input.workId }, now: input.now }, async (scope) => {
    const { client } = scope;
    const forbidden = await testerPermission(client, input.accountId);
    if (forbidden) return forbidden;
    const failed = (await client.query<{ work_id: string; status: string; target_id: string; level: 1 | 2 | 3; difficulty_band: ExerciseDifficultyBand | null; replaces_item_id: string }>(
      `SELECT work_id, status, target_id, level, difficulty_band, replaces_item_id FROM exercise_preparations WHERE work_id = $1 AND project_id = $2 AND replaces_item_id IS NOT NULL`, [input.workId, input.projectId])).rows[0];
    if (!failed) return { kind: 'not_found' };
    if (failed.status !== 'hold' && failed.status !== 'failed') return { kind: 'conflict', conflictType: 'replacement_not_failed', factId: failed.work_id, message: 'Only a failed replacement can be retried.' };
    const later = await client.query<{ work_id: string }>(`SELECT work_id FROM exercise_preparations WHERE project_id = $1 AND replaces_item_id = $2 AND (retry_of_work_id = $3 OR status IN ('pending', 'admitted')) LIMIT 1`, [input.projectId, failed.replaces_item_id, failed.work_id]);
    if (later.rows[0]) return { kind: 'conflict', conflictType: 'replacement_already_requested', factId: later.rows[0].work_id, message: 'This replacement was already retried or already succeeded.' };
    const current = await approvedTarget(client, input.projectId, failed.target_id);
    if (!current || !failed.difficulty_band) return { kind: 'conflict', conflictType: 'target_unavailable', factId: input.projectId, message: 'The target of this replacement is no longer in the approved roadmap.' };
    // E18: a key under review gets no more generated items, not even by a retry: the correction goes through a roadmap patch.
    if (await isTargetUnderReview(client, { projectId: input.projectId, targetId: current.target.id, targetRevision: current.target.revision, level: failed.level })) {
      return { kind: 'conflict', conflictType: 'target_under_review', factId: failed.work_id, message: 'This target is under review: correct it with a roadmap patch before generating again.' };
    }
    const workId = await requestItemReplacement(client, {
      accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, now: input.now, target: current.target, level: failed.level,
      roadmapVersion: current.version, difficultyBand: failed.difficulty_band, replacesItemId: failed.replaces_item_id, retryOfWorkId: failed.work_id,
    });
    const event = await appendProjectEvent(client, {
      projectId: input.projectId, type: 'exercise_preparation_requested', now: input.now, causedBy: input.commandId, refs: { workId },
      data: { workId, targetId: failed.target_id, level: failed.level, status: 'pending', replacesItemId: failed.replaces_item_id },
    });
    const receipt = { status: 'accepted', commandId: input.commandId, projectId: input.projectId, workId, refs: { workId }, seq: event.seq, acceptedAt: input.now.toISOString() };
    await storeCommand(scope, receipt, event.seq, workId);
    return { kind: 'accepted', receipt, queueWorkId: workId };
  });
}

/**
 * Applies the pure effects of a confirmed roadmap patch to the pool: the admitted items of a target whose revision changed are retired as
 * `revision_changed` and each gets one replacement for the new revision. Administrations already open are not touched (they hold their own
 * copy of the item), nor are evidences. The caller holds the project lock and calls this after the approved roadmap carries the new revision;
 * it returns the replacement works to hand to the queue after COMMIT.
 */
export async function retireItemsForRevisionChange(client: PoolClient, input: { accountId: string; projectId: string; effects: readonly RoadmapPatchEffect[]; now: Date; causedBy: string | null }): Promise<string[]> {
  const targetIds = [...new Set(input.effects.flatMap((effect) => effect.type === 'target_revision_created' ? [effect.targetId] : []))];
  if (targetIds.length === 0) return [];
  const pool = await poolRows(client, input.projectId, 'target_id = ANY($2::text[])', [targetIds]);
  const retirements = retirementsForRoadmapEffects(input.effects, pool.rows.map((row) => ({ itemId: row.item_id, targetId: row.target_id, targetRevision: row.target_revision })));
  const queued: string[] = [];
  for (const { itemId, currentRevision } of retirements) {
    const item = pool.rows.find((row) => row.item_id === itemId)!;
    const retired = await retireItem(client, { accountId: input.accountId, projectId: input.projectId, now: input.now, causedBy: input.causedBy, replacementCommandId: systemCommandId(input.now), reason: 'revision_changed', note: null, newRevision: currentRevision, item });
    if (retired?.replacementWorkId) queued.push(retired.replacementWorkId);
  }
  return queued;
}

/** Admitted pool items that cite the attachment (their embedded excerpts name it) and are not retired yet. */
const citingRows = (client: Pool | PoolClient, projectId: string, attachmentId: string) => poolRows(client, projectId,
  `position($2 in final_item::text) > 0 AND NOT EXISTS (SELECT 1 FROM exercise_item_retirements r WHERE r.project_id = exercise_preparations.project_id AND r.item_id = exercise_preparations.item_id)`, [attachmentId.toLowerCase()]);

export async function countItemsCitingAttachment(client: Pool | PoolClient, projectId: string, attachmentId: string): Promise<number> {
  return (await citingRows(client, projectId, attachmentId)).rowCount ?? 0;
}

/**
 * Archiving a source retires every pool item that cites it as `source_archived`, each with one replacement for the same target, level and band:
 * the replacement is an ordinary preparation, so it never receives the retired item or the archived passage, and it does not count as a dispute.
 * Evidences and the administrations already shown keep their own copy. The caller holds the project lock, has archived the attachment in the
 * same transaction and hands the returned works to the queue after COMMIT.
 */
export async function retireItemsForArchivedSource(client: PoolClient, input: { accountId: string; projectId: string; attachmentId: string; now: Date; causedBy: string | null }): Promise<{ retired: number; queued: string[] }> {
  const queued: string[] = [];
  let retiredItems = 0;
  for (const item of (await citingRows(client, input.projectId, input.attachmentId)).rows) {
    const retired = await retireItem(client, { accountId: input.accountId, projectId: input.projectId, now: input.now, causedBy: input.causedBy, replacementCommandId: systemCommandId(input.now), reason: 'source_archived', note: null, newRevision: null, item });
    if (retired) retiredItems += 1;
    if (retired?.replacementWorkId) queued.push(retired.replacementWorkId);
  }
  return { retired: retiredItems, queued };
}
