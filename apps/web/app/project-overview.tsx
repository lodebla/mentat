'use client';

import type { ProjectSnapshot } from '@mentat/contract';
import { RingChart } from './progress-reading';
import { learnedObjectives } from './project-state';

type Availability = ProjectSnapshot['focus']['availability'][number];
type Step = { readonly nodeId: string; readonly title: string; readonly state: string; readonly resume: boolean };

/**
 * The node to study next, from the projection the backend calculated (the UI adds no rule of its own): the node of the active study
 * session, else the first node in roadmap order already begun, else the first one open to start. None once every node is learned.
 */
function nextStep(snapshot: ProjectSnapshot, concepts: readonly { readonly id: string; readonly title: string }[]): Step | null {
  const { focus } = snapshot;
  const title = (nodeId: string) => concepts.find((concept) => concept.id === nodeId)?.title ?? nodeId;
  const active = focus.sessions.find((session) => session.sessionId === focus.activeSessionId && session.kind === 'study');
  if (active) return { nodeId: active.nodeId, title: title(active.nodeId), state: 'Sessione di studio in corso', resume: true };
  const projection = (id: string) => focus.availability.find((entry) => entry.conceptId === id);
  const inOrder = concepts.map((concept) => ({ concept, entry: projection(concept.id) })).filter((item): item is { concept: typeof item.concept; entry: Availability } => item.entry !== undefined);
  const begun = inOrder.find(({ entry }) => entry.progress === 'learning' && entry.availability !== 'locked');
  if (begun) return { nodeId: begun.concept.id, title: begun.concept.title, state: 'In corso', resume: true };
  const open = inOrder.find(({ entry }) => entry.progress === 'unseen' && entry.availability === 'available')
    ?? inOrder.find(({ entry }) => entry.progress !== 'learned' && entry.recommendation);
  return open ? { nodeId: open.concept.id, title: open.concept.title, state: 'Da iniziare', resume: false } : null;
}

/**
 * The project at a glance, at the top of «Roadmap»: how many nodes of the roadmap are learned, the next node to study with the one command
 * that opens it, and the review waiting for the project when there is one. The count stands alone, never beside a percentage. Shown once
 * the roadmap is approved; an archived project keeps the
 * figures and loses the commands. `reviewsDue` is the count of today's plan for this project when the caller has it.
 */
export function ProjectOverview({ snapshot, onStudy, onReview, reviewsDue }: {
  snapshot: ProjectSnapshot;
  onStudy: (nodeId: string) => void;
  onReview: () => void;
  reviewsDue?: number | null;
}) {
  const proposal = snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal : undefined;
  if (!proposal || proposal.concepts.length === 0) return null;
  const { projectId } = snapshot;
  const readOnly = Boolean(snapshot.archivedAt);
  const entries = proposal.concepts.map((concept) => snapshot.focus.availability.find((entry) => entry.conceptId === concept.id));
  const learned = entries.filter((entry) => entry?.progress === 'learned').length;
  const total = proposal.concepts.length;
  const targets = entries.reduce((sum, entry) => sum + (entry?.targetCount ?? 0), 0);
  const learnedTargets = entries.reduce((sum, entry) => sum + (entry?.learnedTargetCount ?? 0), 0);
  const objectives = learnedObjectives(learnedTargets, targets);
  const reconfirm = entries.reduce((sum, entry) => sum + (entry?.reconfirmTargetIds.length ?? 0), 0);
  const step = nextStep(snapshot, proposal.concepts);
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
            <p className="overview-title"><strong>{step.title}</strong><span className="overview-state">{step.state}</span></p>
            {!readOnly && (
              <button type="button" className="primary" data-testid={`project-overview-study-${projectId}`} onClick={() => onStudy(step.nodeId)}>
                {step.resume ? 'Riprendi' : 'Studia ora'}
              </button>
            )}
          </>
        ) : (
          <p className="overview-title"><strong>Tutti i nodi appresi</strong><span className="overview-state">I ripassi tengono vivo il ricordo.</span></p>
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
