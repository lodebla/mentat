'use client';

import { useContext, useEffect, useLayoutEffect, useId, useMemo, useReducer, useRef, useState } from 'react';
import type { StaticArtifact } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { useArtifactState } from './artifact-state';
import { ArtifactsReadOnly, LabSaves } from './artifact-read-only';
import { ArtifactReport, useArtifactDisplayOutcome } from './artifact-outcome';
import { initialPlayback, playback } from './lab-playback';

import { SaveLabPreview } from './notebook-context';
import { MAX_LAB_VALUES as MAX_VALUES, validLabState, validName, validValue, type LabValue as Value } from '../../../packages/artifacts/src/lab-state';
import { isRecord } from '../../../packages/artifacts/src/type-guards';
import { labOrigin } from './lab-origin';

type Values = Record<string, Value>;
type FrameMessage = { type: 'ready' } | { type: 'failure' } | { type: 'height'; value: number } | { type: 'interaction'; name: string; value: Value };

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

function choiceText(values: Values) {
  return Object.entries(values).map(([name, value]) => {
    const text = value === '' ? '(vuoto)' : value === true ? 'sì' : value === false ? 'no' : String(value);
    // These are also single, literal lines in Appunti.md. Keep control characters out of the label and the file.
    return `${name}: ${text.replace(/[\p{Bidi_Control}\u2028\u2029\uFFFC]/gu, (c) => `\\u${c.charCodeAt(0).toString(16)}`)}`;
  }).join('\n');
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
  return <div ref={region}><LabProgram key={`${artifact.artifactId}:${artifact.artifactVersion}:${artifact.labSessionId}`} artifact={artifact} projectId={projectId} visible={visible} /></div>;
}

