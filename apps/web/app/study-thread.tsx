'use client';

import { useEffect, useState } from 'react';
import type { ProjectSnapshot, ReviewPlanView } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';
import type { StudyStep } from './session-choice';
import { Icon } from './icons';

/**
 * The first block of a project's conversation: the review today's plan holds for this project, or the one already started. It opens
 * «Ripasso», where the review runs; with nothing to review today it is not shown.
 */
export function StudyReviewCard({ snapshot, client, busy, onOpen }: {
  snapshot: ProjectSnapshot; client: MentatClient; busy: boolean;
  /** `plan`: today's plan, when the review is still to start. */
  onOpen: (plan: ReviewPlanView | null) => void;
}) {
  const [plan, setPlan] = useState<ReviewPlanView | null>(null);
  const reviewStatus = snapshot.review?.status ?? '';
  useEffect(() => {
    let live = true;
    void client.getReviewPlan().then((next) => { if (live) setPlan(next); }, () => { if (live) setPlan(null); });
    return () => { live = false; };
  }, [client, reviewStatus]);
  const started = snapshot.review?.status === 'started' ? snapshot.review : null;
  const proposed = plan?.projects.find((project) => project.projectId === snapshot.projectId && project.status === 'proposed');
  if (!started && !proposed) return null;
  const concepts = proposed ? new Set(proposed.items.map((item) => item.conceptId)).size : 0;
  return <section className="thread-card" data-level="proposal" aria-label="Ripasso di oggi" data-testid="study-review-card">
    <span className="thread-card-icon" aria-hidden="true"><Icon name="repeat" /></span>
    <div className="thread-card-body">
      <p className="thread-card-title">{started ? 'Ripasso in corso' : 'Ripasso di oggi'}</p>
      <p className="thread-card-text">{started
        ? `Sei a ${Math.max(1, started.position)} di ${started.items.length}.`
        : `${concepts === 1 ? '1 nodo' : `${concepts} nodi`} da ripassare · circa ${Math.max(1, Math.round(proposed!.estimatedSeconds / 60))} min`}</p>
    </div>
    <button type="button" data-testid={`study-review-open-${snapshot.projectId}`} disabled={busy} onClick={() => onOpen(started ? null : plan)}>{started ? 'Riprendi il ripasso' : 'Ripassa'}</button>
  </section>;
}

/** When the pretest has no starting point, offer the project's study step first, then alternatives and the map. */
export function StudyStartCard({ step, nodes, busy, message, onPick, onMap }: {
  step: StudyStep | null;
  nodes: readonly { readonly conceptId: string; readonly title: string; readonly access: 'recommendation' | 'learner_request' }[];
  busy: boolean; message: string;
  onPick: (conceptId: string, access: 'recommendation' | 'learner_request') => void; onMap: () => void;
}) {
  const resume = step?.source === 'paused' || step?.source === 'learning';
  return <section className="thread-card" data-level="active" aria-label="Da dove partire" data-testid="study-start-card">
    <div className="thread-card-body">
      <p className="thread-card-kicker">{resume ? 'Dove avevi lasciato' : 'Per iniziare'}</p>
      <p className="thread-card-title">{resume ? 'Vuoi riprendere lo studio?' : step ? 'Da quale nodo vuoi partire?' : 'Scegli un nodo dalla mappa per iniziare.'}</p>
      {step && <ul className="thread-card-choices" aria-label="Nodi di studio">
        <li><button type="button" className="primary" data-testid={`study-start-node-${step.nodeId}`} disabled={busy} onClick={() => onPick(step.nodeId, 'recommendation')}>
          {resume ? `Riprendi ${step.title}` : step.title}<Icon name="arrowRight" />
        </button></li>
        {nodes.map((node) => <li key={node.conceptId}>
          <button type="button" data-testid={`study-start-node-${node.conceptId}`} disabled={busy} onClick={() => onPick(node.conceptId, node.access)}>{node.title}<Icon name="arrowRight" /></button>
        </li>)}
      </ul>}
      <div className="actions"><button type="button" className="ghost" data-testid="study-start-map" onClick={onMap}><Icon name="map" />Scegli dalla mappa</button></div>
      <p role="status">{busy ? 'Apertura del nodo in corso…' : message}</p>
    </div>
  </section>;
}
