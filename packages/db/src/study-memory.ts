import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { StudyCoachView } from '@mentat/contract';
import { fitPersonalMemory, reconstructMemory, uncountedMemoryObservation, type MemorySchedulerPolicy,
  type MemorySample, type PersonalMemoryFit, type ReconstructedMemoryState } from '@mentat/engine';
import { readMemoryObservations } from './learning-progress';
import { readProjectMemoryPolicy } from './memory-policies';

type Queryable = Pool | PoolClient;
type Observations = Awaited<ReturnType<typeof readMemoryObservations>>;
type Link = { id: string; exercise_id: string; evidence_id: string; target_id: string; target_revision: string; source_target: string;
  answered_at: Date; contested: boolean } & (
    | { criterion: string; assessed_level: 2 | 3; met: boolean }
    | { criterion: null; assessed_level: null; met: null }
  );
const key = (id: string, revision: string) => `${id}\0${revision}`;
const HOUR = 3_600_000;

/** A successful advanced exercise can defer one already scheduled strong recall by at most 1/8 of its interval
 * (two days maximum). It does not create an observation, reset elapsed time or increase the FSRS card's stability.
 * Do not accumulate credits. After a later unsuccessful explicit recall discard the relation's weight. */
function deferral(memory: ReconstructedMemoryState, history: Observations, credits: Link[]) {
  if (memory.status !== 'scheduled' || !credits.length) return null;
  const recalls = history.filter((entry) => !uncountedMemoryObservation(entry));
  if (recalls.length < 2 || recalls.slice(-2).some((entry) => entry.recallOutcome !== 'success')) return null;
  const anchor = Date.parse(memory.lastMemoryReviewAt);
  if (credits.some((c) => !c.contested && c.met === false && c.answered_at.getTime() >= anchor)) return null;
  const due = Date.parse(memory.dueAt);
  const hours = Math.min(48, Math.floor((due - anchor) / (8 * HOUR)));
  if (hours < 1 || history.some((entry) => entry.validity === 'active' && !entry.afterClarification && entry.administrationType !== 'pretest'
      && Date.parse(entry.answeredAt) >= anchor && entry.verdict !== 'pass')) return null;
  const failed = new Set<string>();
  const lastFailure = recalls.findLast((entry) => entry.recallOutcome === 'failure');
  for (const credit of credits) {
    if (credit.contested || credit.criterion !== null) continue;
    if (lastFailure && Date.parse(lastFailure.answeredAt) > credit.answered_at.getTime()) failed.add(credit.source_target);
    if (credit.answered_at.getTime() <= anchor || credit.answered_at.getTime() >= due || failed.has(credit.source_target)) continue;
    return { id: credit.id, evidenceId: credit.evidence_id, hours, dueAt: new Date(due + HOUR * hours) };
  }
  return null;
}

