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

interface HistoryRow { item_id: string; item: unknown; target_id: string; answer: unknown; evidence_id: string | null; outcome: string | null; criteria: unknown; detail: unknown }

/** The learner's exercises on the given targets, most recent first, with what went wrong; only this account's, only this project's. */
export async function readGenerationHistory(pool: Pool, input: { accountId: string; projectId: string; roadmap: RoadmapShape | null; targetId: string }): Promise<GenerationHistory> {
  const { targetIds, terms } = input.roadmap ? relevantTargets(input.roadmap, input.targetId) : { targetIds: [input.targetId], terms: [] };
  const result = await pool.query<HistoryRow>(
    `SELECT a.id AS item_id, a.item, a.target_id, a.answer, e.id AS evidence_id, e.outcome, e.criteria, e.detail
     FROM exercise_administrations a LEFT JOIN exercise_evidences e ON e.exercise_id = a.id
     WHERE a.account_id = $1 AND a.project_id = $2 AND a.target_id = ANY($3::text[]) AND a.answer IS NOT NULL
     ORDER BY a.shown_at DESC LIMIT $4`,
    [input.accountId, input.projectId, targetIds, MAX_SEEN]);
  const evidenceIds: string[] = [];
  const exerciseIds: string[] = [];
  const seenExercises = result.rows.flatMap((row): SeenExercise[] => {
    const item = record(row.item);
    if (!item || typeof item.prompt !== 'string') return [];
    const options = Array.isArray(item.options) ? item.options.flatMap((option) => typeof record(option)?.text === 'string' ? [record(option)!.text as string] : []) : [];
    const detail = record(row.detail);
    const answer = record(row.answer);
    const wrongIds = new Set([...texts(detail?.incorrectSelectedOptionIds), ...(row.outcome !== 'pass' && typeof detail?.selectedOptionId === 'string' ? [detail.selectedOptionId] : [])]);
    const chosenWrong = Array.isArray(item.options) ? item.options.flatMap((option) => { const entry = record(option); return entry && wrongIds.has(String(entry.id)) && typeof entry.text === 'string' ? [clip(entry.text)] : []; }) : [];
    const misconceptions = Array.isArray(detail?.misconceptions) ? detail.misconceptions.flatMap((entry) => typeof record(entry)?.text === 'string' ? [clip(record(entry)!.text as string)] : []) : [];
    const failed = new Set(Array.isArray(row.criteria) ? row.criteria.flatMap((entry) => record(entry)?.met === false ? [String(record(entry)!.id)] : []) : []);
    const criteria = record(item.evaluation)?.criteria;
    const unmetCriteria = Array.isArray(criteria) ? criteria.flatMap((entry) => { const criterion = record(entry); return criterion && failed.has(String(criterion.id)) && typeof criterion.text === 'string' ? [clip(criterion.text)] : []; }) : [];
    const errors = { ...(chosenWrong.length ? { chosenWrong } : {}), ...(misconceptions.length ? { misconceptions } : {}), ...(unmetCriteria.length ? { unmetCriteria } : {}), ...(answer?.kind === 'dont_know' ? { answeredDontKnow: true as const } : {}) };
    if (row.evidence_id) evidenceIds.push(row.evidence_id);
    exerciseIds.push(row.item_id);
    return [{
      itemId: typeof item.itemId === 'string' ? item.itemId : row.item_id, targetId: row.target_id, type: String(item.type), prompt: clip(item.prompt),
      ...(options.length ? { options: options.map(clip) } : {}), outcome: row.outcome ?? 'not_evaluated', ...(Object.keys(errors).length ? { errors } : {}),
    }];
  });
  return { seenExercises, exerciseIds, evidenceIds, targetIds, terms };
}
