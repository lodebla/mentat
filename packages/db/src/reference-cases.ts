import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  labelReferenceCase,
  missingReferenceCategories,
  REFERENCE_CATEGORIES,
  type ExerciseScoringOutcome,
  type ReviewerFlag,
} from '@mentat/engine';
import { authorizedAccounts, type ContentTelemetryContext } from './content-telemetry';

/**
 * The review queue and the versioned reference set of the Reviewer (§9; I15), driven by the operator CLI only: no labeling dashboard
 * and no HTTP API. A case is admitted from a prepared answer of the author, from a contestation or from a seeded random sample of real
 * verdicts; it is a reference only once a domain expert who does not write the Reviewer prompt validated it criterion by criterion.
 *
 * Real material stays the owner's: the queue keeps only references to the administration, the evidence and the contestation, and an
 * erasure removes the case with them. Texts are shown to the operator only for the operator's own account (self-hosted, where the
 * administrator is the owner of the instance) and for the author's prepared cases; the texts of other learners leave only through the
 * Content level (I13), and the case says which Content copy carries them. Such a case is usable only while that copy is live (not
 * erased, not expired) and its owner's Content consent is current: every command, and every verification that would send the case,
 * checks it again.
 */

export type ReferenceSource = 'prepared' | 'contestation' | 'sample';
export type ReferenceStatus = 'awaiting_human_review' | 'labeled' | 'validated' | 'excluded';
/** I22: the status of a contested evidence in the owner's view, with `copy_expired` when its exclusion comes from the expiry of its Content copies. */
export interface ContestationReferenceStatus { readonly referenceStatus: ReferenceStatus; readonly referenceStatusReason?: 'copy_expired' }
export type ReferenceExclusion = 'test_account' | 'clarification' | 'manual' | 'revision_changed' | 'source_archived' | 'not_reviewer_graded' | 'project_archived';
export const SAMPLE_EXCLUSIONS = ['test_account', 'clarification', 'manual', 'revision_changed', 'source_archived', 'solver', 'not_reviewer_graded', 'project_archived', 'already_admitted', 'no_authorization'] as const;

/**
 * Who may read real material: the operator (the owner of a self-hosted instance, null in managed mode) and the Content level as the
 * processes run it (destination, information text, deployment mode, clock).
 */
export interface ReferenceAccess {
  readonly operatorAccountId: string | null;
  readonly content: ContentTelemetryContext;
}

export interface ReferenceCandidate {
  readonly caseId: string;
  readonly source: ReferenceSource;
  readonly status: ReferenceStatus;
  readonly exclusion: ReferenceExclusion | null;
  readonly category: string | null;
  readonly domain: string | null;
  /** The human outcome of a validated label; never a verdict of the product or of the learner. */
  readonly expectedOutcome: ExerciseScoringOutcome | null;
  readonly label: { readonly labeler: string; readonly humanOutcome: ExerciseScoringOutcome; readonly validated: boolean; readonly labeledAt: string } | null;
  readonly provenance: {
    readonly exerciseId?: string;
    readonly evidenceId?: string;
    readonly contestationId?: string;
    readonly contentCopyId?: string;
    readonly sampleSeed?: string;
    readonly admittedAt: string;
    readonly authorization: { readonly kind: 'owner' | 'author' | 'content_consent'; readonly granted: boolean };
  };
  readonly material: {
    readonly question: string;
    readonly criteria: unknown;
    readonly referenceAnswer: string;
    readonly answer: string;
    readonly verdict: unknown;
    readonly reason: string | null;
  } | null;
}

export class ReferenceCaseError extends Error {}

const LOCK = 'mentat.reference-cases';

/** Why a real verdict may not be a reference (§9): aliases `v` evidence, `x` administration, `a` account, `r` retirement of the item. */
const EXCLUSION = `CASE
  WHEN v.id IS NULL THEN NULL
  WHEN a.is_test THEN 'test_account'
  WHEN v.after_clarification OR EXISTS (SELECT 1 FROM exercise_clarifications q WHERE q.exercise_id = x.id) THEN 'clarification'
  WHEN r.reason IN ('manual', 'revision_changed', 'source_archived') THEN r.reason
  -- A completion was graded on its missing criteria only, read with the earlier answer: alone it is no case of the whole item.
  WHEN x.completes IS NOT NULL THEN 'not_reviewer_graded'
  WHEN x.item->>'type' IS DISTINCT FROM 'open_short' OR x.answer->>'kind' IS DISTINCT FROM 'answer' THEN 'not_reviewer_graded'
  WHEN COALESCE((SELECT l.transition FROM object_lifecycle_events l
                 WHERE l.project_id = x.project_id AND l.object_type = 'project' AND l.object_id = x.project_id::text
                 ORDER BY l.transition_order DESC LIMIT 1), 'restored') = 'archived' THEN 'project_archived'
END`;

