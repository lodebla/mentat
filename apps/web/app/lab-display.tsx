'use client';

import { useContext, useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from 'react';
import type { ArtifactVersion, StaticArtifact } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';
import { useArtifactState } from './artifact-state';
import { ArtifactsReadOnly } from './artifact-read-only';
import { ArtifactReport, useArtifactDisplayOutcome } from './artifact-outcome';

import { SaveLabPreview } from './notebook-context';
import { MAX_LAB_VALUES as MAX_VALUES, validLabState, validName, validValue, type LabValue as Value } from '../../../packages/artifacts/src/lab-state';
import { isRecord } from '../../../packages/artifacts/src/type-guards';

type Values = Record<string, Value>;
type FrameMessage = { type: 'ready' } | { type: 'failure' } | { type: 'height'; value: number } | { type: 'interaction'; name: string; value: Value };
type Phase = 'loading' | 'ready' | 'failed' | 'timeout';

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const SAVE_DELAY_MS = 300;
const START_TIMEOUT_MS = 15_000;
const DEFAULT_HEIGHT = 360;
const MIN_HEIGHT = 160;
const MAX_HEIGHT = 1600;
const EMPTY: Values = {};
const DENIED = ['camera', 'microphone', 'geolocation', 'fullscreen', 'payment', 'autoplay', 'clipboard-read', 'clipboard-write', 'display-capture',
  'usb', 'serial', 'midi', 'hid', 'accelerometer', 'gyroscope', 'magnetometer', 'screen-wake-lock', 'publickey-credentials-get']
  .map((feature) => `${feature} 'none'`).join('; ');

const hasExactly = (value: Record<string, unknown>, keys: string[]) => Object.getPrototypeOf(value) === Object.prototype
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const sameValues = (left: Values, right: Values) => Object.keys(left).length === Object.keys(right).length && Object.entries(left).every(([name, value]) => right[name] === value);

/** The runner's origin, only if it is exactly an origin on another host: https, or http between the two loopback names. */
function labOrigin(raw: string | undefined, here: string): string | null {
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.origin !== raw || url.hostname === here) return null;
  if (url.protocol === 'https:') return raw;
  return url.protocol === 'http:' && LOOPBACK.has(url.hostname) && LOOPBACK.has(here) ? raw : null;
}

/** Only the four answers of the shared protocol, as plain objects with exactly their two fields; anything else is dropped. */
function parseMessage(data: unknown): FrameMessage | null {
  if (!isRecord(data) || !hasExactly(data, ['type', 'value'])) return null;
  const { type, value } = data;
  if (type === 'ready') return value === true ? { type } : null;
  if (type === 'failure') {
    if (typeof value !== 'string' || !value.trim() || value.length > 4000) return null;
    return { type };
  }
  if (type === 'height') return typeof value === 'number' && Number.isFinite(value) && value > 0 ? { type, value: Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(value))) } : null;
  if (type === 'interaction' && isRecord(value) && hasExactly(value, ['name', 'value']) && validName(value.name) && validValue(value.value)) {
    return { type, name: value.name, value: value.value };
  }
  return null;
}

/**
 * A simulation or animation runs only in the runner on its own origin, in a frame sandboxed without same-origin: this page never
 * parses or evaluates the generated program. The program and the saved values go to the frame once, when it has loaded; the frame
 * answers only with the shared protocol. A learner's change is saved as an ArtifactEvent once the frame is ready and the learner
 * has acted in it; a newer saved state from another tab restarts the frame with it, the learner's own changes never do.
 */
export function LabDisplay({ artifact, projectId }: { artifact: StaticArtifact; projectId?: string }) {
  const region = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let intersects = false;
    const update = () => setVisible(intersects && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => { intersects = !!entry?.isIntersecting; update(); });
    observer.observe(region.current!);
    document.addEventListener('visibilitychange', update);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', update); };
  }, []);
  return <div ref={region}><LabProgram key={`${artifact.artifactId}:${artifact.artifactVersion}`} artifact={artifact} projectId={projectId} visible={visible} /></div>;
}

