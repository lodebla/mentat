"use client";

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { StudyChange, StudyCoachView } from '@mentat/contract';
import { MentatApiError, type MentatClient, newCommandId } from '@mentat/sdk';

type Props = { projectId: string; client: MentatClient };
type Active = NonNullable<StudyCoachView['active']>;
type Preferences = StudyCoachView['preferences'];
const difficulties = ['Non so ancora', 'Bassa', 'Media', 'Alta'];
const reflection = [['', 'Non ancora'], ['clear', 'So spiegarlo'], ['uncertain', 'Ho un dubbio'], ['stuck', 'Mi sono bloccato']] as const;
const certainty = { none: 'dati insufficienti', low: 'pochi indizi', medium: 'diversi indizi', high: 'indizi concordi' };
const label = (data: StudyCoachView, id: string) => data.strategies.find((one) => one.id === id)?.label;
const percent = (value: number | null) => value === null ? '—' : `${Math.round(value)}%`;

function Signals({ data }: { data: StudyCoachView }) {
  const guidance = data.active?.guidance;
  const { experiment } = data;
  return <>
    {guidance && <details><summary>Risultati e sicurezza</summary>
      <p>{guidance.calibration.count ? <>Stima media prima della correzione {percent(guidance.calibration.expected)}. Risultato medio {percent(guidance.calibration.observed)}. Stime confrontate: {guidance.calibration.count}. Una risposta parziale vale il 50% in questo confronto.</>
        : 'Quando una prova ti chiede di stimare il punteggio, puoi farlo prima di inviare la risposta. Qui vedrai il confronto con i risultati. Le vecchie stime di probabilità restano nella cronologia.'}</p>
      <p>{guidance.transfer.count ? <>Applicazioni riuscite al primo incontro: {guidance.transfer.successes} su {guidance.transfer.count}.</> : 'Nessuna prova di applicazione nuova su questo argomento.'}</p>
      {guidance.outcomes.length > 0 && <><p>Risultati dopo una strategia suggerita al Tutor. Non dimostrano che sia stata la causa del risultato.</p>
        <dl>{guidance.outcomes.map((row) => <div key={row.technique}><dt>{label(data, row.technique)}</dt>
          <dd>{row.successes}/{row.count} in tutto · {row.delayedCount ? `${row.delayedSuccesses}/${row.delayedCount} a distanza` : 'nessun richiamo a distanza'}</dd></div>)}</dl></>}
    </details>}
    <details><summary>Memoria e collegamenti</summary>
      <p>I ripassi usano il calendario standard finché il tuo modello non prevede meglio i risultati su risposte escluse dalla stima.</p>
      {!data.memory.length && <p>Non hai ancora richiami misurati.</p>}
      {data.memory.map((fit) => <p key={fit.mode}><strong>{fit.mode === 'open_short' ? 'Risposta aperta' : 'Completamento'}</strong>
        {' · '}{fit.status === 'improved' ? 'calendario personale' : fit.status === 'baseline' ? 'standard più affidabile' : 'campione insufficiente'}. Stima: {fit.training} casi. Verifica: {fit.validation} casi. Obiettivi: {fit.targets}.
        {fit.baselineLoss !== null && fit.candidateLoss !== null && <> Errore medio (più basso è meglio): standard {fit.baselineLoss.toFixed(3)}, personale {fit.candidateLoss.toFixed(3)}.</>}</p>)}
      {data.links.length > 0 && <><p>Ultimi collegamenti confermati. Un uso indiretto può rinviare un solo ripasso, senza creare un voto.</p>
        <ul>{data.links.map((link) => <li key={`${link.exerciseId}:${link.targetId}`}>{link.sourceTargetId} → {link.targetId}: {link.criterion !== null
          ? `criterio ${link.criterion} ${link.outcome === 'pass' ? 'soddisfatto' : 'non soddisfatto'}`
          : link.extensionHours ? `ripasso rinviato di ${link.extensionHours} ore` : 'nessun rinvio attivo'}</li>)}</ul></>}
    </details>
    {experiment.status !== 'off' && <details><summary>Confronto personale</summary>
      <p>{experiment.status === 'collecting' ? `Prima del confronto servono ${experiment.minimum} risposte misurate. Ne hai ${experiment.sample}.`
        : experiment.status === 'paused' ? 'Confronto sospeso: hai scelto una strategia fissa.' : 'Confronto in corso: spiegare con parole proprie oppure richiamare a memoria.'}</p>
      {experiment.windows.map((win) => <section key={win.days}><strong>A {win.days} giorni</strong>
        <dl>{win.arms.map((arm) => <div key={arm.technique}><dt>{label(data, arm.technique)}</dt>
          <dd>{arm.assigned} obiettivi · {arm.successes}/{arm.count} richiami riusciti</dd></div>)}</dl>
        <p>{win.matched} coppie confrontabili. {win.difference === null ? 'Servono almeno 5 coppie per stimare la differenza.'
          : `Spiegazione rispetto a richiamo: ${win.difference > 0 ? '+' : ''}${win.difference} punti percentuali. Stima indicativa.`}</p>
      </section>)}
    </details>}
    <details><summary>Quando usare ciascuna strategia</summary>
      {data.strategies.map((strategy) => <p key={strategy.id}><strong>{strategy.label}.</strong> {strategy.condition} <small>{strategy.strength === 'conditional' ? 'Dipende dal contesto' : 'Evidenze solide'} · {strategy.source}</small></p>)}
    </details>
  </>;
}

