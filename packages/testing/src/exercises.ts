import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';

/** The calls of the SDK client the helpers need, so that the harness does not depend on the SDK. */
interface ProjectReader {
  getProject(projectId: string): Promise<{ readonly exercises?: readonly { readonly exerciseId: string }[]; readonly conversation?: { readonly status: string } }>;
}
interface ExerciseClient<Request, Receipt> extends ProjectReader {
  administerExercise(projectId: string, request: Request): Promise<Receipt>;
}

/**
 * Waits until no Tutor turn of the project's active session is running. TAUGHT: the outcome of every exercise of the active study session
 * starts a return turn in the transaction that commits it, and the product refuses a new exercise until that turn ends (the UI disables
 * its buttons meanwhile, `commentingExercise`): the learner asks for the next exercise once the Tutor has commented the last one.
 */
export async function tutorTurnDone(client: ProjectReader, projectId: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((await client.getProject(projectId)).conversation?.status === 'responding') {
    if (Date.now() >= deadline) throw new Error(`The Tutor turn of project ${projectId} did not end within ${timeoutMs} ms.`);
    await delay(100);
  }
}

/** «Mettimi alla prova» as the learner can ask it: once the running Tutor turn, if any, has ended (see `tutorTurnDone`). */
export async function administerExercise<Request, Receipt>(client: ExerciseClient<Request, Receipt>, projectId: string, request: Request): Promise<Receipt> {
  await tutorTurnDone(client, projectId);
  return client.administerExercise(projectId, request);
}

/**
 * Administers an exercise (see `administerExercise`) and returns its id. With a ready item the receipt names the exercise; without one
 * (the pool is still being filled, or a replacement is being prepared) the receipt only accepts a preparation and the worker administers
 * the item when it is ready: the exercise is then the one the project did not have before the command.
 */
export async function administeredExerciseId<Request>(
  client: ExerciseClient<Request, { readonly refs: { readonly exerciseId?: string } }>, projectId: string, request: Request, timeoutMs = 120_000,
): Promise<string> {
  const known = new Set(((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId));
  const receipt = await administerExercise(client, projectId, request);
  if (receipt.refs.exerciseId) return receipt.refs.exerciseId;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const created = ((await client.getProject(projectId)).exercises ?? []).find(({ exerciseId }) => !known.has(exerciseId));
    if (created) return created.exerciseId;
    await delay(100);
  }
  throw new Error(`The preparation was accepted, but no exercise was administered within ${timeoutMs} ms.`);
}

export interface StudyPassSeed {
  readonly projectId: string;
  readonly targetId: string;
  /** The level of the passed exercise; 1 by default, so that the next study exercise of the target is at level 2. */
  readonly level?: 1 | 2;
  /** When the exercise was shown and answered: the test's clock; by default the project's latest event, on the app's clock (which may be fixed). */
  readonly at?: Date;
}

/**
 * Records a valid study pass of the learner on a target's current revision, as an evaluated exercise of the active study session would
 * leave it (a closed level-1 item by default). The code chooses the level of a study exercise one step above the highest valid pass, so a
 * test that needs the learner on a level-2 exercise seeds the level-1 pass instead of answering one. Returns the exercise id, or null
 * when the target already has a pass at that level or above on its current revision outside the pretest (nothing is recorded): a pretest
 * pass never counts in the ladder.
 */
