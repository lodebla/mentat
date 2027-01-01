import type { PretestOrientation, RoadmapStructure } from '@mentat/engine';

export interface ApprovedRoadmap extends RoadmapStructure {
  readonly concepts: readonly (RoadmapStructure['concepts'][number] & { readonly title: string })[];
  readonly targets: readonly (RoadmapStructure['targets'][number] & { readonly statement: string })[];
}

export function targetClassifications(roadmap: ApprovedRoadmap, orientations: readonly PretestOrientation[]): Record<string, PretestOrientation['status']> {
  const result: Record<string, PretestOrientation['status']> = {};
  for (const target of roadmap.targets) {
    const forConcept = orientations.filter((orientation) => orientation.conceptId === target.conceptId);
    const direct = forConcept.find((orientation) => orientation.origin === 'direct');
    const answers = direct?.supportResponses.filter((response) => response.targetId === target.id && response.targetRevision === target.revision) ?? [];
    const inferred = forConcept.find((orientation) => orientation.origin === 'inferred'
      && orientation.targetRevisions.some((ref) => ref.targetId === target.id && ref.revision === target.revision));
    if (answers.some(({ verdict }) => verdict === 'partial' || verdict === 'fail')) result[target.id] = 'needs_check';
    else if (answers.some(({ verdict }) => verdict === 'pass')) result[target.id] = 'verified_l2';
    else if (inferred) result[target.id] = 'presumed_known';
    else if (direct) result[target.id] = 'unassessed';
  }
  return result;
}

/** At conclusion and on a later reading use the same rule, with the evidence and available nodes of that instant. */
export function proposeNode(roadmap: ApprovedRoadmap, orientations: readonly PretestOrientation[], available: ReadonlySet<string>): { conceptId: string; reason: string } | null {
  const candidates = roadmap.concepts.filter(({ id }) => available.has(id));
  const status = (conceptId: string) => orientations.find((orientation) => orientation.conceptId === conceptId && orientation.origin === 'direct')?.status
    ?? orientations.find((orientation) => orientation.conceptId === conceptId)?.status;
  const needsCheck = candidates.find(({ id }) => status(id) === 'needs_check');
  if (needsCheck) {
    const missed = orientations.find((entry) => entry.conceptId === needsCheck.id && entry.origin === 'direct')!.supportResponses
      .find(({ verdict }) => verdict === 'partial' || verdict === 'fail')!;
    const gap = roadmap.targets.find((target) => target.id === missed.targetId)!;
    return { conceptId: needsCheck.id, reason: `Riparti da questo obiettivo: «${gap.statement}».` };
  }
  const unverified = candidates.find(({ id }) => status(id) !== 'verified_l2' && status(id) !== 'presumed_known');
  if (unverified) return { conceptId: unverified.id, reason: `«${unverified.title}» è disponibile e il pretest non lo ha verificato: è il primo passo utile.` };
  const first = candidates[0];
  return first ? { conceptId: first.id, reason: `Il pretest ha orientato i nodi disponibili; «${first.title}» è il primo da consolidare.` } : null;
}
