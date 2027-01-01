"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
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

const answerDate = new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short' });
const resultLabel = { pass: 'Corretta', partial: 'Parziale', fail: 'Non corretta' };

function DeferredReviews({ deferrals }: Pick<StudyCoachView, 'deferrals'>) {
  if (!deferrals.length) return null;
  return <section className="study-links" aria-labelledby="study-deferrals-title">
    <h3 id="study-deferrals-title">Ripassi rinviati</h3>
    {deferrals.map((entry) => <section key={entry.targetId}>
      <h4>{entry.targetStatement}</h4>
      <div>Prossimo ripasso: <strong><time dateTime={entry.dueAt}>{answerDate.format(new Date(entry.dueAt))}</time></strong></div>
      <div>Prima: <time dateTime={entry.originalDueAt}>{answerDate.format(new Date(entry.originalDueAt))}</time></div>
      <p>Potresti aver usato questo passaggio nella risposta del{' '}
        <time dateTime={entry.answeredAt}>{answerDate.format(new Date(entry.answeredAt))}</time>:{' '}
        {entry.sourceStatement ?? 'esercizio su una versione precedente'}</p>
    </section>)}
    <p>È un indizio senza voto. Al prossimo ripasso, prova a ricostruire il passaggio senza aiuti.</p>
  </section>;
}

function LinkedResults({ links }: Pick<StudyCoachView, 'links'>) {
  if (!links.length) return <p>Nessun collegamento attivo per gli obiettivi attuali.</p>;
  const answers = new Map<string, typeof links>();
  for (const link of links) {
    const group = answers.get(link.exerciseId);
    if (group) group.push(link); else answers.set(link.exerciseId, [link]);
  }
  const hasCriteria = links.some((link) => link.criterion !== null);
  return <section className="study-links">
    <h3>Obiettivi collegati</h3>
    {hasCriteria && <p>Un solo voto per risposta. I criteri indicano quali passaggi hai dimostrato in quella prova.</p>}
    {[...answers].map(([id, group]) => {
      const source = group[0]!;
      return <section key={id}>
        <small><time dateTime={source.answeredAt}>{answerDate.format(new Date(source.answeredAt))}</time></small>
        <h4>{source.sourceStatement} · {resultLabel[source.sourceOutcome]}</h4>
        <ul>{group.map((link) => <li key={link.targetId}>
          {link.criterion === null
            ? <><strong>Uso indiretto, senza voto</strong> · {link.extensionHours ? `ripasso rinviato di ${link.extensionHours} ${link.extensionHours === 1 ? 'ora' : 'ore'}` : 'questa risposta non sposta il ripasso'}</>
            : <><strong>{link.outcome === 'pass' ? 'Dimostrato' : 'Da riprovare'}</strong> · {link.level === 2 ? 'Richiamo' : 'Applicazione'}</>}
          <div>{link.targetStatement}</div>
        </li>)}</ul>
      </section>;
    })}
    {hasCriteria && <p>Se cambiassero i dati, quale passaggio sapresti rifare senza aiuti?</p>}
  </section>;
}

function FirstApplications({ transfer }: Pick<Active['guidance'], 'transfer'>) {
  const { count, successes, partials } = transfer;
  return <section className="study-transfer" aria-labelledby="study-transfer-title">
    <h3 id="study-transfer-title">Problemi nuovi su questo argomento</h3>
    {count === 0 ? <p>Non ci sono ancora risultati su problemi nuovi.</p> : <p>
      <strong>Risolti al primo incontro: {successes} su {count}.</strong>
      {partials > 0 && <> Risposte parziali: {partials}.</>}
    </p>}
    <small>Contano le ultime 20 prove di applicazione su domande nuove nel progetto. Sono escluse le ripetizioni, anche dopo un allenamento, e le risposte dopo un chiarimento.</small>
    {count > 0 && <p>Nel prossimo problema, prima di guardare un esempio, chiediti: quale dato mi fa scegliere questa regola?</p>}
  </section>;
}

const lossFormat = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 3, maximumFractionDigits: 3 });