/** A single fit per mode, never one per target. Reuse this calculation for evaluation, contestation, erasure and policy migration. */
export async function projectSchedule(db: Queryable, projectId: string, observations: Observations, baseline: MemorySchedulerPolicy, report = false) {
  const groups = new Map<string, Observations>();
  for (const observation of observations) {
    const id = key(observation.targetId, observation.targetRevision);
    const group = groups.get(id);
    if (group) group.push(observation); else groups.set(id, [observation]);
  }
  const modes = new Map<string, string | null>();
  const fits = new Map<string, PersonalMemoryFit>();
  // Avoid scheduling backtests on every keystroke or for a project that cannot meet the holdout minimum.
  if (report || observations.length >= 125) {
    const kinds = (await db.query<{ id: string; mode: string }>(`SELECT e.id,a.item->>'type' AS mode FROM exercise_evidences e
      JOIN exercise_administrations a ON a.id=e.exercise_id WHERE e.project_id=$1 AND e.fsrs_rating IS NOT NULL`, [projectId])).rows;
    const kind = new Map(kinds.map((row) => [row.id, row.mode]));
    const samples: MemorySample[] = [];
    for (const row of observations) {
      const mode = kind.get(row.id);
      if (!mode || uncountedMemoryObservation(row)) continue;
      const id = key(row.targetId, row.targetRevision);
      const prior = modes.get(id);
      modes.set(id, prior === undefined || prior === mode ? mode : null);
      samples.push({ ...row, mode });
    }
    // A card has just one due date. Mixing exercise formats invalidates both the candidate's fit and its use for that card.
    const homogeneous = samples.filter((row) => modes.get(key(row.targetId, row.targetRevision)) === row.mode);
    for (const mode of new Set(samples.map((sample) => sample.mode))) fits.set(mode, await fitPersonalMemory(homogeneous, mode, baseline));
  }
  const links = (await db.query<Link>(`SELECT c.id,c.evidence_id,e.exercise_id,c.target_id,l.target_revision,e.target_id AS source_target,
      l.criterion_id AS criterion,l.assessed_level,c.met,e.answered_at,EXISTS(SELECT 1 FROM evidence_contestations ct WHERE ct.evidence_id=e.id) AS contested
    FROM study_target_links l JOIN study_credits c ON c.work_id=l.work_id AND c.target_id=l.target_id JOIN exercise_evidences e ON e.id=c.evidence_id
    WHERE l.project_id=$1 ORDER BY e.answered_at,l.target_id,c.id`, [projectId])).rows;
  const indirect = new Map<string, Link[]>();
  for (const link of links) {
    if (link.met === true) continue;
    const id = key(link.target_id, link.target_revision);
    const group = indirect.get(id);
    if (group) group.push(link); else indirect.set(id, [link]);
  }
  const policyFor = (id: string) => fits.get(modes.get(id) ?? '')?.policy ?? baseline;
  const hours = new Map<string, number>();
  async function forTarget(targetId: string, targetRevision: string) {
    const id = key(targetId, targetRevision);
    const history = groups.get(id) ?? [];
    const result = await reconstructMemory({ targetId, targetRevision, observations: history }, policyFor(id));
    if (result.memory.status === 'scheduled') {
      const credit = deferral(result.memory, history, indirect.get(id) ?? []);
      if (credit) {
        hours.set(credit.id, credit.hours);
        return { ...result, memory: { ...result.memory, dueAt: credit.dueAt.toISOString(), card: { ...result.memory.card, dueAt: credit.dueAt },
          deferralEvidenceId: credit.evidenceId } };
      }
    }
    return result;
  }
  return { fits, links, indirect, policyFor, hours, forTarget };
}

/** Never recalculate Elo or the actual rating of a recall when a human retracts a prerequisite. */
export async function restoreScheduleAfterRevocation(db: PoolClient, projectId: string, targetId: string, revision: string,
  event: { seq: number; eventId: string }) {
  const card = await db.query<{ source: string | null; due: string }>(`SELECT memory->>'deferralEvidenceId' AS source, memory->>'dueAt' AS due
    FROM target_memory_states WHERE project_id=$1 AND target_id=$2 AND target_revision=$3 AND memory->>'status'='scheduled'
      AND (memory ? 'deferralEvidenceId' OR EXISTS (
        SELECT 1 FROM study_target_links WHERE project_id=$1 AND target_id=$2 AND target_revision=$3 AND criterion_id IS NULL
      ))`, [projectId,targetId,revision]);
  const previous = card.rows[0];
  if (!previous) return;
  const schedule = await projectSchedule(db, projectId, await readMemoryObservations(db, projectId), await readProjectMemoryPolicy(db, projectId));
  const result = await schedule.forTarget(targetId, revision);
  const source = 'deferralEvidenceId' in result.memory ? result.memory.deferralEvidenceId : null;
  if (source === previous.source && result.memory.dueAt === previous.due) return;
  await updateCard(db, projectId, targetId, revision, event, result);
}

async function updateCard(db: PoolClient, projectId: string, targetId: string, revision: string,
  { seq, eventId }: { seq: number; eventId: string }, result: Awaited<ReturnType<typeof reconstructMemory>>) {
  await db.query(`WITH updated AS (
    UPDATE target_memory_states SET last_event_seq=$4,memory=$5::jsonb,policy=$6::jsonb
      WHERE project_id=$1 AND target_id=$2 AND target_revision=$3
      RETURNING project_id,target_id,target_revision,last_event_seq,memory,policy
    ) INSERT INTO memory_snapshots (project_id,target_id,target_revision,event_seq,memory,policy,id,event_id)
    SELECT project_id,target_id,target_revision,last_event_seq,memory,policy,$7,$8 FROM updated`,
  [projectId,targetId,revision,seq,JSON.stringify(result.memory),JSON.stringify(result.policy),randomUUID(),eventId]);
}

