type Review = { draft: string; first: string | null; question: string };

export type Recall =
  | { phase: 'recall'; draft: string }
  | ({ phase: 'compare' } & Review)
  | ({ phase: 'gap' } & Review);

type RecallEvent =
  | { type: 'write'; text: string }
  | { type: 'compare' | 'read' | 'gap' | 'back' }
  | { type: 'ask'; text: string };

export const gapPrefix = 'Il brano non basta. ';

export function startRecall(): Recall {
  return { phase: 'recall', draft: '' };
}

export function recall(state: Recall, event: RecallEvent): Recall {
  switch (state.phase) {
    case 'recall':
    case 'compare': {
      if (event.type === 'write') return event.text === state.draft ? state : { ...state, draft: event.text };
      if (state.phase === 'compare') return event.type === 'gap' ? { ...state, phase: 'gap' } : state;
      if (event.type !== 'compare' && event.type !== 'read') return state;
      const hasAttempt = !!state.draft.trim();
      if (event.type !== (hasAttempt ? 'compare' : 'read')) return state;
      return { phase: 'compare', draft: hasAttempt ? state.draft : '', first: hasAttempt ? state.draft : null, question: '' };
    }
    case 'gap':
      if (event.type === 'ask' && event.text !== state.question) return { ...state, question: event.text };
      return event.type === 'back' ? { ...state, phase: 'compare' } : state;
  }
}

export function noteText(state: Recall): string | null {
  switch (state.phase) {
    case 'recall': return null;
    case 'compare': return state.draft.trim() || null;
    case 'gap': {
      const question = state.question.trim();
      return question ? gapPrefix + question : null;
    }
  }
}

export function teachText(state: Recall): string | null {
  return state.phase === 'compare' && state.first !== null && state.draft.trim() ? state.draft : null;
}

// A cue to try an example, not a judgment about how the text was produced.
export function sameWords(first: string, quote: string): boolean {
  const words = (value: string) => value.normalize().trim().replace(/\s+/gu, ' ');
  return words(first) === words(quote);
}