function ReviewCalendar({ memory }: Pick<StudyCoachView, 'memory'>) {
  if (!memory.length) return <p>Non hai ancora richiami misurati.</p>;
  return <section className="study-links" aria-labelledby="study-calendar-title">
    <h3 id="study-calendar-title">Calendario dei ripassi</h3>
    <p>La previsione riguarda il ricordo, non misura la comprensione.</p>
    {memory.map((fit) => <section key={fit.mode}>
      <h4>{fit.mode === 'open_short' ? 'Risposta aperta' : 'Completamento'} · {fit.status === 'improved' ? 'calendario personale' : 'calendario standard'}</h4>
      <p>{fit.status === 'improved' ? 'Il modello personale ha previsto meglio le risposte successive.'
        : fit.status === 'baseline' ? 'Il confronto non mostra un vantaggio sufficiente per cambiare calendario.'
        : 'Non ci sono ancora abbastanza dati per il confronto.'}</p>
      <div>Richiami per la stima: {fit.training} · Obiettivi distinti: {fit.targets}</div>
      <div>Richiami successivi per la verifica: {fit.validation}</div>
      {fit.baselineLoss !== null && fit.candidateLoss !== null && <small>
        Errore medio nella verifica (più basso è meglio): standard {lossFormat.format(fit.baselineLoss)}, personale {lossFormat.format(fit.candidateLoss)}.
      </small>}
      {fit.mixedTargets > 0 && <small>Obiettivi esclusi perché hai risposto in formati diversi: {fit.mixedTargets}. Per questi resta il calendario standard.</small>}
      {fit.late > 0 && <small>Previsioni escluse perché un voto non era disponibile in tempo: {fit.late}.</small>}
    </section>)}
    {memory.some((fit) => fit.status === 'insufficient') && <small>
      Contano i richiami a distanza di almeno 24 ore. Per ciascun formato servono almeno 100 casi su 10 obiettivi per la stima e 25 casi successivi per la verifica.
      Servono almeno 5 successi e 5 errori nella stima, 2 di ciascun tipo nella verifica.
    </small>}
  </section>;
}

function Signals({ data, fresh }: { data: StudyCoachView; fresh: boolean }) {
  const guidance = data.active?.guidance;
  const { experiment } = data;
  return <>
    {guidance && <details><summary>Risultati e sicurezza</summary>
      {fresh && <>
        <p>{guidance.calibration.count ? <>Stima media prima della correzione {percent(guidance.calibration.expected)}. Risultato medio {percent(guidance.calibration.observed)}. Stime confrontate: {guidance.calibration.count}. Una risposta parziale vale il 50% in questo confronto.</>
          : 'Quando una prova ti chiede di stimare il punteggio, puoi farlo prima di inviare la risposta. Qui vedrai il confronto con i risultati. Le vecchie stime di probabilità restano nella cronologia.'}</p>
        {guidance.outcomes.length > 0 && <><p>Risultati dopo una strategia suggerita al Tutor. Non dimostrano che sia stata la causa del risultato.</p>
          <dl className="study-outcomes">{guidance.outcomes.map((row) => <div key={row.technique}><dt>{label(data, row.technique)}</dt>
            <dd>{row.successes}/{row.count} in tutto · {row.delayedCount ? `${row.delayedSuccesses}/${row.delayedCount} a distanza` : 'nessun richiamo a distanza'}</dd></div>)}</dl></>}
        <FirstApplications transfer={guidance.transfer} />
      </>}
    </details>}
    <details><summary>Memoria e collegamenti</summary>
      {fresh && <>
        <DeferredReviews deferrals={data.deferrals} />
        <ReviewCalendar memory={data.memory} />
        {data.memory.length > 0 && !data.deferrals.length && !data.links.length &&
          <p>Prima di rileggere, prova a rispondere senza aiuti. Poi cambia un dato: useresti ancora la stessa regola?</p>}
        <LinkedResults links={data.links} />
      </>}
    </details>
    {experiment.status !== 'off' && <details><summary>Confronto personale</summary>
      {fresh && <>
        <p>{experiment.status === 'collecting' ? `Prima del confronto servono ${experiment.minimum} risposte misurate. Ne hai ${experiment.sample}.`
          : experiment.status === 'paused' ? 'Confronto sospeso: hai scelto una strategia fissa.' : 'Confronto in corso: spiegare con parole proprie oppure richiamare a memoria.'}</p>
        {experiment.windows.map((win) => <section key={win.days}><strong>A {win.days} giorni</strong>
          <dl>{win.arms.map((arm) => <div key={arm.technique}><dt>{label(data, arm.technique)}</dt>
            <dd>{arm.assigned} obiettivi · {arm.successes}/{arm.count} richiami riusciti</dd></div>)}</dl>
          <p>{win.matched} coppie confrontabili. {win.difference === null ? 'Servono almeno 5 coppie per stimare la differenza.'
            : `Spiegazione rispetto a richiamo: ${win.difference > 0 ? '+' : ''}${win.difference} punti percentuali. Stima indicativa.`}</p>
        </section>)}
      </>}
    </details>}
    <details><summary>Quando usare ciascuna strategia</summary>
      {data.strategies.map((strategy) => <p key={strategy.id}><strong>{strategy.label}.</strong> {strategy.condition} <small>{strategy.strength === 'conditional' ? 'Dipende dal contesto' : 'Evidenze solide'} · {strategy.source}</small></p>)}
    </details>
  </>;
}

