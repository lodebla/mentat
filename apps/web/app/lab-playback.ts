import type { ArtifactVersion } from '@mentat/contract';

const LOOPBACK = new Set(['localhost', '127.0.0.1']);

/** A different hostname, not just another port or a trailing DNS dot. Only tests use the two loopback names. */
export function labOrigin(raw: string | undefined, here: string): string | null {
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.origin !== raw || url.hostname.replace(/\.$/, '') === here.replace(/\.$/, '')) return null;
  if (url.protocol === 'https:') return raw;
  return url.protocol === 'http:' && LOOPBACK.has(url.hostname) && LOOPBACK.has(here) ? raw : null;
}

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