/** The latest Content copy that carries a real case: aliases `v` evidence, `k` contestation. Live only if not erased and not expired. */
const CONTENT_COPY = `LEFT JOIN LATERAL (SELECT cc.id, cc.expires_at FROM content_telemetry_copies cc
  WHERE v.id IS NOT NULL AND cc.record IS NOT NULL AND cc.erased_at IS NULL
    AND ((cc.source_kind = 'evidence' AND cc.source_id = v.id) OR (cc.source_kind = 'contestation' AND cc.source_id = k.event_id))
  ORDER BY cc.expires_at DESC LIMIT 1) copy ON true`;

const REAL_JOINS = `JOIN exercise_administrations x ON x.id = v.exercise_id JOIN accounts a ON a.id = v.account_id
  LEFT JOIN exercise_item_retirements r ON r.project_id = x.project_id AND r.item_id = x.item->>'itemId'
  LEFT JOIN evidence_contestations k ON k.evidence_id = v.id`;

interface CaseRow {
  id: string; source: ReferenceSource; domain: string | null; prepared: PreparedCase | null; sample_seed: string | null; admitted_at: Date;
  exercise_id: string | null; evidence_id: string | null; contestation_event_id: string | null; account_id: string | null;
  item: ({ prompt?: string; referenceAnswer?: string; evaluation?: { criteria?: { id: string; text: string }[] } } & ExerciseExtras) | null;
  answer: { kind?: string; response?: { text?: unknown } } | null; target_statement: string | null;
  outcome: string | null; verdict_criteria: unknown; detail: unknown; reason: string | null;
  exclusion: ReferenceExclusion | null; content_copy_id: string | null; content_copy_expires_at: Date | null;
  label_id: string | null; labeler: string | null; category: string | null; human_outcome: ExerciseScoringOutcome | null; validated: boolean | null; labeled_at: Date | null;
}

const CASE_SELECT = `SELECT rc.id, rc.source, rc.domain, rc.prepared, rc.sample_seed, rc.admitted_at, rc.exercise_id, rc.evidence_id, rc.contestation_event_id,
    v.account_id, x.item, x.answer, x.target_statement, v.outcome, v.criteria AS verdict_criteria, v.detail, k.reason,
    ${EXCLUSION} AS exclusion, copy.id AS content_copy_id, copy.expires_at AS content_copy_expires_at,
    lb.id AS label_id, lb.labeler, COALESCE(lb.category, rc.prepared->>'category') AS category, lb.human_outcome, lb.validated, lb.labeled_at
  FROM reference_cases rc
  LEFT JOIN exercise_evidences v ON v.id = rc.evidence_id
  LEFT JOIN exercise_administrations x ON x.id = v.exercise_id
  LEFT JOIN accounts a ON a.id = v.account_id
  LEFT JOIN exercise_item_retirements r ON r.project_id = x.project_id AND r.item_id = x.item->>'itemId'
  LEFT JOIN evidence_contestations k ON k.evidence_id = v.id
  ${CONTENT_COPY}
  LEFT JOIN LATERAL (SELECT l.* FROM reference_case_labels l WHERE l.case_id = rc.id ORDER BY l.seq DESC LIMIT 1) lb ON true`;

interface PreparedCase {
  readonly question: string;
  readonly target: string | null;
  readonly criteria: readonly { readonly id: string; readonly text: string }[];
  readonly referenceAnswer: string;
  readonly answer: string;
  readonly category: string;
}

/** The access of one command: the accounts whose Content consent is current now. */
interface ResolvedAccess {
  readonly operatorAccountId: string | null;
  readonly now: Date;
  readonly consenting: ReadonlySet<string>;
}

async function resolveAccess(client: Pool | PoolClient, access: ReferenceAccess): Promise<ResolvedAccess> {
  return { operatorAccountId: access.operatorAccountId, now: access.content.now, consenting: new Set((await authorizedAccounts(client, access.content)).keys()) };
}

