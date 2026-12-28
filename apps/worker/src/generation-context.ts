import type { ExerciseItem } from '@mentat/engine';
import type { Pool } from 'pg';

interface RoadmapShape {
  readonly concepts: readonly { readonly id: string; readonly title: string; readonly prerequisiteIds: readonly string[] }[];
  readonly targets: readonly { readonly id: string; readonly conceptId: string; readonly statement: string }[];
}

/** What a generator learns about an exercise the learner already met: enough to avoid repeating it and to aim at the learner's errors. */
export interface SeenExercise {
  readonly itemId: string;
  readonly targetId: string;
  readonly type: string;
  readonly prompt: string;
  readonly options?: readonly string[];
  /** Matching: the elements of the left column, whose right-hand options are `options`. */
  readonly leftItems?: readonly string[];
  readonly outcome: string;
  readonly errors?: {
    readonly chosenWrong?: readonly string[];
    readonly misconceptions?: readonly string[];
    readonly unmetCriteria?: readonly string[];
    readonly answeredDontKnow?: true;
  };
}

export interface GenerationHistory {
  readonly seenExercises: readonly SeenExercise[];
  /** The administrations the seen exercises come from and the evidences their errors come from, kept as provenance. */
  readonly exerciseIds: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly attachmentIds: readonly string[];
  /** The target and the targets of the concepts it depends on, directly or not: the ones whose history is relevant. */
  readonly targetIds: readonly string[];
  /** Words that describe the target and its prerequisites, to find the pertinent passages of the attachments. */
  readonly terms: readonly string[];
}

const MAX_SEEN = 12;
const MAX_TEXT = 600;
const STOP_WORDS = ['della', 'delle', 'degli', 'dello', 'nelle', 'nella', 'negli', 'sono', 'come', 'quando', 'questo', 'questa', 'with', 'from', 'that', 'this', 'when', 'what', 'which', 'into'];
const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
const clip = (text: string): string => text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;

/** The target and the targets of the concepts it depends on (transitively), with the words that name them. */
export function relevantTargets(roadmap: RoadmapShape, targetId: string): { targetIds: string[]; terms: string[] } {
  const target = roadmap.targets.find((entry) => entry.id === targetId);
  if (!target) return { targetIds: [targetId], terms: [] };
  const conceptIds = new Set<string>();
  const pending = [target.conceptId];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (conceptIds.has(id)) continue;
    conceptIds.add(id);
    pending.push(...(roadmap.concepts.find((entry) => entry.id === id)?.prerequisiteIds ?? []));
  }
  const own = [target.statement, roadmap.concepts.find((entry) => entry.id === target.conceptId)?.title ?? ''];
  const words = own.join(' ').toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? [];
  return {
    targetIds: [...new Set([targetId, ...roadmap.targets.filter((entry) => conceptIds.has(entry.conceptId)).map((entry) => entry.id)])],
    terms: [...new Set(words.filter((word) => !STOP_WORDS.includes(word)))],
  };
}

interface HistoryRow { item_id: string; item: ExerciseItem; target_id: string; answer: unknown; evidence_id: string | null; outcome: string | null; criteria: unknown; detail: unknown }

const textById = (entries: unknown): Map<string, string> => new Map(Array.isArray(entries) ? entries.flatMap((entry): [string, string][] => { const option = record(entry); return typeof option?.id === 'string' && typeof option.text === 'string' ? [[option.id, option.text]] : []; }) : []);

/** The wrong pairs of a matching exercise and the wrong spaces of a completion one, in words: what the corrector kept in `detail`, read with the texts of the item. */
function closedErrors(item: Record<string, unknown>, detail: Record<string, unknown> | undefined): string[] {
  const matches = Array.isArray(detail?.matches) ? detail.matches.flatMap((entry) => { const match = record(entry); return match ? [match] : []; }) : [];
  const left = textById(item.leftItems);
  const right = textById(item.rightOptions);
  const wrongPairs = matches.filter((match) => match.selectedRightId !== match.correctRightId).map((match) => `${left.get(String(match.leftId)) ?? String(match.leftId)} → ${match.selectedRightId === null ? 'nessuna scelta' : right.get(String(match.selectedRightId)) ?? String(match.selectedRightId)}`);
  const completions = Array.isArray(detail?.completions) ? detail.completions.flatMap((entry) => { const completion = record(entry); return completion ? [completion] : []; }) : [];
  const wrongSpaces = completions.filter((completion) => completion.met === false).map((completion) => `spazio ${String(completion.spaceId)}: ${typeof completion.answer === 'string' ? `«${completion.answer}»` : 'vuoto'}`);
  return [...wrongPairs, ...wrongSpaces].map(clip);
}

