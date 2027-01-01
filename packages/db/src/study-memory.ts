import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { StudyCoachView } from '@mentat/contract';
import { compareMemoryObservations, fitPersonalMemory, reconstructMemory, uncountedMemoryObservation, type MemorySchedulerPolicy,
  type MemorySample, type PersonalMemoryFit, type ReconstructedMemoryState } from '@mentat/engine';
import { readMemoryObservations } from './learning-progress';
import { readProjectMemoryPolicy } from './memory-policies';

type Queryable = Pool | PoolClient;
type Observations = Awaited<ReturnType<typeof readMemoryObservations>>;
interface LinkRow {
  evidence_id: string; target_id: string; target_revision: string; deferred_until: string | null; deferred_policy: MemorySchedulerPolicy | null;
  criterion: string | null; assessed_level: 2 | 3 | null; met: boolean | null;
}
/** A link names its criterion, level and outcome together, or none of them. */
type Link = LinkRow & ({ criterion: string; assessed_level: 2 | 3; met: boolean } | { criterion: null; assessed_level: null; met: null });
const key = (id: string, revision: string) => `${id}\0${revision}`;
const HOUR = 3_600_000;

type Credit = { source: Observations[number]; met: false | null };

/** A verified use may move one due date. It cannot change the rating or stability of the card.
 * Both lists follow answer order, including the project sequence at equal timestamps. */
