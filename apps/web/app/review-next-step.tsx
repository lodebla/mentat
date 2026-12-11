'use client';

import { useRef, useState } from 'react';
import type { ProjectSnapshot, ReviewSessionView } from '@mentat/contract';
import { recommendedNextNodes } from '@mentat/engine';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';

/** The session switch of the dashboard (the same as «Studia questo nodo»): it opens the study view once the change is confirmed. */
export type ReviewNodeChoice = (nodeId: string, access: 'recommendation' | 'learner_request', expectedActivationVersion: number, onConfirmation: (message: string) => void) => Promise<string>;

/**
 * T21: between two trials the learner asked, in so many words, to study or to change node. The code answered with the choice (no Tutor
 * turn): the node of the review itself or a recommended one, through the same `next_node` and session switch as in a study session.
 * The recommended nodes are those the map shows «Consigliato» now, not the ones of the moment the step was proposed.
 * The remaining reviews stay not completed: «Riprendi il ripasso di oggi» finds them again, with the same session and activities.
 */
export function ReviewNextStep({ snapshot, review, client, title, onChoose }: {
  snapshot: ProjectSnapshot; review: ReviewSessionView; client: MentatClient; title: (conceptId: string) => string; onChoose: ReviewNodeChoice;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  // A `next_node` whose answer was lost is sent again with the same commandId.
  const pending = useRef<{ readonly version: number; readonly commandId: string } | null>(null);
  const step = snapshot.conversation?.sessionId === review.sessionId ? snapshot.conversation.nextStep : undefined;
  if (step?.reason !== 'learner_request' || step.proposal.kind !== 'choose_node') return null;
  const reviewNode = snapshot.focus.sessions.find((session) => session.sessionId === review.sessionId)?.nodeId;
  const nodes = [
    ...(reviewNode ? [{ conceptId: reviewNode, access: 'learner_request' as const }] : []),
    ...recommendedNextNodes(reviewNode ?? '', snapshot.focus.availability),
  ];
  const choose = async (nodeId: string, access: 'recommendation' | 'learner_request') => {
    const version = snapshot.focus.activationVersion;
    const commandId = pending.current?.version === version ? pending.current.commandId : newCommandId();
    pending.current = { version, commandId };
    setBusy(true);
    setMessage('');
    try {
      await client.nextNode(snapshot.projectId, { commandId, expectedActivationVersion: version });
      pending.current = null;
      const outcome = await onChoose(nodeId, access, version, setMessage);
      if (outcome) setMessage(outcome);
    } catch (error) {
      if (error instanceof MentatApiError && error.status < 500) pending.current = null;
      setMessage(error instanceof MentatApiError && error.code === 'stale' ? 'La sessione è cambiata in un’altra scheda: ricarica prima di scegliere.' : 'Il cambio non è partito: riprova.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label="Passo richiesto">
      <p>I ripassi rimasti restano da fare: li ritrovi con «Riprendi il ripasso di oggi».</p>
      <ul>{nodes.map(({ conceptId, access }) => <li key={conceptId}>
        <button type="button" data-testid={`review-next-step-${snapshot.projectId}-${conceptId}`} disabled={busy} onClick={() => void choose(conceptId, access)}>
          {conceptId === reviewNode ? `Studia questo nodo: ${title(conceptId)}` : `Passa a ${title(conceptId)}`}
        </button>
      </li>)}</ul>
      {message && <p role="status">{message}</p>}
    </section>
  );
}
