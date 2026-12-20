import { createHash } from 'node:crypto';
import type { StudyCoachView } from '@mentat/contract';
import type { StudyTrial } from '@mentat/engine';

const ARMS = ['self_explanation', 'retrieval'] as const;
const MIN_SAMPLE = 20;
const MIN_PAIRS = 5;
type Arm = typeof ARMS[number];
export type Observation = StudyTrial & {
  experimentId: string | null;
  recall: 'success' | 'failure' | null;
  /** Identity of the previous eligible memory observation, not the previous event of another target. */
  previous: string | null;
};

/** Randomize the starting arm once per project and consent. Each concept is assigned independently.
 * The allocation of a concept is stable across reloads, waits, revisions to other nodes and changes of lesson. */
export function assignTechnique(experimentId: string, conceptId: string): Arm {
  const bit = createHash('sha256').update(experimentId).update('\0').update(conceptId).digest()[0]! & 1;
  return ARMS[bit]!;
}

/** Compare only the first delayed recall of a taught target, not a series of successful retries.
 * Match objective level, practice and retrieval format, initial outcome and timing window. No inference from waiting games. */
export function studyExperiment(trials: readonly Observation[], experimentId: string | null, paused: boolean, statusOnly = false): StudyCoachView['experiment'] {
  const sample = trials.filter((trial) => trial.verdict !== 'off_topic' && trial.verdict !== 'empty').length;
  const status = !experimentId ? 'off' : paused ? 'paused' : sample < MIN_SAMPLE ? 'collecting' : 'running';
  if (!experimentId || statusOnly) return { status, sample, minimum: MIN_SAMPLE, windows: [] };
  const byId = new Map(trials.map((trial) => [trial.id, trial]));
  const anchors = trials.filter((trial) => trial.experimentId === experimentId && trial.recall && trial.technique && ARMS.includes(trial.technique as Arm));
  const arms = new Map(anchors.map((trial) => [trial.id, trial.technique as Arm]));
  const windows = [{ days: 14, min: 12, max: 16 }, { days: 30, min: 25, max: 35 }].map(({ days, min, max }) => {
    const groups = new Map<string, Record<Arm, number[]>>();
    const seen = new Set<string>();
    const report = ARMS.map((technique) => ({ technique, count: 0, successes: 0, assigned: new Set(anchors.filter((t) => t.technique === technique).map((t) => t.targetId)).size }));
    for (const recall of trials) {
      if (!recall.previous || !recall.recall || recall.technique !== null || recall.delayDays === null || recall.delayDays < min || recall.delayDays > max || seen.has(recall.targetId)) continue;
      const arm = arms.get(recall.previous);
      if (!arm) continue;
      const anchor = byId.get(recall.previous)!;
      if (anchor.targetId !== recall.targetId || anchor.targetRevision !== recall.targetRevision) continue;
      const key = JSON.stringify([anchor.level, anchor.format, anchor.recall, recall.level, recall.format]);
      const group: Record<Arm, number[]> = groups.get(key) ?? { self_explanation: [], retrieval: [] };
      const success = Number(recall.recall === 'success');
      group[arm].push(success);
      groups.set(key, group);
      const entry = report.find((one) => one.technique === arm)!;
      entry.count++;
      entry.successes += success;
      seen.add(recall.targetId);
    }
    let matched = 0;
    let gap = 0;
    for (const pair of groups.values()) {
      const n = Math.min(pair.self_explanation.length, pair.retrieval.length);
      if (!n) continue;
      for (let i = 0; i < n; i++) gap += pair.self_explanation[i]! - pair.retrieval[i]!;
      matched += n;
    }
    return { days, arms: report, matched, difference: matched < MIN_PAIRS ? null : Math.round(100 * gap / matched) };
  });
  return { status, sample, minimum: MIN_SAMPLE, windows };
}