/** The learner's exercises on the given targets, most recent first, with what went wrong; only this account's, only this project's. One that cites an archived or deleted source is left out: its text may quote the passage. */
export async function readGenerationHistory(pool: Pick<Pool, 'query'>, input: { accountId: string; projectId: string; roadmap: RoadmapShape | null; targetId: string }): Promise<GenerationHistory> {
  const { targetIds, terms } = input.roadmap ? relevantTargets(input.roadmap, input.targetId) : { targetIds: [input.targetId], terms: [] };
  const result = await pool.query<HistoryRow>(
    `SELECT a.id AS item_id, a.item, a.target_id, a.answer, e.id AS evidence_id, e.outcome, e.criteria, e.detail
     FROM exercise_administrations a LEFT JOIN exercise_evidences e ON e.exercise_id = a.id
       AND NOT EXISTS (SELECT 1 FROM evidence_contestations c WHERE c.evidence_id = e.id)
     WHERE a.account_id = $1 AND a.project_id = $2 AND a.target_id = ANY($3::text[]) AND a.answer IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM project_attachments source WHERE source.project_id = a.project_id AND source.status <> 'active' AND position(source.id::text in a.item::text) > 0)
     ORDER BY a.shown_at DESC LIMIT $4`,
    [input.accountId, input.projectId, targetIds, MAX_SEEN]);
  const evidenceIds: string[] = [];
  const exerciseIds: string[] = [];
  const attachmentIds = new Set<string>();
  const seenExercises = result.rows.flatMap((row): SeenExercise[] => {
    const item = record(row.item);
    if (!item || typeof item.prompt !== 'string') return [];
    const options = [...textById(item.options ?? item.rightOptions).values()];
    const leftItems = [...textById(item.leftItems).values()];
    const detail = record(row.detail);
    const answer = record(row.answer);
    const wrongIds = new Set([...texts(detail?.incorrectSelectedOptionIds), ...(row.outcome !== 'pass' && typeof detail?.selectedOptionId === 'string' ? [detail.selectedOptionId] : [])]);
    const chosenWrong = [...(Array.isArray(item.options) ? item.options.flatMap((option) => { const entry = record(option); return entry && wrongIds.has(String(entry.id)) && typeof entry.text === 'string' ? [clip(entry.text)] : []; }) : []), ...closedErrors(item, detail)];
    const misconceptions = Array.isArray(detail?.misconceptions) ? detail.misconceptions.flatMap((entry) => {
      const idea = record(entry);
      return idea?.criterionId !== null && typeof idea?.text === 'string' ? [clip(idea.text)] : [];
    }) : [];
    const failed = new Set(Array.isArray(row.criteria) ? row.criteria.flatMap((entry) => record(entry)?.met === false ? [String(record(entry)!.id)] : []) : []);
    const criteria = record(item.evaluation)?.criteria;
    const unmetCriteria = Array.isArray(criteria) ? criteria.flatMap((entry) => { const criterion = record(entry); return criterion && failed.has(String(criterion.id)) && typeof criterion.text === 'string' ? [clip(criterion.text)] : []; }) : [];
    const errors = { ...(chosenWrong.length ? { chosenWrong } : {}), ...(misconceptions.length ? { misconceptions } : {}), ...(unmetCriteria.length ? { unmetCriteria } : {}), ...(answer?.kind === 'dont_know' ? { answeredDontKnow: true as const } : {}) };
    if (row.evidence_id) evidenceIds.push(row.evidence_id);
    exerciseIds.push(row.item_id);
    for (const { source } of row.item.codeExcerpts ?? []) if (source) attachmentIds.add(source.attachmentId);
    return [{
      itemId: typeof item.itemId === 'string' ? item.itemId : row.item_id, targetId: row.target_id, type: String(item.type), prompt: clip(item.prompt),
      ...(options.length ? { options: options.map(clip) } : {}), ...(leftItems.length ? { leftItems: leftItems.map(clip) } : {}), outcome: row.outcome ?? 'not_evaluated', ...(Object.keys(errors).length ? { errors } : {}),
    }];
  });
  return { seenExercises, exerciseIds, evidenceIds, attachmentIds: [...attachmentIds], targetIds, terms };
}

interface OfferedPassage { readonly attachmentId: string; readonly path: string; readonly startLine: number; readonly endLine: number }

/**
 * What an item was made from, as identifiers and ranges only (never the text of the sources): the pedagogical provenance kept with the preparation.
 * A replacement (E14) stays private like the item it replaces, for the same reasons.
 */