function LabProgram({ artifact, projectId, visible }: { artifact: StaticArtifact; projectId?: string; visible: boolean }) {
  const client = useMemo(() => new MentatClient(), []);
  const readOnly = useContext(ArtifactsReadOnly) || !projectId;
  const animation = artifact.type === 'animation';
  const confirmedValues = validLabState(artifact.values) ? artifact.values : EMPTY;
  const state = useArtifactState<Values>({
    confirmed: artifact.values ? { value: confirmedValues, version: artifact.version ?? 0 } : undefined,
    initial: EMPTY,
    same: sameValues,
    delayMs: SAVE_DELAY_MS,
    save: async (chosen) => (await client.recordArtifactInteraction(projectId!, { commandId: newCommandId(), artifactId: artifact.artifactId, values: chosen })).version,
  });
  const [origin, setOrigin] = useState<string | null | undefined>(undefined);
  const [generation, setGeneration] = useState(0);
  const [phase, setPhase] = useState<Phase>('loading');
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  const [capped, setCapped] = useState(false);
  const frame = useRef<HTMLIFrameElement | null>(null);
  // What the frame shows now: the values it started with and the changes it reported since.
  const frameValues = useRef(state.value);
  const started = useRef(false);
  const ready = useRef(false);
  const engaged = useRef(false);
  const summaryId = useId();
  const [program, setProgram] = useState<ArtifactVersion>();
  const source = program?.source;
  const [download, setDownload] = useState(0);

  useEffect(() => { setOrigin(labOrigin(document.body.dataset.labOrigin, window.location.hostname)); }, []);
  useEffect(() => {
    if (!visible || !origin || !projectId || !artifact.artifactVersion) return;
    let current = true;
    setPhase('loading');
    void client.getArtifactVersion(projectId, artifact.artifactId, artifact.artifactVersion).then((content) => {
      if (current) setProgram(content);
    }, () => { if (current) setPhase('failed'); });
    return () => { current = false; setProgram(undefined); };
  }, [client, visible, origin, projectId, artifact.artifactId, artifact.artifactVersion, download]);

  // A saved state that differs from what the frame shows came from elsewhere: the frame restarts with it.
  useEffect(() => {
    if (sameValues(state.value, frameValues.current)) return;
    frameValues.current = state.value;
    setGeneration((current) => current + 1);
  }, [state.value]);

  // Every new frame starts from the current values and has a bounded time to say it is ready.
  useLayoutEffect(() => {
    if (!visible || !origin) return;
    started.current = false;
    ready.current = false;
    engaged.current = false;
    frameValues.current = state.current();
    setPhase('loading');
    const timer = window.setTimeout(() => { if (!ready.current) setPhase('timeout'); }, START_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [generation, visible, origin, source]);

  const receive = useRef<(message: FrameMessage) => void>(() => undefined);
  receive.current = (message) => {
    if (message.type === 'height') { setHeight(message.value); return; }
    if (message.type === 'failure') { ready.current = false; setPhase('failed'); return; }
    if (message.type === 'ready') { if (!ready.current) { ready.current = true; setPhase('ready'); } return; }
    // Values the program sets by itself, before the learner acted in the frame, are not the learner's choices.
    if (!ready.current) return;
    if (!engaged.current && document.activeElement !== frame.current) return;
    engaged.current = true;
    if (readOnly) return;
    const current = state.current();
    if (current[message.name] === message.value) return;
    if (!Object.hasOwn(current, message.name) && Object.keys(current).length >= MAX_VALUES) { setCapped(true); return; }
    const next = { ...current, [message.name]: message.value };
    frameValues.current = next;
    state.change(() => next);
  };

  useLayoutEffect(() => {
    if (!origin) return;
    const onMessage = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target || event.origin !== 'null') return;
      const message = parseMessage(event.data);
      if (message) receive.current(message);
    };
    // Focus moves into the frame when the learner clicks or tabs into it.
    const onBlur = () => { if (frame.current && document.activeElement === frame.current) engaged.current = true; };
    window.addEventListener('message', onMessage);
    window.addEventListener('blur', onBlur);
    return () => { window.removeEventListener('message', onMessage); window.removeEventListener('blur', onBlur); };
  }, [origin]);

  const start = () => {
    const target = frame.current?.contentWindow;
    if (!target || !source || started.current) return;
    started.current = true;
    // The frame's origin is opaque: '*' is the only target it matches; the check above is that this is our own frame.
    target.postMessage({ type: 'start', value: { source, initial: { ...frameValues.current } } }, '*');
  };

  useArtifactDisplayOutcome(projectId, artifact.artifactId, artifact.artifactVersion,
    phase === 'ready' ? 'displayed' : undefined);

  const kind = animation ? 'L’animazione' : 'La simulazione';
  const caption = <figcaption>
    <p id={summaryId}>{artifact.semanticSummary}</p>
    {artifact.note && <small>{artifact.note}</small>}
    {state.unsaved && <p role="status" className="lab-warning">Le ultime scelte non sono state salvate: le ritroverai dall’ultimo salvataggio.</p>}
    {capped && <p role="status" className="lab-warning">Altre scelte non verranno salvate: ne conservo al massimo {MAX_VALUES}.</p>}
  </figcaption>;
  const report = <ArtifactReport projectId={projectId} artifactId={artifact.artifactId} version={artifact.artifactVersion} />;

  if (!projectId || !artifact.artifactVersion) return <figure className="lab-display">{caption}</figure>;
  if (origin === undefined) return <figure className="lab-display" aria-describedby={summaryId}><p role="status">Sto preparando {kind.toLowerCase()}…</p>{caption}</figure>;
  if (origin === null) {
    return <figure className="lab-display" aria-describedby={summaryId}>
      <p role="status" className="lab-fallback">{kind} non si può aprire qui: le simulazioni non sono configurate su questa installazione. Ecco che cosa mostra.</p>
      {caption}{report}
    </figure>;
  }
  if (!visible) return <figure className="lab-display"><div style={{ height }} />{caption}</figure>;
  if (phase === 'failed' || phase === 'timeout') {
    return <figure className="lab-display" aria-describedby={summaryId}>
      <div className="lab-fallback" role="alert">
        <p>{phase === 'failed' ? `${kind} si è interrotta.` : `${kind} non ha risposto in tempo: il servizio che la esegue potrebbe essere bloccato o irraggiungibile.`}</p>
        <button type="button" className="small" data-testid={`lab-retry-${artifact.artifactId}`} onClick={() => source ? setGeneration((current) => current + 1) : setDownload((count) => count + 1)}>Riprova</button>
      </div>
      {caption}{report}
    </figure>;
  }
  return <figure className="lab-display" aria-describedby={summaryId}>
    <div className="lab-stage" aria-busy={phase === 'loading'}>
      {source && <iframe
        key={`${artifact.artifactId}:${artifact.artifactVersion ?? 0}:${generation}`}
        ref={frame}
        className="lab-frame"
        data-testid={`lab-frame-${artifact.artifactId}`}
        data-ready={phase === 'ready' ? '' : undefined}
        src={`${origin}/mentat-lab`}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        allow={DENIED}
        title={animation ? 'Animazione' : 'Simulazione interattiva'}
        style={{ height }}
        onLoad={start}
      />}
      {phase === 'loading' && <p role="status">Sto avviando {kind.toLowerCase()}…</p>}
    </div>
    {phase === 'ready' && <div className="lab-toolbar">
      <button type="button" className="ghost small" data-testid={`lab-restart-${artifact.artifactId}`} onClick={() => setGeneration((current) => current + 1)}>
        {animation ? 'Riavvia l’animazione' : 'Ricarica la simulazione'}
      </button>
      {program?.svg && <SaveLabPreview preview={program.svg} />}
      {readOnly && <small>Le scelte fatte qui non vengono salvate.</small>}
    </div>}
    {caption}{report}
  </figure>;
}
