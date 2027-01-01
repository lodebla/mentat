'use client';

import { useRef, useState } from 'react';
import type { Conversation, RetryTutorRequest } from '@mentat/contract';
import { MentatApiError, newCommandId } from '@mentat/sdk';
import { Icon } from './icons';

interface Props {
  conversation: Conversation;
  version: number;
  prefix: 'tutor' | 'preparation';
  pending: boolean;
  onRetry: (command: RetryTutorRequest) => Promise<void>;
}

// Key this notice by turn and activation. A lost receipt belongs to this failure, never to the next one.
export function TutorFailure({ conversation, version, prefix, pending, onRetry }: Props) {
  const commandId = useRef<string | null>(null);
  const [notice, setNotice] = useState<'stale' | 'unconfirmed' | null>(null);
  const { sessionId, turnId } = conversation;
  async function retry() {
    if (!sessionId || !turnId || pending) return;
    setNotice(null);
    commandId.current ??= newCommandId();
    try {
      await onRetry({ commandId: commandId.current, sessionId, expectedTurnId: turnId, expectedActivationVersion: version });
    } catch (error) {
      const details = error instanceof MentatApiError ? error.details : null;
      const stale = details && 'conflictType' in details && details.conflictType === 'tutor_turn_changed';
      setNotice(stale ? 'stale' : 'unconfirmed');
    }
  }
  if (notice === 'stale') {
    return <div role="alert" className="tutor-callout" data-tone="warning">
      <Icon name="alert" />
      <p>La conversazione è cambiata. Se non si aggiorna, ricarica la pagina.</p>
    </div>;
  }
  return <div role="alert" className="tutor-callout" data-tone="danger">
    <Icon name="error" />
    <p>{conversation.message}.{conversation.unavailability === 'reconnect_required' && <> <a href="/account" data-testid={`${prefix}-failure-account`}>Account</a></>}
      {notice === 'unconfirmed' && <> Non ho ricevuto conferma. Se l’errore resta, premi di nuovo «Riprova».</>}
    </p>
    <button type="button" data-testid={`${prefix}-retry-turn`} disabled={pending} aria-busy={pending} onClick={() => void retry()}><Icon name="repeat" />Riprova</button>
  </div>;
}
