import { substantive } from './verify-evidence';

export type RecallState =
  | { readonly phase: 'recall'; readonly draft: string }
  | { readonly phase: 'compare' | 'reading'; readonly first: string | null; readonly note: string }
  | { readonly phase: 'expired' };

export type RecallEvent =
  | { readonly type: 'write' | 'note'; readonly text: string }
  | { readonly type: 'commit' | 'blank' | 'read' | 'back' | 'expire' };

export function startRecall(): RecallState {
  return { phase: 'recall', draft: '' };
}

export function recall(state: RecallState, event: RecallEvent): RecallState {
  if (state.phase === 'expired') return state;
  if (event.type === 'expire') return { phase: 'expired' };
  switch (state.phase) {
    case 'recall': {
      if (event.type === 'write') return { phase: 'recall', draft: event.text };
      if (event.type !== 'commit' && event.type !== 'blank') return state;
      const attempted = substantive(state.draft);
      if (event.type !== (attempted ? 'commit' : 'blank')) return state;
      return { phase: 'compare', first: attempted ? state.draft : null, note: '' };
    }
    case 'compare':
      if (event.type === 'note') return { ...state, note: event.text };
      return event.type === 'read' ? { ...state, phase: 'reading' } : state;
    case 'reading':
      return event.type === 'back' ? { ...state, phase: 'compare' } : state;
  }
}