function authorizationOf(row: CaseRow, access: ResolvedAccess): ReferenceCandidate['provenance']['authorization'] {
  if (row.source === 'prepared') return { kind: 'author', granted: true };
  if (access.operatorAccountId !== null && row.account_id === access.operatorAccountId) return { kind: 'owner', granted: true };
  const live = row.content_copy_id !== null && row.content_copy_expires_at !== null && row.content_copy_expires_at > access.now;
  return { kind: 'content_consent', granted: live && row.account_id !== null && access.consenting.has(row.account_id) };
}

function answerText(answer: CaseRow['answer']): string {
  return typeof answer?.response?.text === 'string' ? answer.response.text : '';
}

function candidateOf(row: CaseRow, access: ResolvedAccess): ReferenceCandidate {
  const authorization = authorizationOf(row, access);
  const status: ReferenceStatus = row.exclusion ? 'excluded' : row.label_id === null ? 'awaiting_human_review' : row.validated ? 'validated' : 'labeled';
  const material: ReferenceCandidate['material'] = row.prepared
    ? { question: row.prepared.question, criteria: row.prepared.criteria, referenceAnswer: row.prepared.referenceAnswer, answer: row.prepared.answer, verdict: null, reason: null }
    : authorization.kind === 'owner' && row.item
      ? {
          question: row.item.prompt ?? '', criteria: row.item.evaluation?.criteria ?? [], referenceAnswer: row.item.referenceAnswer ?? '',
          answer: answerText(row.answer), verdict: { outcome: row.outcome, criteria: row.verdict_criteria, detail: row.detail }, reason: row.reason,
        }
      : null;
  return {
    caseId: row.id,
    source: row.source,
    status,
    exclusion: row.exclusion,
    category: row.category,
    domain: row.domain,
    expectedOutcome: status === 'validated' ? row.human_outcome : null,
    label: row.label_id === null ? null : { labeler: row.labeler!, humanOutcome: row.human_outcome!, validated: row.validated!, labeledAt: row.labeled_at!.toISOString() },
    provenance: {
      ...(row.exercise_id ? { exerciseId: row.exercise_id } : {}),
      ...(row.evidence_id ? { evidenceId: row.evidence_id } : {}),
      ...(row.contestation_event_id ? { contestationId: row.contestation_event_id } : {}),
      ...(authorization.granted && row.content_copy_id ? { contentCopyId: row.content_copy_id } : {}),
      ...(row.sample_seed ? { sampleSeed: row.sample_seed } : {}),
      admittedAt: row.admitted_at.toISOString(),
      authorization,
    },
    material,
  };
}

async function inTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [LOCK]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Every admissible contestation enters the queue, earlier ones included: excluded ones (§9) never do. */
async function admitContestations(client: PoolClient, now: Date): Promise<void> {
  await client.query(
    `INSERT INTO reference_cases (id, source, account_id, project_id, exercise_id, evidence_id, contestation_event_id, admitted_at)
     SELECT gen_random_uuid(), 'contestation', v.account_id, v.project_id, v.exercise_id, v.id, k.event_id, $1
     FROM exercise_evidences v ${REAL_JOINS}
     WHERE k.event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM reference_cases e WHERE e.evidence_id = v.id) AND (${EXCLUSION}) IS NULL
     ORDER BY k.contested_at, k.event_id
     ON CONFLICT DO NOTHING`,
    [now],
  );
}

async function readRows(client: Pool | PoolClient, condition: string, values: unknown[]): Promise<CaseRow[]> {
  return (await client.query<CaseRow>(`${CASE_SELECT} WHERE ${condition} ORDER BY rc.admitted_at, rc.id`, values)).rows;
}

async function readCases(client: PoolClient, access: ResolvedAccess, caseIds: readonly string[] | null): Promise<ReferenceCandidate[]> {
  return (await readRows(client, '$1::uuid[] IS NULL OR rc.id = ANY($1::uuid[])', [caseIds])).map((row) => candidateOf(row, access));
}

/** The queue: every admitted case with its provenance, authorization and status. Texts only for the operator's own and prepared cases. */
export async function listReferenceCandidates(pool: Pool, access: ReferenceAccess): Promise<ReferenceCandidate[]> {
  return inTransaction(pool, async (client) => {
    await admitContestations(client, access.content.now);
    return readCases(client, await resolveAccess(client, access), null);
  });
}

/**
 * A seeded random sample of eligible real verdicts: never a test account, a clarification, a `manual`, `revision_changed` or
 * `source_archived` retirement, an answer the Reviewer did not grade, a case already in the queue or one whose texts are not
 * authorized. Solver answers are never verdicts of a learner and are only counted. A seed already used returns its sample again.
 */
