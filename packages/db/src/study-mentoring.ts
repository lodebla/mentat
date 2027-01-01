import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { SetStudyCoachRequest, StudyCoachView } from '@mentat/contract';
import { STUDY_STRATEGIES, studyCoach, type RoadmapProposalTarget, type RoadmapStructure, type StudyCoachInput, type StudyTechnique } from '@mentat/engine';
import { appendProjectEvent, canonicalJson, completedReceipt, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { withdrawAccountDataExports } from './data-exports';
import { isProjectArchived } from './object-lifecycle';
import { assignTechnique, studyExperiment } from './study-experiment';
import { studyTrials } from './study-data';
import { studyMemoryReport } from './study-memory';

type Queryable = Pool | PoolClient;
type Active = NonNullable<StudyCoachView['active']>;
type Proposal = Omit<RoadmapStructure, 'concepts' | 'targets'> & {
  concepts: readonly { id: string; title: string; prerequisiteIds: readonly string[] }[];
  targets: readonly RoadmapProposalTarget[];
};
type Scope = { projectId: string; sessionId: string; conceptId: string };
export type StudySuggestion = { technique: StudyTechnique; hintLevel: StudyCoachInput['hintLevel']; experimentId: string | null; version: number; at: string };
const strategies = (Object.keys(STUDY_STRATEGIES) as StudyTechnique[]).map((id) => {
  const { label, strength, condition, source } = STUDY_STRATEGIES[id];
  return { id, label, strength, condition, source };
});

async function context(db: Queryable, projectId: string, accountId?: string) {
  const result = await db.query<{
    activation_version: number; session_id: string | null; node_id: string | null; proposal: Proposal | null;
    version: number | null; waiting_enabled: boolean | null; minutes: StudyCoachView['preferences']['minutes'] | null;
    technique: StudyTechnique | null; experiment_id: string | null;
  }>(`SELECT p.activation_version,s.id AS session_id,s.node_id,r.proposal,c.version,c.waiting_enabled,c.minutes,c.technique,c.experiment_id
    FROM projects p LEFT JOIN study_preferences c ON c.project_id=p.id
    LEFT JOIN learning_sessions s ON s.project_id=p.id AND s.status='active' AND s.kind='study'
    LEFT JOIN project_roadmaps r ON r.project_id=p.id AND r.status='approved'
    WHERE p.id=$1 AND ($2::uuid IS NULL OR p.account_id=$2)`, [projectId, accountId ?? null]);
  const row = result.rows[0];
  if (!row) return null;
  const preferences = { minutes: row.minutes ?? 15, waitingEnabled: row.waiting_enabled ?? true, technique: row.technique, experiment: !!row.experiment_id };
  return { version: row.version ?? 0, preferences, experimentId: row.experiment_id, roadmap: row.proposal, activationVersion: row.activation_version,
    scope: row.session_id && row.node_id ? { sessionId: row.session_id, conceptId: row.node_id, projectId } : null };
}

type Context = NonNullable<Awaited<ReturnType<typeof context>>>;
function related(ctx: Context, concept: string) {
  const nodes = ctx.roadmap?.concepts ?? [];
  const before = nodes.find((node) => node.id === concept)?.prerequisiteIds ?? [];
  return nodes.filter((node) => node.id !== concept && (before.includes(node.id) || node.prerequisiteIds.includes(concept)
    || node.prerequisiteIds.some((id) => before.includes(id)))).map((node) => ({ id: node.id, title: node.title }));
}

async function currentCheckIn(db: Queryable, scope: Scope) {
  const row = (await db.query<{ version: number; prediction: Active['checkIn']['predictedDifficulty']; reflection: Active['checkIn']['reflection']; confused_with: string | null }>(
    'SELECT version, prediction, reflection, confused_with FROM study_check_ins WHERE session_id=$1 AND concept_id=$2', [scope.sessionId, scope.conceptId])).rows[0];
  return { version: row?.version ?? 0, checkIn: { predictedDifficulty: row?.prediction ?? null, reflection: row?.reflection ?? null, confusedWith: row?.confused_with ?? null } };
}

export async function setStudyCoach(pool: Pool, input: SetStudyCoachRequest & { projectId: string; accountId: string; now: Date }): Promise<CommandOutcome> {
  const { projectId, accountId, commandId, change, now } = input;
  const sessionId = change.type === 'check_in' ? change.sessionId : null;
  const payload = { sessionId, digest: createHash('sha256').update(canonicalJson(change)).digest('hex') };
  return runCommand(pool, { projectId, accountId, commandId, commandType: 'set_study_coach', payload, now }, async (scope) => {
    const { client } = scope;
    const ctx = await context(client, projectId, accountId);
    if (!ctx) return { kind: 'not_found' };
    const version = change.expectedVersion + 1;
    if (change.type === 'preferences') {
      if (ctx.version !== change.expectedVersion) return { kind: 'stale', currentVersion: ctx.version };
      const p = change.preferences;
      await client.query(`INSERT INTO study_preferences (project_id,version,minutes,technique,experiment_id,waiting_enabled,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (project_id) DO UPDATE SET version=EXCLUDED.version,minutes=EXCLUDED.minutes,
        technique=EXCLUDED.technique,experiment_id=EXCLUDED.experiment_id,waiting_enabled=EXCLUDED.waiting_enabled,updated_at=EXCLUDED.updated_at`,
      [projectId, version, p.minutes, p.technique, p.experiment ? ctx.experimentId ?? randomUUID() : null, p.waitingEnabled, now]);
      if (!p.waitingEnabled) {
        const closed = await client.query<{ session_id: string; id: string }>("UPDATE waiting_practices SET status='discarded',closed_at=$2 WHERE project_id=$1 AND status='open' AND NOT targeted RETURNING session_id,id", [projectId, now]);
        for (const row of closed.rows) await appendProjectEvent(client, { projectId, sessionId: row.session_id, type: 'waiting_practice_changed', now, causedBy: commandId,
          refs: { sessionId: row.session_id }, data: { practiceId: row.id } });
      }
      if (!p.experiment && ctx.experimentId) await client.query('UPDATE study_guidance SET experiment_id=NULL WHERE project_id=$1 AND experiment_id=$2', [projectId, ctx.experimentId]);
    } else {
      if (!ctx.scope || ctx.scope.sessionId !== change.sessionId || ctx.scope.conceptId !== change.conceptId || ctx.activationVersion !== change.activationVersion) {
        return { kind: 'stale', currentVersion: ctx.activationVersion };
      }
      const current = await currentCheckIn(client, ctx.scope);
      if (current.version !== change.expectedVersion) return { kind: 'stale', currentVersion: current.version };
      const { confusedWith, reflection, predictedDifficulty } = change.checkIn;
      if (confusedWith && !related(ctx, change.conceptId).some((item) => item.id === confusedWith)) {
        return { kind: 'invalid_request', message: 'Scegli un concetto collegato nella mappa attuale.' };
      }
      await client.query(`INSERT INTO study_check_ins (session_id,concept_id,project_id,prediction,reflection,confused_with,version,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (session_id,concept_id) DO UPDATE SET prediction=EXCLUDED.prediction,reflection=EXCLUDED.reflection,
        confused_with=EXCLUDED.confused_with,version=EXCLUDED.version,updated_at=EXCLUDED.updated_at`,
      [change.sessionId,change.conceptId,projectId,predictedDifficulty,reflection,confusedWith,version,now]);
    }
    if (version > 1) await withdrawAccountDataExports(client, accountId, now);
    const refs = { projectId, ...(sessionId ? { sessionId } : {}) };
    const { seq } = await appendProjectEvent(client, { projectId, sessionId, type: 'study_coach_changed', now, causedBy: commandId, refs, data: { version } });
    const receipt = completedReceipt(input, refs, seq);
    await storeCommand(scope, receipt, seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}

/** A new exercise, correct answer, or change of subject ends a series of explanations and requests. */
async function interaction(db: Queryable, scope: Scope, hint: boolean) {
  const history = await db.query<{ action: string; hint_level: StudyCoachInput['hintLevel'] | null; question_outcome: string | null; interrupted: boolean }>(
    `SELECT e.action,g.hint_level,e.question_outcome,e.interrupted FROM tutor_study_entries e LEFT JOIN study_guidance g ON g.entry_id=e.id
     WHERE e.session_id=$1 AND e.author='tutor' AND e.teach_back IS NULL AND e.seq > COALESCE((SELECT max(c.seq) FROM tutor_node_changes c WHERE c.session_id=$1),0)
       AND e.seq > COALESCE((SELECT max(p.seq) FROM project_events p WHERE p.session_id=$1 AND p.event_type='exercise_administered'),0)
     ORDER BY e.seq DESC LIMIT 12`, [scope.sessionId]);
  let consecutiveExplanations = 0;
  let interruptions = 0;
  let priorAttempts = 0;
  for (const [index, entry] of history.rows.entries()) {
    if (entry.question_outcome === 'correct') break;
    if (entry.action === 'explain' && index === consecutiveExplanations) consecutiveExplanations++;
    if (entry.interrupted) interruptions++;
    if (entry.question_outcome === 'incorrect') priorAttempts++;
  }
  const hintLevel = history.rows[0]?.hint_level ?? 0;
  return { consecutiveExplanations, interruptions, priorAttempts, hintLevel, requestedHelp: hint ? hintLevel + 1 : 0 };
}

async function advise(db: Queryable, projectId: string, ctx: Context, now: Date, forTurn: boolean, hint: boolean, activity?: StudyTechnique) {
  const trials = ctx.roadmap ? await studyTrials(db, projectId, ctx.roadmap, now) : [];
  const experiment = studyExperiment(trials, ctx.experimentId, !!ctx.preferences.technique, forTurn);
  const { scope } = ctx;
  if (!scope) return { experiment, active: null, delivery: null };
  const { version, checkIn } = await currentCheckIn(db, scope);
  const neighbors = related(ctx, scope.conceptId);
  if (checkIn.confusedWith && !neighbors.some((node) => node.id === checkIn.confusedWith)) checkIn.confusedWith = null;
  const state = await interaction(db, scope, hint);
  const allocation = ctx.experimentId && !hint && !activity && experiment.status === 'running' ? assignTechnique(ctx.experimentId, scope.conceptId) : null;
  const choice = studyCoach({ conceptId: scope.conceptId, trials, ...checkIn, ...state, activity, hintLevel: forTurn && !hint ? 0 : state.hintLevel,
    minutes: ctx.preferences.minutes, relatedConceptIds: neighbors.map((node) => node.id), technique: ctx.preferences.technique, experiment: allocation });
  const { tutorInstruction, ...guidance } = choice;
  const active: Active = { sessionId: scope.sessionId, conceptId: scope.conceptId, activationVersion: ctx.activationVersion,
    version, checkIn, related: neighbors, guidance };
  const suggestion: StudySuggestion = { technique: choice.technique, hintLevel: hint ? choice.hintLevel : 0, experimentId: choice.techniqueSource === 'experiment' ? ctx.experimentId : null,
    version: ctx.version, at: now.toISOString() };
  return { experiment, active, delivery: { instruction: tutorInstruction, suggestion } };
}

export async function readStudyCoach(db: Queryable, input: { accountId: string; projectId: string; now: Date }): Promise<StudyCoachView | undefined> {
  const ctx = await context(db, input.projectId, input.accountId);
  if (!ctx || await isProjectArchived(db, input.projectId)) return;
  const { active, experiment } = await advise(db, input.projectId, ctx, input.now, false, false);
  const { memory, links } = await studyMemoryReport(db, input.projectId, ctx.roadmap?.targets ?? []);
  return { preferences: ctx.preferences, version: ctx.version, strategies, experiment, active, memory, links };
}

export async function teachingGuidance(db: Queryable, input: Scope & { now: Date; hint: boolean; activity?: StudyTechnique }) {
  const ctx = await context(db, input.projectId);
  if (!ctx?.scope || ctx.scope.sessionId !== input.sessionId || ctx.scope.conceptId !== input.conceptId) return null;
  return (await advise(db, input.projectId, ctx, input.now, true, input.hint, input.activity)).delivery;
}

/** Same transaction as delivery. Do not retain an assignment whose consent changed while the model was running. */
export async function saveStudyGuidance(db: PoolClient, input: Scope & { entryId: string; suggestion: StudySuggestion }) {
  const { suggestion: s } = input;
  await db.query(`INSERT INTO study_guidance(entry_id,project_id,session_id,concept_id,technique,hint_level,experiment_id,suggested_at)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8 WHERE $7::uuid IS NULL OR EXISTS (
      SELECT 1 FROM study_preferences WHERE project_id=$2 AND experiment_id=$7 AND technique IS NULL)`,
  [input.entryId,input.projectId,input.sessionId,input.conceptId,s.technique,s.hintLevel,s.experimentId,s.at]);
}
