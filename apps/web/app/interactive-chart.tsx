'use client';

import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { StaticArtifact } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';
import { useArtifactState } from './artifact-state';
import { ArtifactsReadOnly } from './artifact-read-only';
import { ArtifactReport, useArtifactDisplayOutcome } from './artifact-outcome';
import { SaveTutorDrawing } from './notebook-context';

type Values = Record<string, number | string | boolean>;
type Handle = { svg(): Promise<string>; set(values: Values): Promise<string>; close(): void };

const sameValues = (left: Values, right: Values) => Object.keys(left).length === Object.keys(right).length && Object.entries(left).every(([name, value]) => right[name] === value);
const SAVE_DELAY_MS = 300;

/**
 * A chart whose sliders and menus recompute the drawing in the browser, with the same compiler and
 * interpreter the worker used for the sample: no call to the model and no request to recompute.
 * The learner's values are saved as ArtifactEvents and come back from the latest one after a reload.
 */
export function InteractiveChartDisplay({ artifact, projectId }: { artifact: StaticArtifact; projectId: string }) {
  const client = useMemo(() => new MentatClient(), []);
  const readOnly = useContext(ArtifactsReadOnly);
  const controls = artifact.controls ?? [];
  const initial = useMemo<Values>(() => Object.fromEntries(controls.map((control) => [control.name, control.initial])), [controls]);
  const state = useArtifactState<Values>({
    confirmed: artifact.values ? { value: { ...initial, ...artifact.values }, version: artifact.version ?? 0 } : undefined,
    initial,
    same: sameValues,
    delayMs: SAVE_DELAY_MS,
    save: async (chosen) => (await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: artifact.artifactId, values: chosen })).version,
  });
  const values = state.value;
  const unsaved = state.unsaved;
  const [svg, setSvg] = useState<string | null>(() => (artifact.values && !sameValues({ ...initial, ...artifact.values }, initial) ? null : artifact.svg ?? null));
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const handle = useRef<Handle | null>(null);
  const labelId = useId();

  useEffect(() => {
    if (!artifact.source) return;
    let active = true;
    void Promise.all([import('../../../packages/artifacts/src/chart-runtime'), import('../../../packages/artifacts/src/chart-rules')]).then(async ([{ openInteractiveChart }, { CHECKED_CHART_LIMITS }]) => {
      // The worker published this chart after checking it with the instance limits: the browser does not apply its own.
      const opened = await openInteractiveChart(JSON.parse(artifact.source!), CHECKED_CHART_LIMITS);
      if (!active) { opened.close(); return; }
      handle.current = opened;
      setReady(true);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; handle.current?.close(); handle.current = null; setReady(false); };
  }, [artifact.source]);

  // Every change of a value recomputes locally; only the latest request may draw.
  useEffect(() => {
    if (!ready || !handle.current) return;
    let active = true;
    handle.current.set(values).then((drawing) => { if (active) setSvg(drawing); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [ready, values]);

  // A change waits for its delay, is saved in order, is saved even if the chart goes away first, and the saved state of any tab is adopted when nothing local is pending.
  const change = (name: string, value: number | string | boolean) => readOnly ? undefined : state.change((current) => ({ ...current, [name]: value }));

  const safe = svg && !/<(?:a|image|script|foreignObject)\b|\bon\w+\s*=/i.test(svg) ? svg : null;
  const cannotDraw = failed || !artifact.source || (!!svg && !safe);
  useArtifactDisplayOutcome(projectId, artifact.artifactId, artifact.artifactVersion,
    cannotDraw ? 'browser_failure' : ready && safe ? 'displayed' : undefined);
  const description = `${artifact.semanticSummary ?? ''} ${controls.map((control) => `${control.name}: ${String(values[control.name])}`).join(', ')}`.trim();
  if (cannotDraw) return <figure className="interactive-chart" style={{ marginInline: 0, maxWidth: '100%' }}><p role="status">Il grafico non si è potuto mostrare.</p><figcaption>{artifact.semanticSummary}</figcaption></figure>;
  return <figure className="interactive-chart" style={{ marginInline: 0, maxWidth: '100%' }} aria-labelledby={labelId}>
    <div role="group" aria-label="Controlli del grafico" style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
      {controls.map((control) => control.kind === 'slider'
        ? <label key={control.name} style={{ display: 'grid', gap: '0.25rem' }}>
          <span>{control.name}: {String(values[control.name])}</span>
          <input type="range" data-testid={`chart-control-${artifact.artifactId}-${control.name}`} disabled={readOnly || !ready || !safe} min={control.min} max={control.max} step={control.step} value={Number(values[control.name])} onChange={(event) => change(control.name, Number(event.target.value))} />
        </label>
        : <label key={control.name} style={{ display: 'grid', gap: '0.25rem' }}>
          <span>{control.name}</span>
          <select data-testid={`chart-control-${artifact.artifactId}-${control.name}`} disabled={readOnly || !ready || !safe} value={String(control.options.findIndex((option) => option === values[control.name]))} onChange={(event) => { const option = control.options[Number(event.target.value)]; if (option !== undefined) change(control.name, option); }}>
            {control.options.map((option, index) => <option key={String(option)} value={String(index)}>{String(option)}</option>)}
          </select>
        </label>)}
    </div>
    {ready && safe ? <div role="img" aria-label={description} style={{ maxWidth: '100%', overflowX: 'auto' }} dangerouslySetInnerHTML={{ __html: safe }} /> : <p role="status">Sto preparando il grafico…</p>}
    <figcaption><p id={labelId}>{artifact.semanticSummary}</p><small>{artifact.note}</small>{unsaved && <p role="status">Le ultime scelte non sono state salvate: le ritroverai dall’ultimo salvataggio.</p>}</figcaption>
    {ready && safe && <SaveTutorDrawing key={description} />}
    {ready && safe && <ArtifactReport projectId={projectId} artifactId={artifact.artifactId} version={artifact.artifactVersion} />}
  </figure>;
}