export async function sampleReferenceCases(
  pool: Pool,
  input: ReferenceAccess & { readonly size: number; readonly seed: string },
): Promise<{ added: ReferenceCandidate[]; excluded: Record<string, number> }> {
  if (!Number.isInteger(input.size) || input.size < 1 || input.size > 1000) throw new ReferenceCaseError('La dimensione del campione va da 1 a 1000.');
  if (!input.seed.trim() || input.seed.length > 120) throw new ReferenceCaseError('Indica un seme del campione (al massimo 120 caratteri).');
  const now = input.content.now;
  return inTransaction(pool, async (client) => {
    await admitContestations(client, now);
    const access = await resolveAccess(client, input);
    const classified = `WITH classified AS (
      SELECT v.id AS evidence_id, v.account_id, v.project_id, v.exercise_id,
        COALESCE(${EXCLUSION},
          CASE WHEN EXISTS (SELECT 1 FROM reference_cases e WHERE e.evidence_id = v.id) THEN 'already_admitted' END,
          CASE WHEN v.account_id IS NOT DISTINCT FROM $1::uuid
                 OR (v.account_id = ANY($2::uuid[]) AND copy.id IS NOT NULL AND copy.expires_at > $3) THEN NULL
               ELSE 'no_authorization' END) AS reason
      FROM exercise_evidences v ${REAL_JOINS} ${CONTENT_COPY})`;
    const scope = [input.operatorAccountId, [...access.consenting], now];
    const counts = await client.query<{ reason: string; count: number }>(
      `${classified} SELECT reason, count(*)::int AS count FROM classified WHERE reason IS NOT NULL GROUP BY reason`, scope,
    );
    const solver = await client.query<{ count: number }>('SELECT count(*)::int AS count FROM exercise_preparations WHERE solver_feedback IS NOT NULL');
    const excluded: Record<string, number> = Object.fromEntries(SAMPLE_EXCLUSIONS.map((reason) => [reason, 0]));
    for (const row of counts.rows) excluded[row.reason] = row.count;
    excluded.solver = solver.rows[0]!.count;
    const earlier = await client.query<{ id: string }>('SELECT id FROM reference_cases WHERE sample_seed = $1', [input.seed]);
    if (earlier.rows.length > 0) return { added: await readCases(client, access, earlier.rows.map(({ id }) => id)), excluded };
    const added = await client.query<{ id: string }>(
      `${classified}
       INSERT INTO reference_cases (id, source, account_id, project_id, exercise_id, evidence_id, sample_seed, admitted_at)
       SELECT gen_random_uuid(), 'sample', account_id, project_id, exercise_id, evidence_id, $4, $3
       FROM classified WHERE reason IS NULL ORDER BY md5($4 || evidence_id::text), evidence_id LIMIT $5
       RETURNING id`,
      [...scope, input.seed, input.size],
    );
    return { added: await readCases(client, access, added.rows.map(({ id }) => id)), excluded };
  });
}

function text(value: unknown, field: string, max = 20_000): string {
  if (typeof value !== 'string' || !value.trim()) throw new ReferenceCaseError(`Il campo ${field} è obbligatorio.`);
  if (value.length > max) throw new ReferenceCaseError(`Il campo ${field} supera ${max} caratteri.`);
  return value;
}

/**
 * A case prepared by the author: admitted with the author's authorization, still waiting for a human evaluation. Two to four criteria,
 * as a Reviewer verdict; the same case added again is the case already admitted.
 */
