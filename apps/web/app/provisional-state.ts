import type { ProvisionalProjectEvent } from '@mentat/contract';

export interface ProvisionalDisplay {
  readonly turnId: string | null;
  /** Sequence of the confirmed event that announced the turn or work: provisional text never describes anything earlier. */
  readonly afterSeq?: number;
  readonly workId: string | null;
  readonly position: number;
  readonly state: 'streaming' | 'reading' | 'revising' | 'retracted' | 'interrupted' | 'provider_busy' | 'work_progress' | 'reconnecting';
  readonly text: string;
  readonly progressText?: string;
  readonly sources?: readonly string[];
  /** Epoch milliseconds after which a provider wait notice no longer describes the situation. */
  readonly expiresAt?: number;
}

export function provisionalKey(projectId: string, kind: 'turn' | 'work', id: string): string {
  return `${projectId}:${kind}:${id}`;
}

export function clearProjectProvisionals(current: ReadonlyMap<string, ProvisionalDisplay>, projectId: string): ReadonlyMap<string, ProvisionalDisplay> {
  return new Map([...current].filter(([key]) => !key.startsWith(`${projectId}:`)));
}

export function applyProvisionalEvent(current: ReadonlyMap<string, ProvisionalDisplay>, event: ProvisionalProjectEvent, now = Date.now()): ReadonlyMap<string, ProvisionalDisplay> {
  const isTurn = 'turnId' in event;
  const key = isTurn ? `${provisionalKey(event.projectId, 'turn', event.turnId)}${event.kind === 'tutor_reads' ? ':reads' : event.kind === 'provider_busy' ? ':busy' : ''}` : provisionalKey(event.projectId, 'work', event.workId);
  const previous = current.get(key);
  const next = new Map(current);
  switch (event.kind) {
    case 'tutor_reads':
      next.set(key, { turnId: event.turnId, workId: null, position: 0, state: 'reading', text: '', sources: event.sources });
      break;
    case 'tutor_delta':
    case 'work_delta': {
      next.delete(`${key}:busy`);
      if (previous?.state === 'streaming') {
        if (previous.position !== event.position) return current;
        next.set(key, { ...previous, position: event.position + event.text.length, text: previous.text + event.text });
      } else if (event.position === 0) {
        next.set(key, { turnId: isTurn ? event.turnId : null, workId: isTurn ? null : event.workId, position: event.text.length, state: 'streaming', text: event.text });
      }
      break;
    }
    case 'tutor_retracted':
      next.set(key, { turnId: event.turnId, workId: null, position: 0, state: 'revising', text: '' });
      break;
    case 'turn_snapshot':
      next.delete(`${key}:busy`);
      next.set(key, { turnId: event.turnId, workId: null, position: event.position, state: 'streaming', text: event.text });
      break;
    case 'work_retracted':
      next.set(key, { turnId: null, workId: event.workId, position: 0, state: 'retracted', text: '' });
      break;
    case 'work_snapshot':
      next.set(key, { turnId: null, workId: event.workId, position: event.position, state: 'streaming', text: event.text });
      break;
    case 'work_interrupted':
      next.set(key, { turnId: null, workId: event.workId, position: event.position, state: 'interrupted', text: event.text });
      break;
    case 'provider_busy':
      next.set(key, { turnId: isTurn ? event.turnId : null, workId: isTurn ? null : event.workId, position: 0, state: 'provider_busy', text: `Il provider è occupato, nuovo tentativo tra ${event.waitSeconds} s`, expiresAt: now + event.waitSeconds * 1000 });
      break;
    case 'work_progress':
      next.set(key, { turnId: null, workId: event.workId, position: previous?.position ?? 0, state: previous?.text ? 'streaming' : 'work_progress', text: previous?.text ?? '', progressText: `Lavoro in corso da ${event.elapsedSeconds} secondi.` });
      break;
  }
  const written = next.get(key);
  if (written && written.afterSeq === undefined) next.set(key, { ...written, afterSeq: event.afterSeq });
  return next;
}

/**
 * A snapshot that already knows a turn (its accepted event is at or before `asOfSeq`) and no longer shows it as the one being
 * answered has settled that turn: its provisional text must not outlive the confirmed fact. Without this, a resync or a reload
 * that skips the final event would leave the draft beside the confirmed entry forever.
 */
export function reconcileProvisionals(
  current: ReadonlyMap<string, ProvisionalDisplay>,
  snapshot: { readonly projectId: string; readonly asOfSeq: number; readonly conversation?: { readonly status: string; readonly turnId?: string } },
): ReadonlyMap<string, ProvisionalDisplay> {
  const answering = snapshot.conversation?.status === 'responding' ? snapshot.conversation.turnId : undefined;
  const settled = ([key, value]: [string, ProvisionalDisplay]) => key.startsWith(`${snapshot.projectId}:turn:`)
    && value.afterSeq !== undefined && value.afterSeq <= snapshot.asOfSeq && value.turnId !== answering;
  return [...current].some(settled) ? new Map([...current].filter((entry) => !settled(entry))) : current;
}

/** Drops the notices whose wait is over: the server states a wait once, it never revokes it. */
export function expireProvisionals(current: ReadonlyMap<string, ProvisionalDisplay>, now: number): ReadonlyMap<string, ProvisionalDisplay> {
  const live = [...current].filter(([, value]) => value.expiresAt === undefined || value.expiresAt > now);
  return live.length === current.size ? current : new Map(live);
}

/** An evaluation cycle that ends (valid, failed or retried) leaves no wait notice behind for its work. */
export function clearWorkProvisional(current: ReadonlyMap<string, ProvisionalDisplay>, projectId: string, workId: string): ReadonlyMap<string, ProvisionalDisplay> {
  const key = provisionalKey(projectId, 'work', workId);
  if (!current.has(key)) return current;
  const next = new Map(current);
  next.delete(key);
  return next;
}

/** The wait notice to show on the exercise evaluated by `workId`, shared by every panel that renders an exercise. */
export function providerBusyNotice(provisionals: readonly ProvisionalDisplay[], workId: string | undefined): string | undefined {
  return workId === undefined ? undefined : provisionals.find((provisional) => provisional.state === 'provider_busy' && provisional.workId === workId)?.text;
}