/** Refit dependent cards in the same commit, recording only real changes. The primary exercise alone owns the answer snapshot. */
export async function scheduleAnswer(db: PoolClient, input: { projectId: string; targetId: string; revision: string; eventId: string; seq: number }, policy: MemorySchedulerPolicy) {
  const { projectId, targetId, revision, eventId, seq } = input;
  const observations = await readMemoryObservations(db, projectId);
  const schedule = await projectSchedule(db, projectId, observations, policy);
  const dependents = await db.query<{ target_id: string; target_revision: string; version: string; due: string; source: string | null }>(
    `SELECT target_id,target_revision,memory->>'schedulerPolicyVersion' AS version,memory->>'dueAt' AS due,memory->>'deferralEvidenceId' AS source FROM target_memory_states
     WHERE project_id=$1 AND (target_id<>$2 OR target_revision<>$3) AND memory->>'status'='scheduled'
       AND ($4::boolean OR memory->>'schedulerPolicyVersion' LIKE '%+personal:%' OR memory ? 'deferralEvidenceId')`,
  [projectId,targetId,revision,schedule.indirect.size > 0 || [...schedule.fits.values()].some((fit) => fit.status === 'improved')]);
  for (const old of dependents.rows) {
    const id = key(old.target_id, old.target_revision);
    if (!old.source && !schedule.indirect.has(id) && schedule.policyFor(id).schedulerPolicyVersion === old.version) continue;
    const result = await schedule.forTarget(old.target_id, old.target_revision);
    const source = 'deferralEvidenceId' in result.memory ? result.memory.deferralEvidenceId : null;
    if (result.memory.schedulerPolicyVersion === old.version && result.memory.dueAt === old.due && source === old.source) continue;
    await updateCard(db, projectId, old.target_id, old.target_revision, { seq, eventId }, result);
  }
  return schedule.forTarget(targetId, revision);
}

export async function studyMemoryReport(db: Queryable, projectId: string,
  targets: readonly { id: string; revision: string; statement: string }[]): Promise<Pick<StudyCoachView, 'memory' | 'links'>> {
  const observations = await readMemoryObservations(db, projectId);
  if (!observations.length) return { memory: [], links: [] };
  const plan = await projectSchedule(db, projectId, observations, await readProjectMemoryPolicy(db, projectId), true);
  for (const group of plan.indirect.values()) await plan.forTarget(group[0]!.target_id, group[0]!.target_revision);
  const memory = Array.from(plan.fits.values(), ({ mode, status, training, validation, targets, baselineLoss, candidateLoss }) =>
    ({ mode, status, training, validation, targets, baselineLoss, candidateLoss }));
  const links: StudyCoachView['links'] = [];
  if (!plan.links.length) return { memory, links };
  const statements = new Map(targets.map((target) => [key(target.id, target.revision), target.statement]));
  const byAnswer = new Map<string, Link[]>();
  for (const link of plan.links) {
    if (link.contested || !statements.has(key(link.target_id, link.target_revision))) continue;
    const group = byAnswer.get(link.evidence_id);
    if (group) group.push(link); else byAnswer.set(link.evidence_id, [link]);
  }
  // Use answer order, including the event sequence for ties. Never cut a response between two criteria.
  let answers = 0;
  for (let i = observations.length - 1; i >= 0 && answers < 20; i--) {
    const source = observations[i]!;
    const group = byAnswer.get(source.id);
    if (!group || source.validity !== 'active') continue;
    const sourceStatement = statements.get(key(source.targetId, source.targetRevision));
    const sourceOutcome = source.verdict;
    if (!sourceStatement || (sourceOutcome !== 'pass' && sourceOutcome !== 'partial' && sourceOutcome !== 'fail')) continue;
    answers++;
    for (const row of group) {
      const common = { exerciseId: row.exercise_id, answeredAt: source.answeredAt, sourceTargetId: source.targetId, sourceStatement, sourceOutcome,
        targetId: row.target_id, targetStatement: statements.get(key(row.target_id, row.target_revision))! } as const;
      links.push(row.criterion === null
        ? { ...common, criterion: null, level: null, outcome: null, extensionHours: plan.hours.get(row.id) ?? 0 }
        : { ...common, criterion: row.criterion, level: row.assessed_level, outcome: row.met ? 'pass' : 'fail', extensionHours: 0 });
    }
  }
  return { memory, links };
}