export async function addPreparedReferenceCase(pool: Pool, input: { readonly case: unknown; readonly now: Date }): Promise<ReferenceCandidate> {
  const raw = (input.case && typeof input.case === 'object' ? input.case : {}) as Record<string, unknown>;
  const criteria = Array.isArray(raw.criteria) ? raw.criteria.map((entry, index) => {
    const criterion = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    return { id: text(criterion.id, `criteria[${index}].id`, 64), text: text(criterion.text, `criteria[${index}].text`, 2_000) };
  }) : [];
  if (criteria.length < 2 || criteria.length > 4) throw new ReferenceCaseError('Un caso preparato vuole da 2 a 4 criteri, come un verdetto del Reviewer.');
  if (new Set(criteria.map(({ id }) => id)).size !== criteria.length) throw new ReferenceCaseError('Gli identificativi dei criteri devono essere distinti.');
  const category = text(raw.category, 'category', 64);
  if (!(REFERENCE_CATEGORIES as readonly string[]).includes(category)) throw new ReferenceCaseError(`Categoria sconosciuta: usa ${REFERENCE_CATEGORIES.join(', ')}.`);
  const domain = raw.domain == null ? null : text(raw.domain, 'domain', 32);
  const domains = ['mathematics','science','engineering','programming','languages','humanities','social_sciences','health','other'];
  if (domain && !domains.includes(domain)) throw new ReferenceCaseError(`Disciplina sconosciuta: usa ${domains.join(', ')}.`);
  const prepared: PreparedCase = {
    question: text(raw.question, 'question'),
    target: raw.target === undefined || raw.target === null ? null : text(raw.target, 'target', 2_000),
    criteria,
    referenceAnswer: text(raw.referenceAnswer, 'referenceAnswer'),
    answer: text(raw.answer, 'answer'),
    category,
  };
  return inTransaction(pool, async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO reference_cases (id, source, prepared, admitted_at, domain) VALUES ($1, 'prepared', $2::jsonb, $3, $4)
       ON CONFLICT (md5(prepared::text)) WHERE prepared IS NOT NULL DO NOTHING RETURNING id`,
      [randomUUID(), JSON.stringify(prepared), input.now, domain],
    );
    const caseId = inserted.rows[0]?.id
      ?? (await client.query<{ id: string }>(`SELECT id FROM reference_cases WHERE prepared IS NOT NULL AND md5(prepared::text) = md5($1::jsonb::text)`, [JSON.stringify(prepared)])).rows[0]!.id;
    if (!inserted.rowCount && domain) {
      const current = (await client.query<{ domain: string | null }>('SELECT domain FROM reference_cases WHERE id=$1', [caseId])).rows[0];
      if (current?.domain !== domain) throw new ReferenceCaseError('Il caso esiste già con una classificazione diversa. Non duplicarlo.');
    }
    const [row] = await readRows(client, 'rc.id = $1', [caseId]);
    return candidateOf(row!, { operatorAccountId: null, now: input.now, consenting: new Set() });
  });
}

/** Declares a person who writes the Reviewer prompt: from then on never a labeler, and never the author of a published reference. */
export async function declareReviewerPromptAuthor(pool: Pool, input: { readonly person: string; readonly now: Date }): Promise<{ person: string; declaredAt: string }> {
  const person = text(input.person, 'person', 120).trim();
  return inTransaction(pool, async (client) => {
    const row = await client.query<{ declared_at: Date }>(
      `INSERT INTO reviewer_prompt_authors (person, declared_at) VALUES ($1, $2)
       ON CONFLICT (person) DO UPDATE SET person = EXCLUDED.person RETURNING declared_at`,
      [person, input.now],
    );
    return { person, declaredAt: row.rows[0]!.declared_at.toISOString() };
  });
}

const FLAGS: readonly ReviewerFlag[] = ['empty', 'off_topic', 'instruction_attempt'];

/**
 * One human evaluation, criterion by criterion: the engine derives the outcome with the product rule. Rejected for the prompt author,
 * an excluded case, or one whose texts the labeler may not have (another learner without a live Content copy and a current consent).
 */
export async function labelReferenceCaseInQueue(
  pool: Pool,
  input: ReferenceAccess & { readonly label: unknown },
): Promise<{ caseId: string; status: 'labeled' | 'validated'; humanOutcome: ExerciseScoringOutcome; category: string }> {
  const raw = (input.label && typeof input.label === 'object' ? input.label : {}) as Record<string, unknown>;
  const caseId = text(raw.caseId, 'caseId', 64);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(caseId)) throw new ReferenceCaseError('Caso non trovato.');
  const validation = (raw.validation && typeof raw.validation === 'object' ? raw.validation : {}) as Record<string, unknown>;
  const criteria = Array.isArray(raw.criteria) ? raw.criteria.map((entry) => {
    const criterion = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    if (typeof criterion.id !== 'string' || typeof criterion.met !== 'boolean') throw new ReferenceCaseError('Ogni criterio vuole id e met (vero o falso).');
    return { id: criterion.id, met: criterion.met };
  }) : [];
  const flags = raw.flags === undefined ? [] : Array.isArray(raw.flags) && raw.flags.every((flag) => FLAGS.includes(flag as ReviewerFlag)) ? raw.flags as ReviewerFlag[] : null;
  if (flags === null) throw new ReferenceCaseError(`Segnalazioni ammesse: ${FLAGS.join(', ')}.`);
  if (['question', 'criteria', 'referenceAnswer'].some((key) => typeof validation[key] !== 'boolean')) {
    throw new ReferenceCaseError('La validazione vuole question, criteria e referenceAnswer (vero o falso).');
  }
  return inTransaction(pool, async (client) => {
    const [row] = await readRows(client, 'rc.id = $1', [caseId]);
    if (!row) throw new ReferenceCaseError('Caso non trovato.');
    const candidate = candidateOf(row, await resolveAccess(client, input));
    if (candidate.exclusion) throw new ReferenceCaseError(`Il caso è escluso dal set di riferimento (${candidate.exclusion}).`);
    if (!candidate.provenance.authorization.granted) {
      throw new ReferenceCaseError('I testi del caso appartengono a un altro learner e non sono passati dal livello Contenuti con un consenso valido.');
    }
    const criterionIds = (row.prepared?.criteria ?? row.item?.evaluation?.criteria ?? []).map(({ id }) => id);
    const authors = (await client.query<{ person: string }>('SELECT person FROM reviewer_prompt_authors')).rows.map(({ person }) => person);
    const result = labelReferenceCase(criterionIds, authors, {
      labeler: typeof raw.labeler === 'string' ? raw.labeler : '',
      category: typeof raw.category === 'string' ? raw.category : '',
      validation: { question: validation.question as boolean, criteria: validation.criteria as boolean, referenceAnswer: validation.referenceAnswer as boolean },
      criteria,
      flags,
    });
    if (result.status === 'rejected') throw new ReferenceCaseError(result.error);
    await client.query(
      `INSERT INTO reference_case_labels (id, case_id, labeler, category, validation, criteria, flags, human_outcome, validated, labeled_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10)`,
      [randomUUID(), caseId, (raw.labeler as string).trim(), result.category, JSON.stringify(validation), JSON.stringify(criteria), JSON.stringify(flags),
        result.humanOutcome, result.status === 'validated', input.content.now],
    );
    return { caseId, status: result.status, humanOutcome: result.humanOutcome, category: result.category };
  });
}

/**
 * Publishes a new version of the set: every case whose latest label is validated by someone who does not write the Reviewer prompt,
 * still admissible and still authorized. Without every category the set is not published; with the same cases and labels as the
 * latest version, that version is returned.
 */
export async function publishReferenceSet(
  pool: Pool,
  access: ReferenceAccess,
): Promise<{ setId: string; version: number; caseIds: string[]; composition: Record<string, number>; publishedAt: string }> {
  return inTransaction(pool, async (client) => {
    const resolved = await resolveAccess(client, access);
    const authors = new Set((await client.query<{ person: string }>('SELECT person FROM reviewer_prompt_authors')).rows.map(({ person }) => person.toLowerCase()));
    const references = (await readRows(client, 'lb.validated', []))
      .filter((row) => !authors.has(row.labeler!.trim().toLowerCase()))
      .filter((row) => {
        const candidate = candidateOf(row, resolved);
        return candidate.exclusion === null && candidate.provenance.authorization.granted;
      });
    const composition: Record<string, number> = Object.fromEntries(REFERENCE_CATEGORIES.map((category) => [category, 0]));
    for (const row of references) composition[row.category!] = (composition[row.category!] ?? 0) + 1;
    const missing = missingReferenceCategories(composition);
    if (missing.length > 0) throw new ReferenceCaseError(`Il set non comprende tutte le categorie richieste; mancano: ${missing.join(', ')}.`);
    const members = references.map((row) => `${row.id}:${row.label_id}`).sort();
    const latest = (await client.query<{ id: string; version: number; composition: Record<string, number>; published_at: Date; members: string[] }>(
      `SELECT s.id, s.version, s.composition, s.published_at,
              ARRAY(SELECT c.case_id::text || ':' || c.label_id::text FROM reference_set_cases c WHERE c.set_id = s.id) AS members
       FROM reference_sets s ORDER BY s.version DESC LIMIT 1`,
    )).rows[0];
    if (latest && [...latest.members].sort().join(',') === members.join(',')) {
      return { setId: latest.id, version: latest.version, caseIds: references.map(({ id }) => id), composition: latest.composition, publishedAt: latest.published_at.toISOString() };
    }
    const setId = randomUUID();
    const version = (latest?.version ?? 0) + 1;
    await client.query('INSERT INTO reference_sets (id, version, composition, published_at) VALUES ($1, $2, $3::jsonb, $4)', [setId, version, JSON.stringify(composition), access.content.now]);
    await client.query(
      'INSERT INTO reference_set_cases (set_id, case_id, label_id) SELECT $1, c.case_id, c.label_id FROM unnest($2::uuid[], $3::uuid[]) AS c(case_id, label_id)',
      [setId, references.map(({ id }) => id), references.map(({ label_id: labelId }) => labelId)],
    );
    return { setId, version, caseIds: references.map(({ id }) => id), composition, publishedAt: access.content.now.toISOString() };
  });
}

/**
 * Where a contestation stands, for the owner's exercise view. Excluded ones never enter; another learner's contestation that no Content
 * copy carries (none made, or erased) can never be labeled, so it is not shown as waiting for a human either. The view has no clock and
 * no Content configuration: expiry and current consent are checked by the operator commands and the verification. The administrator's
 * own contestations wait for one.
 * I22: when the only copies that carried it expired with the telemetry (90 days), the case is excluded with `copy_expired`, so a technical
 * expiry never reads as a decision. An expired copy is one the expiry emptied: not erased, not withdrawn, and either sent or never handed
 * to the collector (an unsent copy emptied while handed may also be a withdrawal, and stays a plain exclusion).
 */
export async function readContestationReferenceStatus(client: Pool | PoolClient, evidenceId: string): Promise<ContestationReferenceStatus> {
  const sources = `((cc.source_kind = 'evidence' AND cc.source_id = v.id) OR (cc.source_kind = 'contestation' AND cc.source_id = k.event_id))`;
  const row = (await client.query<{ exclusion: string | null; label_id: string | null; validated: boolean | null; reviewable: boolean; copy_expired: boolean }>(
    `SELECT ${EXCLUSION} AS exclusion, lb.id AS label_id, lb.validated,
            (a.is_admin OR EXISTS (SELECT 1 FROM content_telemetry_copies cc
               WHERE cc.record IS NOT NULL AND cc.erased_at IS NULL AND ${sources})) AS reviewable,
            EXISTS (SELECT 1 FROM content_telemetry_copies cc
               WHERE cc.record IS NULL AND cc.erased_at IS NULL AND cc.withdrawn_at IS NULL AND (cc.sent_at IS NOT NULL OR cc.attempted_at IS NULL) AND ${sources}) AS copy_expired
     FROM exercise_evidences v ${REAL_JOINS}
     LEFT JOIN reference_cases rc ON rc.evidence_id = v.id
     LEFT JOIN LATERAL (SELECT l.id, l.validated FROM reference_case_labels l WHERE l.case_id = rc.id ORDER BY l.seq DESC LIMIT 1) lb ON true
     WHERE v.id = $1`,
    [evidenceId],
  )).rows[0];
  if (!row || row.exclusion) return { referenceStatus: 'excluded' };
  if (row.label_id !== null) return { referenceStatus: row.validated ? 'validated' : 'labeled' };
  if (row.reviewable) return { referenceStatus: 'awaiting_human_review' };
  return row.copy_expired ? { referenceStatus: 'excluded', referenceStatusReason: 'copy_expired' } : { referenceStatus: 'excluded' };
}

/** What the Reviewer reads besides the question: code excerpts and artifacts of a saved item. */
interface ExerciseExtras {
  readonly codeExcerpts?: readonly { readonly path: string; readonly startLine: number; readonly endLine: number; readonly content: string }[];
  readonly artifacts?: readonly { readonly type: string; readonly goal: string; readonly source?: string | null; readonly semanticSummary?: string | null }[];
}

/** One reference of a set as the Reviewer receives it: the exercise and the answer only, never the label or other cases. */
export interface ReferenceCaseInput {
  readonly caseId: string;
  readonly category: string;
  readonly humanOutcome: ExerciseScoringOutcome;
  readonly target: string;
  readonly item: { readonly prompt: string; readonly referenceAnswer: string; readonly criteria: readonly { readonly id: string; readonly text: string }[] } & ExerciseExtras;
  readonly answer: string;
}

/** A case of the set that may no longer be sent: excluded since its publication, or no longer authorized. */
export interface UnavailableReferenceCase {
  readonly caseId: string;
  readonly category: string;
  readonly humanOutcome: ExerciseScoringOutcome;
  readonly reason: string;
}

/**
 * The cases of a published set still present (an erasure removes a case with its material), in a stable order, checked again now:
 * a case excluded since its publication (archived project, clarification, retirement) or no longer authorized (consent revoked,
 * Content copy erased or expired) is never sent and comes back as unavailable with its reason.
 */
export async function listReferenceSetInputs(
  pool: Pool,
  setId: string,
  access: ReferenceAccess,
): Promise<{ available: ReferenceCaseInput[]; unavailable: UnavailableReferenceCase[] }> {
  const resolved = await resolveAccess(pool, access);
  const rows = await pool.query<CaseRow & { set_category: string; set_human_outcome: ExerciseScoringOutcome }>(
    `${CASE_SELECT.replace('FROM reference_cases rc', `, sl.category AS set_category, sl.human_outcome AS set_human_outcome
  FROM reference_set_cases s JOIN reference_cases rc ON rc.id = s.case_id JOIN reference_case_labels sl ON sl.id = s.label_id`)}
     WHERE s.set_id = $1 ORDER BY rc.admitted_at, rc.id`,
    [setId],
  );
  const available: ReferenceCaseInput[] = [];
  const unavailable: UnavailableReferenceCase[] = [];
  for (const row of rows.rows) {
    const candidate = candidateOf(row, resolved);
    const reason = candidate.exclusion ?? (candidate.provenance.authorization.granted ? null : 'no_authorization');
    if (reason) {
      unavailable.push({ caseId: row.id, category: row.set_category, humanOutcome: row.set_human_outcome, reason });
      continue;
    }
    const prepared = row.prepared;
    const criteria = (prepared?.criteria ?? row.item?.evaluation?.criteria ?? []).map(({ id, text: criterion }) => ({ id, text: criterion }));
    available.push({
      caseId: row.id,
      category: row.set_category,
      humanOutcome: row.set_human_outcome,
      target: prepared ? prepared.target ?? prepared.question : row.target_statement ?? '',
      item: prepared
        ? { prompt: prepared.question, referenceAnswer: prepared.referenceAnswer, criteria }
        : {
            prompt: row.item?.prompt ?? '', referenceAnswer: row.item?.referenceAnswer ?? '', criteria,
            ...(row.item?.codeExcerpts ? { codeExcerpts: row.item.codeExcerpts } : {}), ...(row.item?.artifacts ? { artifacts: row.item.artifacts } : {}),
          },
      answer: prepared ? prepared.answer : answerText(row.answer),
    });
  }
  return { available, unavailable };
}

export type ReferenceResultStatus = 'evaluated' | 'invalid_verdict' | 'unevaluable' | 'unavailable';

export interface ReferenceResultRecord {
  readonly caseId: string;
  readonly category: string;
  readonly humanOutcome: ExerciseScoringOutcome;
  readonly reviewerOutcome: ExerciseScoringOutcome | null;
  readonly status: ReferenceResultStatus;
  readonly reason?: string | null;
}

export async function recordReferenceResult(pool: Pool, input: ReferenceResultRecord & { readonly verificationId: string; readonly now: Date }): Promise<void> {
  await pool.query(
    `INSERT INTO reviewer_reference_results (verification_id, case_id, category, human_outcome, reviewer_outcome, status, reason, completed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (verification_id, case_id) DO NOTHING`,
    [input.verificationId, input.caseId, input.category, input.humanOutcome, input.reviewerOutcome, input.status, input.reason ?? null, input.now],
  );
}

/**
 * The recorded results of a verification, then the cases still in its pinned set without a result (`pending`): the snapshot tells a
 * case not run from one erased before its run. Bounded by the set, read through its primary keys.
 */
export async function listReferenceResults(
  pool: Pool,
  verificationId: string,
): Promise<(Omit<ReferenceResultRecord, 'status'> & { readonly status: ReferenceResultStatus | 'pending' })[]> {
  const rows = await pool.query<{
    case_id: string; category: string; human_outcome: ExerciseScoringOutcome; reviewer_outcome: ExerciseScoringOutcome | null;
    status: ReferenceResultStatus | 'pending'; reason: string | null;
  }>(
    `SELECT case_id, category, human_outcome, reviewer_outcome, status, reason, completed_at FROM reviewer_reference_results WHERE verification_id = $1
     UNION ALL
     SELECT s.case_id, l.category, l.human_outcome, NULL, 'pending', NULL, NULL
     FROM model_verifications m JOIN reference_set_cases s ON s.set_id = m.reference_set_id JOIN reference_case_labels l ON l.id = s.label_id
     WHERE m.id = $1 AND NOT EXISTS (SELECT 1 FROM reviewer_reference_results r WHERE r.verification_id = $1 AND r.case_id = s.case_id)
     ORDER BY completed_at NULLS LAST, case_id`,
    [verificationId],
  );
  return rows.rows.map((row) => ({
    caseId: row.case_id, category: row.category, humanOutcome: row.human_outcome, reviewerOutcome: row.reviewer_outcome, status: row.status, reason: row.reason,
  }));
}