function deferral(memory: Extract<ReconstructedMemoryState, { status: 'scheduled' }>, history: Observations, credits: Credit[]) {
  const recalls = history.filter((entry) => !uncountedMemoryObservation(entry));
  const anchor = recalls.at(-1);
  if (anchor?.recallOutcome !== 'success' || recalls.at(-2)?.recallOutcome !== 'success') return null;
  const due = Date.parse(memory.dueAt);
  const hours = Math.min(48, Math.floor((due - Date.parse(anchor.answeredAt)) / (8 * HOUR)));
  if (hours < 1) return null;
  if (history.some((entry) => entry.validity === 'active' && !entry.afterClarification && entry.administrationType !== 'pretest'
      && compareMemoryObservations(entry, anchor) > 0 && entry.verdict !== 'pass' && entry.verdict !== 'empty' && entry.verdict !== 'off_topic')) return null;
  if (credits.some(({ source, met }) => met === false && compareMemoryObservations(source, anchor) > 0)) return null;

  const contradicted = new Set<string>();
  let next = 0;
  for (const { source, met } of credits) {
    if (met !== null || source.verdict !== 'pass') continue;
    const relation = key(source.targetId, source.targetRevision);
    // Only the first measured recall after this use can contradict it. A later lapse may concern a different interval.
    while (next < recalls.length && compareMemoryObservations(recalls[next]!, source) <= 0) next++;
    if (next < recalls.length) {
      if (recalls[next]!.recallOutcome === 'failure') contradicted.add(relation);
      continue;
    }
    if (compareMemoryObservations(source, anchor) <= 0 || contradicted.has(relation)) continue;
    if (Date.parse(source.answeredAt) >= due || Date.parse(source.recordedAt) >= due) continue;
    return { evidenceId: source.id, dueAt: new Date(due + HOUR * hours) };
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
    // The fit excludes mixed histories. The mode map also prevents applying a fit from other cards to a mixed one.
    const formats = new Set(samples.map((sample) => sample.mode));
    for (const mode of formats) fits.set(mode, await fitPersonalMemory(samples, mode, baseline));
  }
  const links = (await db.query<LinkRow>(`SELECT c.evidence_id,c.target_id,l.target_revision,l.criterion_id AS criterion,l.assessed_level,c.met,
      m.memory->>'dueAt' AS deferred_until,m.policy AS deferred_policy
    FROM study_target_links l JOIN study_credits c ON c.work_id=l.work_id AND c.target_id=l.target_id
    LEFT JOIN target_memory_states m ON $2 AND m.project_id=l.project_id AND m.target_id=l.target_id AND m.target_revision=l.target_revision
      AND m.memory->>'deferralEvidenceId'=c.evidence_id::text
    WHERE l.project_id=$1 ORDER BY l.target_id`, [projectId, report])).rows as Link[];
  const byAnswer = new Map<string, Link[]>();
  for (const link of links) {
    const group = byAnswer.get(link.evidence_id);
    if (group) group.push(link); else byAnswer.set(link.evidence_id, [link]);
  }
  const indirect = new Map<string, Credit[]>();
  // Reuse the same validity and order as the primary observation, not the order of the credit IDs.
  if (byAnswer.size) for (const source of observations) {
    if (source.validity !== 'active') continue;
    const entries = byAnswer.get(source.id);
    if (!entries) continue;
    for (const link of entries) {
      if (link.met === true) continue;
      const id = key(link.target_id, link.target_revision);
      const group = indirect.get(id);
      const credit: Credit = { source, met: link.met };
      if (group) group.push(credit); else indirect.set(id, [credit]);
    }
  }
  const policyFor = (id: string) => fits.get(modes.get(id) ?? '')?.policy ?? baseline;
  function originalForTarget(targetId: string, targetRevision: string, saved?: MemorySchedulerPolicy) {
    const id = key(targetId, targetRevision);
    return reconstructMemory({ targetId, targetRevision, observations: groups.get(id) ?? [] }, saved ?? policyFor(id));
  }
  async function forTarget(targetId: string, targetRevision: string) {
    const id = key(targetId, targetRevision);
    const result = await originalForTarget(targetId, targetRevision);
    const credits = indirect.get(id);
    if (!credits || result.memory.status !== 'scheduled') return result;
    const credit = deferral(result.memory, groups.get(id)!, credits);
    if (!credit) return result;
    return { ...result, memory: { ...result.memory, dueAt: credit.dueAt.toISOString(), card: { ...result.memory.card, dueAt: credit.dueAt },
      deferralEvidenceId: credit.evidenceId } };
  }
  return { fits, byAnswer, indirect, policyFor, originalForTarget, forTarget };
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
  targets: readonly { id: string; revision: string; statement: string }[], now: Date): Promise<Pick<StudyCoachView, 'memory' | 'links' | 'deferrals'>> {
  const observations = await readMemoryObservations(db, projectId);
  const deferrals: StudyCoachView['deferrals'] = [];
  const links: StudyCoachView['links'] = [];
  if (!observations.length) return { memory: [], links, deferrals };
  const plan = await projectSchedule(db, projectId, observations, await readProjectMemoryPolicy(db, projectId), true);
  const memory = Array.from(plan.fits.values(), ({ mode, status, training, validation, targets, mixedTargets, late, baselineLoss, candidateLoss }) =>
    ({ mode, status, training, validation, targets, mixedTargets, late, baselineLoss, candidateLoss }));
  if (!plan.byAnswer.size) return { memory, links, deferrals };
  const statements = new Map(targets.map((target) => [key(target.id, target.revision), target.statement]));
  // Only the history is limited to 20 whole answers. A current due date may depend on an older one.
  let answers = 0;
  for (let i = observations.length - 1; i >= 0; i--) {
    const source = observations[i]!;
    const group = plan.byAnswer.get(source.id);
    if (!group || source.validity !== 'active') continue;
    const sourceStatement = statements.get(key(source.targetId, source.targetRevision));
    const sourceOutcome = source.verdict;
    if (sourceOutcome !== 'pass' && sourceOutcome !== 'partial' && sourceOutcome !== 'fail') continue;
    const before = links.length;
    const inHistory = answers < 20 && sourceStatement !== undefined;
    for (const row of group) {
      if (!inHistory && !row.deferred_until) continue;
      const targetStatement = statements.get(key(row.target_id, row.target_revision));
      if (!targetStatement) continue;
      const common = { exerciseId: source.administrationId, answeredAt: source.answeredAt, sourceTargetId: source.targetId,
        targetId: row.target_id, targetStatement };
      let extensionHours = 0;
      if (row.deferred_until && row.deferred_policy && Date.parse(row.deferred_until) > now.getTime()) {
        // Both dates must use the weights stored with this card, not the fit a new answer would receive today.
        const { memory: original } = await plan.originalForTarget(row.target_id, row.target_revision, row.deferred_policy);
        if (original.status === 'scheduled') {
          extensionHours = (Date.parse(row.deferred_until) - Date.parse(original.dueAt)) / HOUR;
          deferrals.push({ ...common, sourceStatement: sourceStatement ?? null, originalDueAt: original.dueAt, dueAt: row.deferred_until });
        }
      }
      if (!inHistory) continue;
      links.push(row.criterion === null
        ? { ...common, sourceStatement, sourceOutcome, criterion: null, level: null, outcome: null, extensionHours }
        : { ...common, sourceStatement, sourceOutcome, criterion: row.criterion, level: row.assessed_level, outcome: row.met ? 'pass' : 'fail', extensionHours: 0 });
    }
    if (links.length > before) answers++;
  }
  deferrals.sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  return { memory, links, deferrals };
}
