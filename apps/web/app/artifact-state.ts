'use client';

import { useEffect, useRef, useState } from 'react';

export interface ArtifactStateOptions<T> {
  /** The latest saved state published by the server, from any tab, with the version of the event that holds it. */
  confirmed: { value: T; version: number } | undefined;
  /** What the learner sees before anything is saved. */
  initial: T;
  same: (left: T, right: T) => boolean;
  /** Saves a value in order after the earlier ones; resolves with the version of the event that now holds it. */
  save: (value: T) => Promise<number>;
  /** Wait after the last change before saving; 0 saves at once. */
  delayMs: number;
}

/**
 * The state of an artifact the learner moves, saved as versioned events. The learner's own intent is shown at once and is never
 * moved back by the confirmation of an older change of the same tab: the saved state of the server is adopted only when no local
 * change is waiting or in flight, and only if it is newer than what this component saved last (so also after another tab saved).
 * A change not yet saved when the component unmounts is saved anyway.
 */
export function useArtifactState<T>(options: ArtifactStateOptions<T>): { value: T; current: () => T; change: (update: (current: T) => T) => void; unsaved: boolean } {
  const [value, setValue] = useState<T>(() => options.confirmed?.value ?? options.initial);
  const [unsaved, setUnsaved] = useState(false);
  const latest = useRef(value);
  // Changed but not yet handed to `save`, and handed but not yet answered.
  const waiting = useRef(false);
  const inFlight = useRef(0);
  const ownVersion = useRef(options.confirmed?.version ?? 0);
  const confirmed = useRef(options.confirmed);
  const timer = useRef<number | undefined>(undefined);
  const chain = useRef(Promise.resolve());
  const hooks = useRef(options);
  hooks.current = options;
  confirmed.current = options.confirmed;

  const adopt = () => {
    const server = confirmed.current;
    if (waiting.current || inFlight.current > 0 || !server || server.version <= ownVersion.current) return;
    ownVersion.current = server.version;
    setUnsaved(false);
    if (!hooks.current.same(server.value, latest.current)) { latest.current = server.value; setValue(server.value); }
  };
  const flush = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    if (!waiting.current) return;
    waiting.current = false;
    const chosen = latest.current;
    inFlight.current++;
    chain.current = chain.current
      .then(() => hooks.current.save(chosen))
      .then((version) => { ownVersion.current = Math.max(ownVersion.current, version); setUnsaved(false); }, () => setUnsaved(true))
      .then(() => { inFlight.current--; adopt(); });
  };

  useEffect(adopt, [options.confirmed?.version]);
  useEffect(() => () => flush(), []);

  const change = (update: (current: T) => T) => {
    const next = update(latest.current);
    latest.current = next;
    waiting.current = true;
    setValue(next);
    window.clearTimeout(timer.current);
    if (hooks.current.delayMs <= 0) flush(); else timer.current = window.setTimeout(flush, hooks.current.delayMs);
  };
  return { value, current: () => latest.current, change, unsaved };
}
