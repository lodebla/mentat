/**
 * What the Tutor may talk about between the trials of a review (Review spec, «Sessione di review»; decision Q9): the concepts of the
 * planned items and the learned prerequisites, direct or indirect, that are due again or to reconfirm. The trials and the advance stay
 * the plan's; the Tutor only explains, asks or shows within this scope.
 */

export interface ReviewConversationInput {
  readonly roadmap: {
    readonly concepts: readonly { readonly id: string; readonly prerequisiteIds: readonly string[] }[];
    readonly targets: readonly { readonly id: string; readonly conceptId: string; readonly revision: string }[];
  };
  /** Concepts of the review's planned items. */
  readonly reviewConceptIds: readonly string[];
  readonly concepts: readonly { readonly conceptId: string; readonly progress: string }[];
  readonly targets: readonly { readonly targetId: string; readonly needsVerification: boolean }[];
  readonly memory: readonly { readonly targetId: string; readonly targetRevision: string; readonly dueAt: string | null }[];
  /** Explicit time: a target is due when its due date is not after it. */
  readonly now: Date;
}

export interface PrerequisiteToRevisit {
  readonly conceptId: string;
  readonly targets: readonly { readonly targetId: string; readonly targetRevision: string; readonly reason: 'due' | 'needs_verification'; readonly dueAt: string | null }[];
}

export interface ReviewConversationScope {
  /** Learned prerequisites of the planned concepts with a target due by `now` or to reconfirm, in roadmap order. */
  readonly prerequisites: readonly PrerequisiteToRevisit[];
  /** The concepts a Tutor action may name: the planned ones, then the prerequisites to revisit. */
  readonly conceptIds: readonly string[];
}

export function reviewConversationScope(input: ReviewConversationInput): ReviewConversationScope {
  const prerequisitesOf = new Map(input.roadmap.concepts.map((concept) => [concept.id, concept.prerequisiteIds]));
  const reached = new Set<string>();
  const pending = input.reviewConceptIds.flatMap((conceptId) => prerequisitesOf.get(conceptId) ?? []);
  while (pending.length > 0) {
    const conceptId = pending.pop()!;
    if (reached.has(conceptId)) continue;
    reached.add(conceptId);
    pending.push(...(prerequisitesOf.get(conceptId) ?? []));
  }
  const learned = new Set(input.concepts.filter((concept) => concept.progress === 'learned').map((concept) => concept.conceptId));
  const toReconfirm = new Set(input.targets.filter((target) => target.needsVerification).map((target) => target.targetId));
  const time = input.now.getTime();
  const prerequisites = input.roadmap.concepts.filter((concept) => reached.has(concept.id) && learned.has(concept.id)).flatMap((concept): PrerequisiteToRevisit[] => {
    const targets = input.roadmap.targets.filter((target) => target.conceptId === concept.id).flatMap((target): PrerequisiteToRevisit['targets'] => {
      if (toReconfirm.has(target.id)) return [{ targetId: target.id, targetRevision: target.revision, reason: 'needs_verification' as const, dueAt: null }];
      const memory = input.memory.find((entry) => entry.targetId === target.id && entry.targetRevision === target.revision);
      return memory?.dueAt && Date.parse(memory.dueAt) <= time
        ? [{ targetId: target.id, targetRevision: target.revision, reason: 'due' as const, dueAt: memory.dueAt }]
        : [];
    });
    return targets.length > 0 ? [{ conceptId: concept.id, targets }] : [];
  });
  return {
    prerequisites,
    conceptIds: [...new Set([...input.reviewConceptIds, ...prerequisites.map((prerequisite) => prerequisite.conceptId)])],
  };
}
