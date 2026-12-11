export type EvidenceValidity = 'active' | 'contested' | 'invalidated';

export type EvidenceVerdict =
  | 'pass'
  | 'partial'
  | 'fail'
  | 'dont_know'
  | 'empty'
  | 'off_topic'
  | 'technical_failure';

/** `pretest`: the answer to a pretest probe, a hint that orients its concept and feeds nothing else (`feedsLearning`). */
export type EvidenceAdministrationType = 'exercise' | 'deferred_review' | 'pretest';
export type PerceivedDifficulty = 'easy' | 'effortful' | 'very_hard' | null;

export interface Evidence {
  readonly id: string;
  readonly administrationId: string;
  readonly poolItemId: string;
  readonly poolItemVersion: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly snapshotId: string | null;
  readonly level: 1 | 2 | 3;
  readonly administrationType: EvidenceAdministrationType;
  readonly response: string;
  readonly verdict: EvidenceVerdict;
  readonly answeredAt: string;
  readonly recordedAt: string;
  readonly sequence: number;
  readonly afterClarification: boolean;
  readonly perceivedDifficulty: PerceivedDifficulty;
  readonly reviewerVersion: string | null;
  readonly engineVersion: string;
  readonly policyVersion: string;
}

/**
 * Whether an evidence feeds the learner's state beyond the pretest orientation. A pretest answer stays in history and orients its concept;
 * it feeds nothing else: no concession of any kind (started, attempted, learned, access support), no ladder level, no FSRS memory or due
 * review, no Elo update, no trial of the difficulty selection or of the persistent-error gate, no coverage.
 */
export function feedsLearning(evidence: Pick<Evidence, 'administrationType'>): boolean {
  return evidence.administrationType !== 'pretest';
}

export interface EvidenceValidityEvent {
  readonly eventId: string;
  readonly evidenceId: string;
  readonly sequence: number;
  readonly occurredAt: string;
  readonly type: Exclude<EvidenceValidity, 'active'>;
  readonly reason: string;
}

export interface EvidenceValidityProjection {
  readonly evidenceId: string;
  readonly validity: EvidenceValidity;
  readonly eventId: string | null;
}

interface EvidenceDisposition {
  readonly validity: Exclude<EvidenceValidity, 'active'>;
  readonly eventId: string;
  readonly sequence: number;
}

export function projectEvidenceValidity(
  evidences: readonly Evidence[],
  events: readonly EvidenceValidityEvent[],
): EvidenceValidityProjection[] {
  const evidenceById = new Map<string, Evidence>();
  for (const evidence of evidences) {
    if (!evidenceById.has(evidence.id)) evidenceById.set(evidence.id, evidence);
  }

  const seenEventIds = new Set<string>();
  const dispositions = new Map<string, EvidenceDisposition>();
  for (const event of events) {
    if (seenEventIds.has(event.eventId)) continue;
    seenEventIds.add(event.eventId);

    const evidence = evidenceById.get(event.evidenceId);
    if (!evidence || event.sequence < evidence.sequence) continue;

    const current = dispositions.get(event.evidenceId);
    if (event.type === 'invalidated') {
      if (current?.validity !== 'invalidated' || current.sequence <= event.sequence) {
        dispositions.set(event.evidenceId, {
          validity: 'invalidated',
          eventId: event.eventId,
          sequence: event.sequence,
        });
      }
    } else if (!current || (current.validity === 'contested' && current.sequence <= event.sequence)) {
      dispositions.set(event.evidenceId, {
        validity: 'contested',
        eventId: event.eventId,
        sequence: event.sequence,
      });
    }

  }
  return evidences.map((evidence) => {
    const disposition = dispositions.get(evidence.id);
    return {
      evidenceId: evidence.id,
      validity: disposition?.validity ?? 'active',
      eventId: disposition?.eventId ?? null,
    };
  });
}