export async function seedStudyPass(databaseUrl: string, seed: StudyPassSeed): Promise<string | null> {
  const level = seed.level ?? 1;
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    // One transaction under the project's lock, as the product commits an evaluation: the worker never reads the exercise without its evidence.
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [seed.projectId]);
    const project = (await client.query<{ account_id: string; revision: string | null; session_id: string | null; passed: boolean; last_at: Date }>(
      `SELECT p.account_id, COALESCE((SELECT max(ev.occurred_at) FROM project_events ev WHERE ev.project_id = p.id), p.created_at) AS last_at,
              (SELECT t->>'revision' FROM project_roadmaps r, jsonb_array_elements(r.proposal->'targets') t WHERE r.project_id = p.id AND r.status = 'approved' AND t->>'id' = $2) AS revision,
              (SELECT s.id FROM learning_sessions s WHERE s.project_id = p.id AND s.status = 'active' AND s.kind = 'study') AS session_id,
              EXISTS (SELECT 1 FROM exercise_evidences e JOIN exercise_administrations a ON a.id = e.exercise_id
                      WHERE e.project_id = p.id AND e.target_id = $2 AND e.outcome = 'pass' AND NOT e.after_clarification AND (a.item->>'level')::int >= $3
                        AND NOT EXISTS (SELECT 1 FROM assessment_runs ar WHERE ar.id = a.assessment_run_id AND ar.kind = 'pretest')
                        AND e.target_revision = (SELECT t->>'revision' FROM project_roadmaps r, jsonb_array_elements(r.proposal->'targets') t WHERE r.project_id = p.id AND r.status = 'approved' AND t->>'id' = $2)) AS passed
       FROM projects p WHERE p.id = $1`, [seed.projectId, seed.targetId, level])).rows[0];
    if (!project?.revision) throw new Error(`No approved target ${seed.targetId} in project ${seed.projectId}.`);
    if (project.passed) return null;
    const at = seed.at ?? project.last_at;
    const exerciseId = randomUUID();
    const common = { itemId: `seeded-pass-${exerciseId}`, knowledgeTarget: seed.targetId, targetRevision: project.revision, memoryMeasurement: 'none', difficultyBand: 'intermediate',
      level, prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', estimatedDurationSeconds: 30, version: 1, status: 'validated' };
    const [item, response] = level === 1
      ? [{ ...common, type: 'multiple_choice', options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }] },
        { type: 'multiple_choice', selectedOptionIds: ['o1'] }]
      : [{ ...common, type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'] }] },
        { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] }];
    const workId = randomUUID();
    const runId = randomUUID();
    await client.query(
      `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, session_id, target_statement,
         evaluation_status, answer, answered_at, answer_event_id, difficulty_status, perceived_difficulty, difficulty_reported_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, 'Obiettivo', 'evaluated', $9::jsonb, $7, $10, 'recorded', 'easy', $7)`,
      [exerciseId, project.account_id, seed.projectId, JSON.stringify(item), seed.targetId, project.revision, at, project.session_id, JSON.stringify({ kind: 'answer', response }), randomUUID()]);
    await client.query(
      `INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at)
       VALUES ($1, $2, $1, $3, 'evaluate_exercise', 'completed', 1, $4, $4)`, [workId, project.account_id, seed.projectId, at]);
    await client.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at) VALUES ($1, $2, $3, 1, 'evaluated', $4, $4)`,
      [runId, exerciseId, workId, at]);
    // Measures no recall (closed item, `memoryMeasurement: 'none'`), under the project's memory policy in force, as the evaluation commits it.
    await client.query(
      `INSERT INTO exercise_evidences (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome, criteria, detail, answered_at,
         engine_version, policy_version, created_at, recall_outcome, fsrs_rating, recall_rule_version, scheduler_policy_version)
       SELECT $1, $2, $3, $4, p.id, $5, $6, 'pass', '[]'::jsonb, '{}'::jsonb, $7, 'seeded', 'seeded', $7, 'not_measured', NULL, m.recall_rule_version, m.version
       FROM projects p JOIN memory_policies m ON m.version = p.memory_policy_version WHERE p.id = $8`,
      [randomUUID(), exerciseId, runId, project.account_id, seed.targetId, project.revision, at, seed.projectId]);
    await client.query('COMMIT');
    return exerciseId;
  } finally {
    // Closing the connection rolls back a transaction left open.
    client.release(true);
    await pool.end();
  }
}

/** The answer a fake reviewer scripted with `probeVerdict` accepts. */
export const PROBE_RIGHT_ANSWER = 'Tengo tutte le righe della tabella a sinistra';

/**
 * The draft a fake exercise generator returns for a pretest probe (a preparation request that carries `concept`): one short open question
 * at level 2 on the requested target, in the requested band.
 */
export function probeDraft(request: { readonly itemId?: string; readonly targetId?: string; readonly targetRevision?: string | number; readonly difficultyBand?: string }, sequence: number) {
  return {
    itemId: request.itemId ?? `probe-${request.targetId}-${sequence}`, knowledgeTarget: request.targetId, targetRevision: String(request.targetRevision ?? '1'),
    difficultyBand: request.difficultyBand ?? 'easy', level: 2, memoryMeasurement: 'recall', type: 'open_short', estimatedDurationSeconds: 40, version: 1, status: 'draft',
    prompt: `Che cosa succede alle righe senza corrispondenza? (${request.targetId} ${sequence})`, referenceAnswer: 'Restano, con NULL a destra.',
    evaluation: { criteria: [{ id: 'c1', text: 'Dice che restano', measurement: 'recall' }, { id: 'c2', text: 'Nomina i NULL', measurement: 'recall' }] },
  };
}

/** The verdict of a fake reviewer on a probe draft's criteria: both met, quoting the answer, when the reviewer's input holds `PROBE_RIGHT_ANSWER`. */
export function probeVerdict(reviewerInput: string) {
  const met = reviewerInput.includes(PROBE_RIGHT_ANSWER);
  return { criteria: ['c1', 'c2'].map((id) => ({ id, met, quote: met ? PROBE_RIGHT_ANSWER : null })), misconceptions: [], flags: [] };
}
