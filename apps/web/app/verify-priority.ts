import type { Path } from './verify-path';
import type { Profile, Skill } from './verify-profile';
import type { Report } from './verify-report';

export const skillNames = {
  recognize: 'Riconoscere', recall: 'Ricordare', explain: 'Spiegare', application: 'Applicare', teach: 'Insegnare',
} satisfies Record<Skill, string>;
export const skills = Object.keys(skillNames) as Skill[];

export function isSkill(key: string): key is Skill {
  return Object.hasOwn(skillNames, key);
}

export type Priority = Report['gap'] | 'pair';

// The level describes the final task. The next exercise can address an earlier answer instead.
export function priority(path: Extract<Path, { phase: 'compare' }>, rows: Profile, gap: Report['gap']): Priority {
  if (path.self === 'no') return gap;
  if (rows.application?.value === 'yes' && rows.explain?.value === 'no') return 'explain';
  // Reading order only breaks ties between other explicit misses, not an estimate of severity.
  const missed = skills.find(key => rows[key]?.value === 'no');
  if (missed) return missed;

  // Unknown also covers untouched controls. Ask for a check, never infer a failed attempt.
  if (gap === 'source' || gap === 'retry' || gap === 'alone') return gap;
  for (const key of skills) {
    const row = rows[key];
    if (row?.value === 'unknown' && path.earlier[row.step]) return key;
  }
  if (isSkill(gap) && rows[gap]?.value === 'yes') return 'pair';
  return gap;
}
