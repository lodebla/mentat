'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { StaticArtifact } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';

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
  const controls = artifact.controls ?? [];
  const initial = useMemo<Values>(() => Object.fromEntries(controls.map((control) => [control.name, control.initial])), [controls]);
  const [values, setValues] = useState<Values>(() => ({ ...initial, ...artifact.values }));
  const [svg, setSvg] = useState<string | null>(() => (artifact.values && !sameValues({ ...initial, ...artifact.values }, initial) ? null : artifact.svg ?? null));
  const [failed, setFailed] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const [ready, setReady] = useState(false);
  const handle = useRef<Handle | null>(null);
  const latest = useRef(values);
  // True from a change until it is saved: meanwhile a saved state from the stream must not move the controls back.
  const dirty = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const recording = useRef(Promise.resolve());
  const labelId = useId();

  useEffect(() => {
    if (!artifact.source) return;
    let active = true;
    void import('../../../packages/artifacts/src/chart-runtime').then(async ({ openInteractiveChart }) => {
      const opened = await openInteractiveChart(JSON.parse(artifact.source!));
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

  // The values come back from the latest ArtifactEvent, also from another tab, unless the learner is still moving a control.
  useEffect(() => {
    if (!artifact.values || dirty.current) return;
    const saved = { ...initial, ...artifact.values };
    if (!sameValues(saved, latest.current)) { latest.current = saved; setValues(saved); }
  }, [artifact.values, artifact.version, initial]);

  const flush = () => {
    const chosen = latest.current;
    recording.current = recording.current
      .then(() => client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: artifact.artifactId, values: chosen }))
      .then(() => { if (latest.current === chosen) dirty.current = false; setUnsaved(false); }, () => setUnsaved(true));
  };
  const change = (name: string, value: number | string | boolean) => {
    const next = { ...latest.current, [name]: value };
    latest.current = next;
    dirty.current = true;
    setValues(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, SAVE_DELAY_MS);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const safe = svg && !/<(?:a|image|script|foreignObject)\b|\bon\w+\s*=/i.test(svg) ? svg : null;
  const description = `${artifact.semanticSummary ?? ''} ${controls.map((control) => `${control.name}: ${String(values[control.name])}`).join(', ')}`.trim();
  if (failed) return <figure className="interactive-chart" style={{ marginInline: 0, maxWidth: '100%' }}><p>Il grafico non si è potuto mostrare.</p><figcaption><p>{artifact.semanticSummary}</p></figcaption></figure>;
  return <figure className="interactive-chart" style={{ marginInline: 0, maxWidth: '100%' }} aria-labelledby={labelId}>
    <div role="group" aria-label="Controlli del grafico" style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
      {controls.map((control) => control.kind === 'slider'
        ? <label key={control.name} style={{ display: 'grid', gap: '0.25rem' }}>
          <span>{control.name}: <output>{String(values[control.name])}</output></span>
          <input type="range" min={control.min} max={control.max} step={control.step} value={Number(values[control.name])} onChange={(event) => change(control.name, Number(event.target.value))} />
        </label>
        : <label key={control.name} style={{ display: 'grid', gap: '0.25rem' }}>
          <span>{control.name}</span>
          <select value={String(control.options.findIndex((option) => option === values[control.name]))} onChange={(event) => { const option = control.options[Number(event.target.value)]; if (option !== undefined) change(control.name, option); }}>
            {control.options.map((option, index) => <option key={String(option)} value={String(index)}>{String(option)}</option>)}
          </select>
        </label>)}
    </div>
    {safe ? <div role="img" aria-label={description} style={{ maxWidth: '100%', overflowX: 'auto' }} dangerouslySetInnerHTML={{ __html: safe }} /> : <p role="status">Sto preparando il grafico…</p>}
    <figcaption><p id={labelId}>{artifact.semanticSummary}</p><small>{artifact.note}</small>{unsaved && <p role="status">Le ultime scelte non sono state salvate: le ritroverai dall’ultimo salvataggio.</p>}</figcaption>
  </figure>;
}