function LabProgram({ artifact, projectId, visible }: { artifact: StaticArtifact; projectId?: string; visible: boolean }) {
  const client = useMemo(() => new MentatClient(), []);
  const sessionId = artifact.labSessionId;
  const readOnly = useContext(ArtifactsReadOnly) || !projectId || !sessionId;
  const saves = useContext(LabSaves);
  const [conflict, setConflict] = useState(false);
  const pending = useRef<{ commandId: string; expectedVersion: number; values: Values } | null>(null);
  const animation = artifact.type === 'animation';
  const confirmedValues = validLabState(artifact.values) ? artifact.values : EMPTY;
  const state = useArtifactState<Values>({
    confirmed: artifact.values ? { value: confirmedValues, version: artifact.version ?? 0 } : undefined,
    initial: EMPTY,
    same: sameValues,
    delayMs: SAVE_DELAY_MS,
    save: async (values, expectedVersion) => {
      const previous = pending.current;
      const request = previous && previous.expectedVersion === expectedVersion && sameValues(previous.values, values)
        ? previous : { commandId: newCommandId(), expectedVersion, values };
      pending.current = request;
      try {
        const receipt = await client.recordArtifactInteraction(projectId!, { ...request, sessionId, artifactId: artifact.artifactId }, AbortSignal.timeout(10_000));
        pending.current = null;
        return receipt.version;
      } catch (error) {
        if (error instanceof MentatApiError && error.status === 409) setConflict(true);
        throw error;
      }
    },
  });
  useEffect(() => {
    if (!saves || readOnly) return;
    const settle = () => state.flush() ?? (state.unsaved ? Promise.resolve(false) : undefined);
    saves.add(settle);
    return () => { saves.delete(settle); };
  }, [readOnly, saves, state]);
  const [origin, setOrigin] = useState<string | null | undefined>(undefined);
  const [{ phase, attempt, program, opened }, dispatch] = useReducer(playback, initialPlayback);
  const loading = phase === 'loading';
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  const [capped, setCapped] = useState(false);
  const frame = useRef<HTMLIFrameElement | null>(null);
  // What the frame shows now: the values it started with and the changes it reported since.
  const frameValues = useRef(state.value);
  const started = useRef(false);
  const promptId = useId();
  const summaryId = useId();
  const source = program?.source;

  useEffect(() => { setOrigin(labOrigin()); }, []);
  useLayoutEffect(() => {
    if (!visible || !origin || !projectId || !artifact.artifactVersion) dispatch({ type: 'stop' });
    else dispatch({ type: 'show', animation });
  }, [visible, origin, projectId, artifact.artifactVersion, animation]);

  // Receiving the file does not reset the clock. A retry gets a fresh deadline even without a file.
  useLayoutEffect(() => {
    if (!loading) return;
    started.current = false;
    const timer = window.setTimeout(() => dispatch({ type: 'timeout', attempt }), START_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [attempt, loading]);

  useEffect(() => {
    if (!loading || program || !projectId || !artifact.artifactVersion) return;
    const request = new AbortController();
    void client.getArtifactVersion(projectId, artifact.artifactId, artifact.artifactVersion, request.signal).then(
      (content) => { if (!request.signal.aborted) dispatch({ type: 'loaded', attempt, program: content }); },
      () => { if (!request.signal.aborted) dispatch({ type: 'failure', attempt }); },
    );
    return () => request.abort();
  }, [attempt, loading, program, client, projectId, artifact.artifactId, artifact.artifactVersion]);

  useLayoutEffect(() => {
    if (sameValues(state.value, frameValues.current)) return;
    frameValues.current = state.value;
    if (phase === 'ready' || (phase === 'loading' && started.current)) dispatch({ type: 'start' });
  }, [state.value, phase, readOnly]);

  const receive = useRef<(message: FrameMessage) => void>(() => undefined);
  receive.current = (message) => {
    if (message.type === 'height') { setHeight(message.value); return; }
    if (message.type !== 'interaction') { dispatch({ type: message.type, attempt }); return; }
    // The shell reports only trusted input events. Touching a range can change it without focusing the frame.
    if (phase !== 'ready') return;
    // Choices tried in a read-only view are never saved, but the frame must return to the saved ones afterwards.
    const current = readOnly ? frameValues.current : state.current();
    if (current[message.name] === message.value) return;
    if (!Object.hasOwn(current, message.name) && Object.keys(current).length >= MAX_VALUES) { setCapped(true); return; }
    const next = { ...current, [message.name]: message.value };
    frameValues.current = next;
    if (readOnly) return;
    setConflict(false);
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
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [origin]);

  const start = () => {
    const target = frame.current?.contentWindow;
    if (!target || !source || started.current) return;
    started.current = true;
    frameValues.current = state.current();
    // The frame's origin is opaque: '*' is the only target it matches; the check above is that this is our own frame.
    target.postMessage({ type: 'start', value: { source, initial: { ...frameValues.current } } }, '*');
  };

  useArtifactDisplayOutcome(projectId, artifact.artifactId, artifact.artifactVersion,
    !readOnly && phase === 'ready' ? 'displayed' : undefined, sessionId);

  const kind = animation ? 'L’animazione' : 'La simulazione';
  const awaitingPlay = animation && phase === 'idle' && !!origin && !!projectId && !!artifact.artifactVersion;
  const returning = opened || artifact.labOpened || !!artifact.values;
  const choices = choiceText(state.value);
  const count = Object.keys(state.value).length;
  const description = <p id={summaryId}>{artifact.semanticSummary}</p>;
  const caption = <figcaption>
    {choices && (choices.length > 100 || count > 3
      ? <details className="lab-list"><summary>Le tue scelte ({count})</summary><p className="lab-choices">{choices}</p></details>
      : <p className="lab-choices"><strong>Le tue scelte</strong>{'\n'}{choices}</p>)}
    {awaitingPlay && artifact.semanticSummary
      ? <details><summary>Descrizione testuale</summary>{description}</details>
      : description}
    {artifact.note && <small>{artifact.note}</small>}
    {state.saving && <small role="status">Salvo le scelte…</small>}
    {conflict ? <p role="status" className="lab-warning">{state.unsaved
      ? 'Le scelte sono cambiate in un’altra scheda. Ricarica per ritrovarle.'
      : 'Qui vedi le scelte più recenti, salvate nell’altra scheda.'}</p>
      : state.unsaved && <div className="lab-warning" role="status">
        <p>Salvataggio non confermato. Al ritorno potresti ritrovare le scelte precedenti.</p>
        <button type="button" className="small" onClick={() => { state.change((current) => current); void state.flush(); }}>Riprova a salvare</button>
      </div>}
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
  if (!visible && !animation) return <figure className="lab-display"><div style={{ height }} />{caption}</figure>;
  if (phase === 'failed' || phase === 'timeout') {
    return <figure className="lab-display" aria-describedby={summaryId}>
      <div className="lab-fallback" role="alert">
        <p>{phase === 'failed' ? `${kind} si è interrotta.` : `${kind} non ha risposto in tempo (${START_TIMEOUT_MS / 1000} secondi).`}</p>
        <button type="button" className="small" data-testid={`lab-retry-${artifact.artifactId}`} onClick={() => dispatch({ type: 'start' })}>Riprova</button>
      </div>
      {caption}{report}
    </figure>;
  }
  return <figure className="lab-display" aria-describedby={awaitingPlay ? undefined : summaryId}>
    {!awaitingPlay && <div className="lab-stage">
      {source && <iframe
        key={attempt}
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
      {loading && <p role="status">Sto avviando {kind.toLowerCase()}…</p>}
    </div>}
    {animation && <p id={promptId}>
      {phase === 'ready' ? 'Confronta ciò che vedi con quello che ti aspettavi.'
        : returning ? 'L’animazione riparte dall’inizio.' : 'Che cosa ti aspetti che cambi?'}
    </p>}
    {(animation || phase === 'ready') && <div className="lab-toolbar">
      {animation && <button type="button" className="small" aria-describedby={promptId}
        onClick={() => dispatch({ type: awaitingPlay ? 'start' : 'stop' })}>
        {awaitingPlay ? 'Avvia l’animazione' : 'Ferma l’animazione'}
      </button>}
      {phase === 'ready' && <>
        <button type="button" className="ghost small" data-testid={`lab-restart-${artifact.artifactId}`} onClick={() => dispatch({ type: 'start' })}>
          {animation ? 'Riavvia l’animazione' : 'Ricarica la simulazione'}
        </button>
        {program?.svg && <SaveLabPreview preview={program.svg} choices={readOnly ? '' : choices} />}
        {readOnly && <small>Le scelte fatte qui non vengono salvate.</small>}
      </>}
    </div>}
    {caption}{report}
  </figure>;
}
