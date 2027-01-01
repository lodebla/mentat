import type { ArtifactVersion } from '@mentat/contract';

interface Playback {
  phase: 'idle' | 'loading' | 'ready' | 'failed' | 'timeout';
  attempt: number;
  program: ArtifactVersion | null;
  opened: boolean;
}

type Action =
  | { type: 'show'; animation: boolean }
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'loaded'; attempt: number; program: ArtifactVersion }
  | { type: 'ready' | 'failure' | 'timeout'; attempt: number };

export const initialPlayback: Playback = { phase: 'idle', attempt: 0, program: null, opened: false };

/** Download and frame startup share one attempt. Only an explicit retry can leave a failure. */
export function playback(state: Playback, action: Action): Playback {
  if (action.type === 'stop') {
    if (state.phase === 'idle') return state;
    const failed = state.phase === 'failed' || state.phase === 'timeout';
    return { ...state, phase: failed ? state.phase : 'idle', program: null };
  }
  if (action.type === 'show' && (action.animation || state.phase !== 'idle')) return state;
  if (action.type === 'show' || action.type === 'start') {
    return { ...state, phase: 'loading', attempt: state.attempt + 1 };
  }
  if (action.attempt !== state.attempt) return state;
  if (action.type === 'failure' && (state.phase === 'loading' || state.phase === 'ready')) return { ...state, phase: 'failed' };
  if (state.phase !== 'loading') return state;
  if (action.type === 'loaded') return { ...state, program: action.program };
  if (action.type === 'timeout') return { ...state, phase: 'timeout' };
  return { ...state, phase: 'ready', opened: true };
}
