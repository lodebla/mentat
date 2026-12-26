"use client";

import { useEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import type { OpenTutorRequest, StudyActivity, StudyChange, StudyCoachView } from '@mentat/contract';
import { MentatApiError, type MentatClient, newCommandId } from '@mentat/sdk';

type Props = { projectId: string; client: MentatClient; chat?: {
  sessionId: string; activationVersion: number; conceptId?: string | null; turnId?: string | null; ready: boolean;
} };
type Active = NonNullable<StudyCoachView['active']>;
type Preferences = StudyCoachView['preferences'];
const difficulties = ['Non so ancora', 'Bassa', 'Media', 'Alta'];
const reflection = [['', 'Non ancora'], ['clear', 'So spiegarlo'], ['uncertain', 'Ho un dubbio'], ['stuck', 'Mi sono bloccato']] as const;
const certainty = { low: 'pochi indizi', medium: 'diversi indizi', high: 'indizi concordi' };
const label = (data: StudyCoachView, id: string) => data.strategies.find((one) => one.id === id)?.label;
const percent = (value: number | null) => value === null ? '—' : `${Math.round(value)}%`;

function Signals({ data }: { data: StudyCoachView }) {
  const guidance = data.active?.guidance;
  const { experiment } = data;
  return <>
    {guidance && <details><summary>Risultati e sicurezza</summary>
      <p>{guidance.calibration.count ? <>Prima della correzione: {percent(guidance.calibration.expected)} di sicurezza media. Risultato medio: {percent(guidance.calibration.observed)} su {guidance.calibration.count} previsioni. Una risposta parziale vale metà.</>
        : 'Indica la sicurezza prima di consegnare un esercizio per confrontarla con i risultati.'}</p>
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

function ActivityChoice({ data, active, start, disabled }: {
  data: StudyCoachView; active: Active; start(technique: StudyActivity['technique']): void; disabled: boolean;
}) {
  const { recommendation } = active.guidance;
  const [selected, setSelected] = useState<StudyActivity['technique']>();
  const technique = selected ?? recommendation.technique;
  const choice = data.strategies.find((one) => one.id === technique)!;
  const saved = data.preferences.technique;
  return <fieldset className="activity-choice" disabled={disabled}>
    <legend>Solo per questa attività</legend>
    <label>Tecnica da usare<select data-testid="study-activity-technique" value={technique} onChange={(e) => setSelected(e.target.value as StudyActivity['technique'])}>
      {data.strategies.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    <div aria-live="polite">
      <p>{choice.condition}</p>
      {!active.checkIn.confusedWith && (technique === 'contrast' || technique === 'interleaving') &&
        <p>Il Tutor userà due casi dello stesso argomento.</p>}
      <small>Il Tutor userà questa tecnica nella prossima risposta, senza voto. Poi {saved
        ? <>tornerà a <strong>{label(data, saved)}</strong></> : data.experiment.status === 'running'
          ? 'riprenderà il confronto personale' : 'riprenderà a scegliere in base ai tuoi risultati'}.</small>
    </div>
    <button data-testid="study-activity-start" type="button" className="primary" onClick={() => start(technique)}>Avvia attività</button>
  </fieldset>;
}

// Each form has its own revision. A refresh of the other form must not silently
// submit an old choice (in particular, a revoked opt-in) with a new revision.
function useStudyDraft<T>(saved: T, version: number | undefined) {
  const [draft, setDraft] = useState<{ value: T; version: number | undefined }>();
  return [draft && draft.version === version ? draft.value : saved, (value: T) => setDraft({ value, version })] as const;
}

function StudyForm({ data, save, busy, start, changed }: {
  data: StudyCoachView; save(change: StudyChange): void; busy: boolean;
  start?: (technique: StudyActivity['technique']) => void; changed: boolean;
}) {
  const active = data.active;
  const [prefs, setPrefs] = useStudyDraft(data.preferences, data.version);
  const [checkIn, setCheckIn] = useStudyDraft(active?.checkIn, active?.version);
  const chosen = data.strategies.find((one) => one.id === prefs.technique);
  return <>
    {active && checkIn && <>
      <section className="study-advice"><h3>Proposta del Tutor · {label(data, active.guidance.recommendation.technique)}</h3>
        <p>{active.guidance.recommendation.reason}</p>
        <details><summary>Come nasce il consiglio{active.guidance.certainty !== 'none' && ` · ${certainty[active.guidance.certainty]}`}</summary>
          <ul>{active.guidance.reasons.map((reason) => reason !== active.guidance.recommendation.reason && <li key={reason}>{reason}</li>)}</ul>
          <p>Preferenza del progetto · {data.preferences.technique ? label(data, data.preferences.technique) : 'Adatta ai miei risultati'}.</p>
          <p><strong>{active.guidance.techniqueSource === 'experiment' ? 'Assegnazione del confronto' : 'Metodo in uso'} · {label(data, active.guidance.technique)}.</strong> {active.guidance.learnerSuggestion}</p>
        </details>
      </section>
      {start && <ActivityChoice data={data} active={active} start={start} disabled={busy} />}
      {changed && !busy && <p role="status">La chat è cambiata. Riapri il metodo di studio per scegliere una tecnica.</p>}
      <fieldset disabled={busy}><legend>Su questo argomento</legend>
        <label>Difficoltà prevista<select data-testid="study-difficulty" value={checkIn.predictedDifficulty ?? 0} onChange={(e) => setCheckIn({ ...checkIn, predictedDifficulty: Number(e.target.value) as 1 | 2 | 3 || null })}>
          {difficulties.map((name, value) => <option value={value} key={value}>{name}</option>)}</select></label>
        <label>A che punto sei?<select data-testid="study-reflection" value={checkIn.reflection ?? ''} onChange={(e) => setCheckIn({ ...checkIn, reflection: (e.target.value || null) as Active['checkIn']['reflection'] })}>
          {reflection.map(([value, name]) => <option value={value} key={value}>{name}</option>)}</select></label>
        {active.related.length > 0 && <label>Lo confondo con<select data-testid="study-confused-with" value={checkIn.confusedWith ?? ''} onChange={(e) => setCheckIn({ ...checkIn, confusedWith: e.target.value || null })}>
          <option value="">Nessun altro argomento</option>{active.related.map((node) => <option key={node.id} value={node.id}>{node.title}</option>)}</select></label>}
        <button data-testid="study-check-in" type="button" className="secondary small" disabled={JSON.stringify(checkIn) === JSON.stringify(active.checkIn)}
          onClick={() => save({ type: 'check_in', checkIn, expectedVersion: active.version, sessionId: active.sessionId, activationVersion: active.activationVersion, conceptId: active.conceptId })}>Aggiorna proposta</button>
      </fieldset>
    </>}
    <fieldset disabled={busy}><legend>Per tutto il progetto</legend>
      <label>Tempo per sessione<select data-testid="study-minutes" value={prefs.minutes} onChange={(e) => setPrefs({ ...prefs, minutes: Number(e.target.value) as Preferences['minutes'] })}>
        {[5, 15, 30].map((n) => <option value={n} key={n}>{n} minuti</option>)}</select></label>
      <label>Strategia preferita<select data-testid="study-preference" value={prefs.technique ?? ''} onChange={(e) => setPrefs({ ...prefs, technique: (e.target.value || null) as Preferences['technique'] })}>
        <option value="">Adatta ai miei risultati</option>{data.strategies.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
      {chosen && <small>{chosen.condition}</small>}
      <label className="study-toggle"><input data-testid="study-waiting" type="checkbox" checked={prefs.waitingEnabled} onChange={(e) => setPrefs({ ...prefs, waitingEnabled: e.target.checked })} />
        <span>Proponi allenamenti mentre aspetto il Tutor<small>Facoltativi. Non cambiano voti, progressi o memoria.</small></span></label>
      <label className="study-toggle"><input data-testid="study-experiment" type="checkbox" checked={prefs.experiment} onChange={(e) => setPrefs({ ...prefs, experiment: e.target.checked })} />
        <span>Confronta due strategie sui miei risultati<small>Con la strategia automatica il Tutor alterna richiamo e spiegazione personale. Confronta i risultati a 14 e 30 giorni. Puoi interrompere quando vuoi.</small></span></label>
      <button data-testid="study-save" type="button" className={start ? 'secondary small' : 'primary small'} disabled={JSON.stringify(prefs) === JSON.stringify(data.preferences)}
        onClick={() => save({ type: 'preferences', preferences: prefs, expectedVersion: data.version })}>Salva preferenze</button>
    </fieldset>
    <Signals data={data} />
  </>;
}

function StudyDialog({ projectId, client, chat, close }: Props & { close(): void }) {
  const [origin] = useState(chat);
  const settled = origin && !origin.ready && chat?.turnId === origin.turnId && chat?.ready;
  const [unconfirmed, setUnconfirmed] = useState<OpenTutorRequest>();
  const ref = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<StudyCoachView>();
  const [busy, setBusy] = useState('');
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
      if (mounted) setData(view);
    }, () => { if (mounted) setProblem('Non riesco a leggere il metodo di studio.'); });
    return () => { mounted = false; };
  }, [client, projectId, reload, settled]);
  useEffect(() => {
    if (problem) ref.current?.scrollTo({ top: 0 });
  }, [problem]);
  const active = data?.active;
  const afterTurnId = origin?.turnId;
  const current = origin && afterTurnId && chat?.turnId === afterTurnId && active && active.sessionId === origin.sessionId
    && chat.sessionId === origin.sessionId && active.conceptId === origin.conceptId && chat.conceptId === origin.conceptId
    && active.activationVersion === origin.activationVersion && chat.activationVersion === origin.activationVersion;
  async function submitActivity(command: OpenTutorRequest) {
    setBusy('Avvio dell’attività…'); setProblem(''); setMessage('');
    try {
      await client.startTutor(projectId, command);
      close();
    } catch (error) {
      const conflict = error instanceof MentatApiError && error.status === 409;
      setUnconfirmed(conflict ? undefined : command);
      setProblem(conflict ? 'La chat è cambiata. L’attività non è partita.'
        : 'Conferma non ricevuta. Puoi controllare la chat o riprovare la stessa richiesta.');
    } finally { setBusy(''); }
  }
  const start = current && chat.ready ? (technique: StudyActivity['technique']) => submitActivity({
    commandId: newCommandId(), sessionId: active.sessionId, expectedActivationVersion: active.activationVersion,
    activity: { conceptId: active.conceptId, afterTurnId, technique },
  }) : undefined;
  async function save(change: StudyChange) {
    setBusy('Salvataggio…'); setProblem(''); setMessage('');
    try {
      await client.setStudyCoach(projectId, { commandId: newCommandId(), change });
      setData(await client.getStudyCoach(projectId));
      setMessage(change.type === 'preferences' ? 'Preferenze salvate.' : 'Proposta aggiornata.');
    } catch (error) {
      setProblem(error instanceof MentatApiError && error.status === 409 ? 'Il progetto è cambiato in un’altra scheda. Ricarica prima di modificare.' : 'Non posso confermare il salvataggio. Ricarica per verificare.');
    } finally { setBusy(''); }
  }
  return <dialog ref={ref} className="study-coach" aria-label="Metodo di studio" onCancel={close}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>Metodo di studio</h2><button data-testid="study-close" className="ghost small" type="button" onClick={close}>Chiudi</button>
      <div role="status">{busy || (!data && !problem ? 'Caricamento…' : message)}</div>
    </header>
    {problem && <p role="alert">{problem} {unconfirmed
      ? <button data-testid="study-activity-retry" type="button" onClick={() => void submitActivity(unconfirmed)}>Riprova l’avvio</button>
      : <button data-testid="study-reload" type="button" onClick={() => { setData(undefined); setReload(reload + 1); setProblem(''); setMessage(''); }}>Ricarica</button>}</p>}
    {data && <StudyForm data={data} key={`${data.active?.sessionId}:${data.active?.conceptId}:${data.active?.activationVersion}`} busy={!!busy || !!problem}
      start={start} changed={!!afterTurnId && !current} save={save} />}
  </dialog>;
}

export function StudyCoachButton(props: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // The modal dialog leaves the page first: while it is open the button cannot take the focus.
  const close = () => { flushSync(() => setOpen(false)); trigger.current?.focus(); };
  return <><button data-testid="study-open" ref={trigger} type="button" aria-haspopup="dialog" className="ghost small study-open" onClick={() => setOpen(true)}>Metodo di studio</button>
    {open && createPortal(<StudyDialog {...props} key={props.projectId} close={close} />, document.body)}</>;
}