function StudyForm({ data, save, busy }: { data: StudyCoachView; save(change: StudyChange): void; busy: boolean }) {
  const active = data.active;
  const [prefs, setPrefs] = useState(data.preferences);
  const [checkIn, setCheckIn] = useState(active?.checkIn);
  const chosen = data.strategies.find((one) => one.id === prefs.technique);
  return <>
    {active && checkIn && <>
      <section className="study-advice"><h3>{label(data, active.guidance.technique)}</h3><p>{active.guidance.learnerSuggestion}</p>
        <details><summary>Perché questa proposta? · {certainty[active.guidance.certainty]}</summary>
          <ul>{active.guidance.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
        </details>
      </section>
      <fieldset disabled={busy}><legend>Su questo argomento</legend>
        <label>Difficoltà prevista<select value={checkIn.predictedDifficulty ?? 0} onChange={(e) => setCheckIn({ ...checkIn, predictedDifficulty: Number(e.target.value) as 1 | 2 | 3 || null })}>
          {difficulties.map((name, value) => <option value={value} key={value}>{name}</option>)}</select></label>
        <label>A che punto sei?<select value={checkIn.reflection ?? ''} onChange={(e) => setCheckIn({ ...checkIn, reflection: (e.target.value || null) as Active['checkIn']['reflection'] })}>
          {reflection.map(([value, name]) => <option value={value} key={value}>{name}</option>)}</select></label>
        {active.related.length > 0 && <label>Lo confondo con<select value={checkIn.confusedWith ?? ''} onChange={(e) => setCheckIn({ ...checkIn, confusedWith: e.target.value || null })}>
          <option value="">Nessun altro argomento</option>{active.related.map((node) => <option key={node.id} value={node.id}>{node.title}</option>)}</select></label>}
        <button type="button" className="secondary small" disabled={JSON.stringify(checkIn) === JSON.stringify(active.checkIn)}
          onClick={() => save({ type: 'check_in', checkIn, expectedVersion: active.version, sessionId: active.sessionId, activationVersion: active.activationVersion, conceptId: active.conceptId })}>Aggiorna proposta</button>
      </fieldset>
    </>}
    <fieldset disabled={busy}><legend>Per tutto il progetto</legend>
      <label>Tempo per sessione<select value={prefs.minutes} onChange={(e) => setPrefs({ ...prefs, minutes: Number(e.target.value) as Preferences['minutes'] })}>
        {[5, 15, 30].map((n) => <option value={n} key={n}>{n} minuti</option>)}</select></label>
      <label>Strategia preferita<select value={prefs.technique ?? ''} onChange={(e) => setPrefs({ ...prefs, technique: (e.target.value || null) as Preferences['technique'] })}>
        <option value="">Adatta ai miei risultati</option>{data.strategies.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
      {chosen && <small>{chosen.condition}</small>}
      <label className="study-toggle"><input type="checkbox" checked={prefs.waitingEnabled} onChange={(e) => setPrefs({ ...prefs, waitingEnabled: e.target.checked })} />
        <span>Proponi allenamenti mentre aspetto il Tutor<small>Facoltativi. Non cambiano voti, progressi o memoria.</small></span></label>
      <label className="study-toggle"><input type="checkbox" checked={prefs.experiment} onChange={(e) => setPrefs({ ...prefs, experiment: e.target.checked })} />
        <span>Confronta due strategie sui miei risultati<small>Con la strategia automatica il Tutor alterna richiamo e spiegazione personale. Confronta i risultati a 14 e 30 giorni. Puoi interrompere quando vuoi.</small></span></label>
      <button type="button" className="primary small" disabled={JSON.stringify(prefs) === JSON.stringify(data.preferences)}
        onClick={() => save({ type: 'preferences', preferences: prefs, expectedVersion: data.version })}>Salva preferenze</button>
    </fieldset>
    <Signals data={data} />
  </>;
}

function StudyDialog({ projectId, client, close }: Props & { close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<StudyCoachView>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    let mounted = true;
    client.getStudyCoach(projectId).then((view) => {
      if (mounted) { setProblem(''); setData(view); }
    }, () => { if (mounted) setProblem('Non riesco a leggere il metodo di studio.'); });
    return () => { mounted = false; };
  }, [client, projectId, reload]);
  async function save(change: StudyChange) {
    setBusy(true); setProblem(''); setMessage('');
    try {
      await client.setStudyCoach(projectId, { commandId: newCommandId(), change });
      setData(await client.getStudyCoach(projectId));
      setMessage(change.type === 'preferences' ? 'Preferenze salvate.' : 'Proposta aggiornata.');
    } catch (error) {
      setProblem(error instanceof MentatApiError && error.status === 409 ? 'Il progetto è cambiato in un’altra scheda. Ricarica prima di modificare.' : 'Non posso confermare il salvataggio. Ricarica per verificare.');
    } finally { setBusy(false); }
  }
  return <dialog ref={ref} className="study-coach" aria-label="Metodo di studio" onCancel={close}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>Metodo di studio</h2><button className="ghost small" type="button" onClick={close}>Chiudi</button>
      <div role="status">{busy ? 'Salvataggio…' : !data && !problem ? 'Caricamento…' : message}</div>
    </header>
    {problem && <p role="alert">{problem} <button type="button" onClick={() => { setData(undefined); setReload(reload + 1); setProblem(''); setMessage(''); }}>Ricarica</button></p>}
    {data && <StudyForm data={data} key={`${data.active?.sessionId}:${data.active?.conceptId}:${data.active?.activationVersion}`} busy={busy || !!problem} save={save} />}
  </dialog>;
}

export function StudyCoachButton(props: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <><button ref={trigger} type="button" aria-haspopup="dialog" className="ghost small study-open" onClick={() => setOpen(true)}>Metodo di studio</button>
    {open && createPortal(<StudyDialog {...props} key={props.projectId} close={() => { setOpen(false); requestAnimationFrame(() => trigger.current?.focus()); }} />, document.body)}</>;
}