export function generationProvenance(input: {
  accountId: string; history: GenerationHistory; chatSummaryId: string | null; passages: readonly OfferedPassage[];
  citedAttachmentIds?: readonly string[]; privateRepository?: boolean; repositorySnapshotId?: string | null;
  replacesItemId?: string | null; inheritedPrivateReasons?: readonly string[]; report?: ReplacedItem['report'] | undefined;
}) {
  const cited = input.citedAttachmentIds ?? [];
  const privateReasons = [...new Set([...(input.inheritedPrivateReasons ?? []), ...(input.report ? ['criterion_report'] : []), ...(input.chatSummaryId ? ['chat_summary'] : []), ...(input.passages.length > 0 || cited.length > 0 || input.history.attachmentIds.length > 0 ? ['attachments'] : []), ...(input.privateRepository ? ['private_repository'] : [])])];
  return {
    version: 1, ownerAccountId: input.accountId, private: privateReasons.length > 0, privateReasons, replacesItemId: input.replacesItemId ?? null,
    seenExerciseIds: input.history.exerciseIds, evidenceIds: input.report ? [...input.history.evidenceIds, input.report.evidenceId] : input.history.evidenceIds, chatSummaryId: input.chatSummaryId,
    offeredPassages: input.passages.map(({ attachmentId, path, startLine, endLine }) => ({ attachmentId, path, startLine, endLine })),
    citedAttachmentIds: cited, repositorySnapshotId: input.repositorySnapshotId ?? null,
  };
}

/** What the preparation recorded of the attachments its generator and solver read on demand (ids only): any later write of the provenance appends it, so it is never lost. */
export const KEPT_READS = "CASE WHEN provenance ? 'readAttachmentIds' THEN jsonb_build_object('readAttachmentIds', provenance->'readAttachmentIds') ELSE '{}'::jsonb END";

/** What a read on demand answers when the attachment it reached has been archived or erased meanwhile: no text, so nothing of the file is forwarded. */
const SOURCE_NO_LONGER_ACTIVE = { error: 'Fonte non più disponibile' };

/**
 * The attachments a read reached, told only by what the code itself returned: the `source` of the result of a `read_file`, and of each hit of a `search_code`, when it is an
 * attachment. The arguments of the call are the model's word (a refused call can name any id), and a `list_files` or an error returns no content.
 */
export function attachmentIdsIn(read: unknown): string[] {
  if (read === null || typeof read !== 'object' || !('name' in read) || !('result' in read)) return [];
  const { name, result } = read;
  if (result === null || typeof result !== 'object') return [];
  const sources: unknown[] = name === 'read_file' ? ('source' in result ? [result.source] : [])
    : name === 'search_code' && 'results' in result && Array.isArray(result.results) ? result.results.map((hit: unknown) => hit !== null && typeof hit === 'object' && 'source' in hit ? hit.source : undefined)
    : [];
  const ids = sources.flatMap((source) => source !== null && typeof source === 'object' && 'sourceKind' in source && source.sourceKind === 'attachment' && 'attachmentId' in source && typeof source.attachmentId === 'string' ? [source.attachmentId] : []);
  return [...new Set(ids)];
}

/**
 * Accepts the result of a read on demand: in one transaction on the project (the lock the erasure of an attachment takes), it checks that every attachment the result reached is
 * still active, keeps the result in the attempt that asked for it (`attemptId`, none when a stored one is replayed) and records the ids in the provenance of the preparation. An
 * erasure either ran first, and then nothing of the file is accepted or forwarded (the read answers «fonte non più disponibile»), or runs after and finds the ids it must follow.
 * The row of the preparation may be gone (an erasure took it): nothing is recorded then. Returns the read to use.
 */
export async function acceptRepositoryRead<T extends { name: string; args: unknown; result: unknown }>(pool: Pool, input: { projectId: string; workId: string; attemptId: string | null; read: T }): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [input.projectId]);
    let read = input.read;
    let ids = attachmentIdsIn(read);
    if (ids.length > 0) {
      const active = (await client.query<{ active: number }>(`SELECT count(*)::int AS active FROM project_attachments WHERE id = ANY($1::uuid[]) AND project_id = $2 AND status = 'active'`, [ids, input.projectId])).rows[0]?.active;
      if (active !== ids.length) { read = { ...read, result: SOURCE_NO_LONGER_ACTIVE }; ids = []; }
    }
    if (input.attemptId !== null) await client.query("UPDATE provider_attempts SET raw_output = raw_output || $2::jsonb, validation = 'accepted' WHERE id = $1", [input.attemptId, JSON.stringify({ repositoryRead: read })]);
    if (ids.length > 0) {
      await client.query(
        `UPDATE exercise_preparations SET provenance = jsonb_set(COALESCE(provenance, '{}'::jsonb), '{readAttachmentIds}',
           (SELECT COALESCE(jsonb_agg(DISTINCT id ORDER BY id), '[]'::jsonb) FROM jsonb_array_elements_text(COALESCE(provenance->'readAttachmentIds', '[]'::jsonb) || $2::jsonb) id), true)
         WHERE work_id = $1`, [input.workId, JSON.stringify(ids)]);
    }
    await client.query('COMMIT');
    return read;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The retired item a replacement is made from, as the generator is told about it, and the privacy reasons the replacement inherits. */
