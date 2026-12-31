'use client';

import type { ProjectSnapshot } from '@mentat/contract';
import { RingChart } from './progress-reading';
import { learnedObjectives } from './project-state';
import type { StudyStep } from './session-choice';

const stepLabels = {
  active: 'Sessione di studio in corso', paused: 'Sessione in pausa', pretest: 'Proposto dal pretest', learning: 'In corso', available: 'Da iniziare',
} satisfies Record<StudyStep['source'], string>;

/**
 * The project at a glance, at the top of «Roadmap»: how many nodes of the roadmap are learned, the next node to study with the one command
 * that opens it, and the review waiting for the project when there is one. The count stands alone, never beside a percentage. Shown once
 * the roadmap is approved; an archived project keeps the
 * figures and loses the commands. `reviewsDue` is the count of today's plan for this project when the caller has it.
 */
export function ProjectOverview({ snapshot, step, onStudy, onReview, reviewsDue }: {
  snapshot: ProjectSnapshot;
  step: StudyStep | null;
  onStudy: (nodeId: string) => void;
  onReview: () => void;
  reviewsDue?: number | null;
}) {
  const proposal = snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal : undefined;
  if (!proposal || proposal.concepts.length === 0) return null;
  const { projectId } = snapshot;
  const readOnly = Boolean(snapshot.archivedAt);
  const readiness = new Map(snapshot.focus.availability.map((entry) => [entry.conceptId, entry]));
  const entries = proposal.concepts.map((concept) => readiness.get(concept.id));
  const learned = entries.filter((entry) => entry?.progress === 'learned').length;
  const total = proposal.concepts.length;
  const targets = entries.reduce((sum, entry) => sum + (entry?.targetCount ?? 0), 0);
  const learnedTargets = entries.reduce((sum, entry) => sum + (entry?.learnedTargetCount ?? 0), 0);
  const objectives = learnedObjectives(learnedTargets, targets);
  const reconfirm = entries.reduce((sum, entry) => sum + (entry?.reconfirmTargetIds.length ?? 0), 0);
  const review = snapshot.review?.status === 'started' ? snapshot.review : null;
  const queued = review ? null : reviewsDue && reviewsDue > 0 ? reviewsDue : null;

  return (
    <section className="card overview" data-testid={`project-overview-${projectId}`}>
      <div className="overview-progress">
        <RingChart ratio={learned / total} tone="success" label={`Nodi appresi: ${learned} di ${total}. ${objectives}.`} />
        <p className="overview-figure">
          <span className="overview-number">{learned}<small> di {total}</small></span>
          <span className="overview-caption">Nodi appresi · {objectives}</span>
          {reconfirm > 0 && <span className="overview-caption" data-tone="warning">{reconfirm} da riconfermare</span>}
        </p>
      </div>
      <div className="overview-step">
        <p className="overview-label">Prossimo passo</p>
        {step ? (
          <>
            <p className="overview-title"><strong>{step.title}</strong><span className="overview-state">{stepLabels[step.source]}</span></p>
            {!readOnly && (
              <button type="button" className="primary" data-testid={`project-overview-study-${projectId}`} onClick={() => onStudy(step.nodeId)}>
                {step.source === 'pretest' || step.source === 'available' ? 'Studia ora' : 'Riprendi'}
              </button>
            )}
          </>
        ) : learned === total ? (
          <p className="overview-title"><strong>Tutti i nodi appresi</strong><span className="overview-state">I ripassi tengono vivo il ricordo.</span></p>
        ) : (
          <p className="overview-title">Scegli un nodo dalla mappa.</p>
        )}
      </div>
      {(review || queued) && (
        <div className="overview-review">
          <p className="overview-label">Ripasso</p>
          <p className="overview-title">
            <strong>{review ? `In corso · ${Math.max(1, review.position)} di ${review.items.length}` : `${queued} in coda per oggi`}</strong>
          </p>
          {!readOnly && (
            <button type="button" className="secondary" data-testid={`project-overview-review-${projectId}`} onClick={onReview}>Vai al ripasso</button>
          )}
        </div>
      )}
    </section>
  );
}