function ActivityChoice({ data, active, start, disabled, selected, setSelected }: {
  data: StudyCoachView; active: Active; start(technique: StudyActivity['technique']): void; disabled: boolean;
  selected: StudyActivity['technique'] | undefined; setSelected(technique: StudyActivity['technique']): void;
}) {
  const { recommendation } = active.guidance;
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

function StudyForm({ data, save, busy, start, changed, fresh }: {
  data: StudyCoachView; save(change: StudyChange): void; busy: boolean; fresh: boolean;
  start?: (technique: StudyActivity['technique']) => void; changed: boolean;
}) {
  const active = data.active;
  const [prefs, setPrefs] = useStudyDraft(data.preferences, data.version);
  const [checkIn, setCheckIn] = useStudyDraft(active?.checkIn, active?.version);
  // The choice leaves the page while the results are read again. It must come back as the learner left it.
  const [selected, setSelected] = useState<StudyActivity['technique']>();
  const chosen = data.strategies.find((one) => one.id === prefs.technique);
  return <>
    {active && checkIn && <>
      <section hidden={!fresh} className="study-advice"><h3>Proposta del Tutor · {label(data, active.guidance.recommendation.technique)}</h3>
        <p>{active.guidance.recommendation.reason}</p>
        <details><summary>Come nasce il consiglio{active.guidance.certainty !== 'none' && ` · ${certainty[active.guidance.certainty]}`}</summary>
          <ul>{active.guidance.reasons.map((reason) => reason !== active.guidance.recommendation.reason && <li key={reason}>{reason}</li>)}</ul>
          <p>Preferenza del progetto · {data.preferences.technique ? label(data, data.preferences.technique) : 'Adatta ai miei risultati'}.</p>
          <p><strong>{active.guidance.techniqueSource === 'experiment' ? 'Assegnazione del confronto' : 'Metodo in uso'} · {label(data, active.guidance.technique)}.</strong> {active.guidance.learnerSuggestion}</p>
        </details>
      </section>
      {start && fresh && <ActivityChoice data={data} active={active} start={start} disabled={busy} selected={selected} setSelected={setSelected} />}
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
    <Signals data={data} fresh={fresh} />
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
  const [reading, setReading] = useState<'loading' | 'ready' | 'failed'>('loading');
  const latest = useRef(0);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const read = useCallback(async () => {
    const ticket = ++latest.current;
    setReading('loading');
    try {
      const view = await client.getStudyCoach(projectId);
      if (ticket !== latest.current) return;
      setData(view);
      setReading('ready');
    } catch {
      if (ticket === latest.current) setReading('failed');
    }
  }, [client, projectId]);
  useEffect(() => {
    function refresh(event: Event) {
      if ((event as CustomEvent<string>).detail === projectId) void read();
    }
    window.addEventListener('mentat:study-results', refresh);
    void read();
    return () => {
      latest.current++;
      window.removeEventListener('mentat:study-results', refresh);
    };
  }, [projectId, read, settled]);
  useEffect(() => {
    if (problem || reading === 'failed') ref.current?.scrollTo({ top: 0 });
  }, [problem, reading]);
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
      await read();
      setMessage(change.type === 'preferences' ? 'Preferenze salvate.' : 'Proposta aggiornata.');
    } catch (error) {
      setProblem(error instanceof MentatApiError && error.status === 409 ? 'Il progetto è cambiato in un’altra scheda. Ricarica prima di modificare.' : 'Non posso confermare il salvataggio. Ricarica per verificare.');
    } finally { setBusy(''); }
  }
  return <dialog ref={ref} className="study-coach" aria-label="Metodo di studio" onCancel={close}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>Metodo di studio</h2><button data-testid="study-close" className="ghost small" type="button" onClick={close}>Chiudi</button>
      <div role="status">{busy || (reading === 'loading' ? 'Caricamento…' : message)}</div>
    </header>
    {reading === 'failed' && !problem && <p role="alert">Non riesco ad aggiornare i risultati. <button data-testid="study-reload" type="button" onClick={() => void read()}>Riprova</button></p>}
    {problem && <p role="alert">{problem} {unconfirmed
      ? <button data-testid="study-activity-retry" type="button" onClick={() => void submitActivity(unconfirmed)}>Riprova l’avvio</button>
      : <button data-testid="study-reload" type="button" onClick={() => { setProblem(''); setMessage(''); void read(); }}>Ricarica</button>}</p>}
    {data && <StudyForm data={data} fresh={reading === 'ready'} key={`${data.active?.sessionId}:${data.active?.conceptId}:${data.active?.activationVersion}`} busy={!!busy || !!problem}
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