export interface ReplacedItem {
  reason: string; note: string | null; new_revision: string | null; final_item: ExerciseItem;
  provenance: { private?: boolean; privateReasons?: string[] } | null;
  report: { evidenceId: string; unrequestedCriterionIds: string[] } | null;
}

/**
 * Reads what the generator will be told about the learner's exercises and, in the same transaction on the project, records the provenance
 * of the item before any provider is invoked. An erasure takes the same lock: either it ran first (the erased exercises are not read) or
 * it runs after and finds the provenance, so the preparation in flight is erased with its sources and cannot admit what they shaped.
 * The summary and the attachment passages are made outside the transaction (a provider call, a repository read): if an erasure removed
 * one of them meanwhile, the context is no longer valid and nothing is sent.
 */
export async function registerGenerationContext(pool: Pool, input: {
  accountId: string; projectId: string; workId: string; roadmap: RoadmapShape | null; targetId: string; chatSummaryId: string | null; passages: readonly OfferedPassage[];
  /** The item the preparation replaces, when it is a replacement: read here, with the history, so that what the generator is told of it is as consistent with an erasure as the rest. */
  replacesItemId: string | null;
}): Promise<{ history: GenerationHistory; replaced: ReplacedItem | null }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [input.projectId, input.accountId]);
    const attachmentIds = [...new Set(input.passages.map((passage) => passage.attachmentId))];
    const sources = await client.query<{ summaries: number; attachments: number }>(
      `SELECT (SELECT count(*)::int FROM context_summaries WHERE id = $1::uuid AND invalidated_at IS NULL) AS summaries,
              (SELECT count(*)::int FROM project_attachments WHERE id = ANY($2::uuid[]) AND project_id = $3 AND status = 'active') AS attachments`,
      [input.chatSummaryId, attachmentIds, input.projectId]);
    if ((input.chatSummaryId !== null && sources.rows[0]?.summaries !== 1) || sources.rows[0]?.attachments !== attachmentIds.length) throw new Error('context_changed');
    const history = await readGenerationHistory(client, input);
    const replaced = input.replacesItemId === null ? null : (await client.query<ReplacedItem>(
      `SELECT r.reason, r.note, r.new_revision, p.final_item, p.provenance,
         (SELECT jsonb_build_object('evidenceId', c.evidence_id, 'unrequestedCriterionIds', c.case_record->'unrequestedCriterionIds')
          FROM exercise_preparations initial
          JOIN commands cmd ON cmd.project_id = initial.project_id AND cmd.work_id = initial.work_id AND cmd.command_type = 'contest_evaluation'
          JOIN evidence_contestations c ON c.project_id = cmd.project_id AND c.seq = cmd.seq
          WHERE initial.project_id = r.project_id AND initial.replaces_item_id = r.item_id AND initial.retry_of_work_id IS NULL
            AND c.case_record ? 'unrequestedCriterionIds') AS report
       FROM exercise_item_retirements r JOIN exercise_preparations p ON p.work_id = r.work_id
       WHERE r.project_id = $1 AND r.item_id = $2`, [input.projectId, input.replacesItemId])).rows[0] ?? null;
    const provenance = generationProvenance({ accountId: input.accountId, history, chatSummaryId: input.chatSummaryId, passages: input.passages, replacesItemId: input.replacesItemId, report: replaced?.report, inheritedPrivateReasons: replaced?.provenance?.privateReasons ?? [] });
    const registered = await client.query(`UPDATE exercise_preparations SET provenance = $2::jsonb || ${KEPT_READS} WHERE work_id = $1`, [input.workId, JSON.stringify(provenance)]);
    // An erasure that removed this preparation (it came from what was erased) has already deleted the row: nothing is sent.
    if (registered.rowCount !== 1) throw new Error('preparation_erased');
    await client.query('COMMIT');
    return { history, replaced };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
