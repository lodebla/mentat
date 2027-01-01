'use client';

import { useContext, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { LESSON_PASSAGES, NOTEBOOK_LIMITS, type NotebookLesson, type NotebookPassage, type ProjectSnapshot, type ProviderDisclosure } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { Icon } from './icons';
import { NotebookContext } from './notebook-context';
import { blocksLesson, lesson, selectionProblem, startLesson, type Comparison, type Picked } from './notebook-lesson';
import { providerLabel } from './provider-labels';
import { chatExercise } from './tutor-conversation';
import { Field, fieldHintIds, Spinner } from './ui';

type Generated = NotebookLesson & { activation: number };

export function useNotebookLesson(snapshot: ProjectSnapshot, client: MentatClient, onOpen: (passage: NotebookPassage) => void) {
  const { data, lessonIssue } = useContext(NotebookContext)!;
  const [picked, setPicked] = useState<Picked[]>([]);
  const [visible, show] = useState(false);
  const [notice, setNotice] = useState('');
  const [generated, setGenerated] = useState<Generated>();
  const add = (item: Picked) => {
    const problem = selectionProblem(picked, item);
    if (!problem) setPicked([...picked, item]);
    setNotice(problem ?? '');
    show(true);
  };
  const close = () => { show(false); setNotice(''); };
  const clear = () => { close(); setGenerated(undefined); setPicked([]); };
  const stale = (item: Picked) => !data?.sources.some(s => s.sourceId === item.passage.sourceId && s.version === item.passage.version);
  const title = generated ? 'Riprendi lezione' : picked.length ? `Lezione breve (${picked.length})` : 'Lezione breve';
  const trigger = data && (data.sources.length > 0 || picked.length > 0) && <button type="button" className="ghost nb-lesson-open" data-testid="notebook-lesson-open" onClick={() => show(true)}><Icon name="book" />{title}</button>;
  if (!generated && !visible) return { trigger, visible, add, dialog: null };

  const section = snapshot.conversation?.sessionId === snapshot.focus.activeSessionId ? snapshot.conversation?.sections?.at(-1)?.seq ?? 0 : 0;
  const ofChat = chatExercise(snapshot, snapshot.focus.activeSessionId, section);
  const blocked = snapshot.conversation?.exerciseInFlight || snapshot.exercises?.some(item =>
    ofChat(item) && blocksLesson(item, snapshot.pretest, snapshot.testOut));
  const problem = lessonIssue || (blocked ? 'Concludi l’esercizio in corso prima di usare la lezione.'
    : generated && generated.activation !== snapshot.focus.activationVersion ? 'La sessione di studio è cambiata.'
      : picked.some(stale) ? 'Una fonte è cambiata o è stata rimossa.' : '');
  const dialog = generated
    ? <PracticeView open={visible} picked={picked} generated={generated} problem={problem} close={close} clear={clear} onOpen={onOpen} />
    : <Preview client={client} snapshot={snapshot} picked={picked} problem={problem} notice={notice} stale={stale}
        close={close} remove={index => { setPicked(picked.filter((_, i) => i !== index)); setNotice(''); }} start={setGenerated} />;
  return { trigger, visible, add: generated ? undefined : add, dialog };
}

function Window({ title, stage, close, children }: { title: string; stage: string; close(): void; children: ReactNode }) {
  const modal = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const element = modal.current!;
    window.getSelection()?.removeAllRanges();
    element.showModal();
    return () => element.close();
  }, []);
  useLayoutEffect(() => {
    const element = modal.current!;
    element.scrollTop = 0;
    const alert = element.querySelector<HTMLElement>('[role="alert"]');
    const answer = stage === 'recall' ? element.querySelector('textarea') : null;
    const fits = answer && answer.getBoundingClientRect().bottom <= element.getBoundingClientRect().bottom;
    (alert ?? (fits ? answer : heading.current))?.focus({ preventScroll: true });
  }, [stage]);
  return <dialog ref={modal} aria-label="Lezione breve" className="notebook-modal nr-recall nr-lesson" data-testid="notebook-lesson"
    data-kind={stage === 'recall' ? 'cover' : stage} onCancel={event => { event.preventDefault(); event.stopPropagation(); close(); }}>
    <div className="nr-form">
      <h3 ref={heading} tabIndex={-1} aria-busy={stage === 'sending' || undefined}>{title}</h3>
      {children}
    </div>
  </dialog>;
}

function Preview({ client, snapshot, picked, notice, problem, stale, close, remove, start }: {
  client: MentatClient; snapshot: ProjectSnapshot; picked: Picked[]; notice: string; problem: string;
  stale(item: Picked): boolean; close(): void; remove(index: number): void; start(output: Generated): void;
}) {
  const { projectId, refresh } = useContext(NotebookContext)!;
  const [provider, setProvider] = useState<ProviderDisclosure | null>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const sending = useRef<AbortController | null>(null);
  const hasText = picked.length > 0;
  useEffect(() => {
    if (!hasText) return;
    let live = true;
    void client.getProviderDisclosures().then(list => {
      if (live) setProvider(list.find(d => d.role === 'tutor' && d.verificationStatus !== 'unsuitable') ?? null);
    }, () => { if (live) setProvider(null); });
    return () => { live = false; };
  }, [client, hasText]);
  useLayoutEffect(() => () => sending.current?.abort(), []);
  async function generate() {
    if (sending.current || !provider || problem || !hasText) return;
    const controller = new AbortController();
    sending.current = controller;
    setPending(true);
    setError('');
    const activation = snapshot.focus.activationVersion;
    try {
      const output = await client.generateNotebookLesson(projectId, {
        requestId: newCommandId(), disclosureId: provider.disclosureId, expectedActivationVersion: activation, passages: picked.map(item => item.passage),
      }, controller.signal);
      if (!controller.signal.aborted) start({ ...output, activation });
    } catch (reason) {
      if (controller.signal.aborted) return;
      setError(reason instanceof MentatApiError && reason.code.startsWith('lesson_') ? reason.message : 'Risposta non ricevuta. Verifica la connessione prima di riprovare.');
      if (reason instanceof MentatApiError && reason.code === 'lesson_provider') setProvider(null);
      if (reason instanceof MentatApiError && reason.code === 'lesson_source') void refresh();
    } finally {
      sending.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }
  if (pending) return <Window title="Preparo la lezione" stage="sending" close={close}>
    <p role="status" className="setup-progress"><Spinner />Attendo la risposta del Tutor. Anche se interrompi, l’invio può avere un costo.</p>
    <button type="button" className="ghost" data-testid="notebook-lesson-back" onClick={close}>Interrompi</button>
  </Window>;
  const issue = problem || error || notice;
  return <Window title="Lezione breve" stage={issue ? 'error' : `preview-${picked.length}`} close={close}>
    {issue && <p role="alert" tabIndex={-1}>{issue}</p>}
    {!hasText ? <p>Apri una fonte, seleziona un brano e scegli «Aggiungi alla lezione». Puoi scegliere fino a tre brani, anche da fonti diverse.</p> : <>
      <p>Per ogni brano, una spiegazione e un caso nuovo. Ti chiederò di motivare una scelta, senza voto.</p>
      <ol className="nr-lesson-list">{picked.map((item, index) => <li key={`${item.passage.sourceId}-${item.passage.version}-${item.passage.start}-${item.passage.end}`}>
        <div className="nb-row"><strong>{item.title}</strong><button type="button" className="ghost" aria-label={`Rimuovi brano ${index + 1}`}
          data-testid={`notebook-lesson-remove-${index}`} onClick={() => { remove(index); setError(''); }}>Rimuovi</button></div>
        {stale(item) ? <p>Brano non disponibile. Rimuovilo e scegli di nuovo il testo.</p> : !problem && <blockquote className="nr-source" tabIndex={0}>{item.quote}</blockquote>}
      </li>)}</ol>
      {provider ? <p className="nr-lesson-info">Invii solo questi brani al Tutor <strong>{providerLabel(provider.provider)} · {provider.model}</strong>. Ogni invio può avere un costo. Le risposte restano qui finché non esci dal Notebook o ricarichi la pagina.</p>
        : provider === null ? !error && <p role="alert" tabIndex={-1}>Modello non disponibile. Controlla la configurazione del Tutor e riapri la lezione.</p>
          : <p role="status">Controllo il modello del Tutor…</p>}
      {provider?.conditionsSummary && <details><summary>Condizioni del modello</summary><p>{provider.conditionsSummary}</p></details>}
    </>}
    <div className="nr-row">
      {hasText && <button className="primary" type="button" data-testid="notebook-lesson-generate" disabled={!provider || !!problem} onClick={() => void generate()}>Genera lezione</button>}
      <button type="button" className="ghost" data-testid="notebook-lesson-back" onClick={close}>{hasText && picked.length < LESSON_PASSAGES ? 'Scegli un altro brano' : 'Torna al Notebook'}</button>
    </div>
  </Window>;
}

function SavedWork({ item }: { item: Comparison }) {
  return <>
    {item.first !== null ? <><h4>Primo tentativo</h4><p className="nb-note">{item.first}</p></> : <p>Nessuna risposta prima del confronto.</p>}
    {item.draft.trim() && item.draft !== item.first && <><h4>{item.first === null ? 'Nota sul brano' : 'Revisione'}</h4><p className="nb-note">{item.draft}</p></>}
  </>;
}

function PracticeView({ open, picked, generated, problem, close, clear, onOpen }: {
  open: boolean; picked: Picked[]; generated: Generated; problem: string; close(): void; clear(): void; onOpen(passage: NotebookPassage): void;
}) {
  const [state, dispatch] = useReducer(lesson, generated.steps.length, startLesson);
  const [confirming, setConfirming] = useState(false);
  const id = useId();
  if (!open) return null;
  if (confirming) return <Window title="Eliminare la lezione?" stage="discard" close={() => setConfirming(false)}>
    <div className="confirm-box nr-confirm">
      <p>Perderai la lezione e le tue risposte. Le fonti resteranno nel Notebook.</p>
      <div className="nr-row">
        <button type="button" className="ghost" data-testid="notebook-lesson-cancel" onClick={() => setConfirming(false)}>Annulla</button>
        <button type="button" className="danger solid" data-testid="notebook-lesson-confirm" onClick={clear}>Elimina lezione</button>
      </div>
    </div>
  </Window>;
  const { done, total, current } = state;
  const index = done.length;
  const step = generated.steps[index];
  const covered = current?.phase === 'recall';
  function leave() {
    if (covered) dispatch({ type: 'leave', index });
    close();
  }
  const exit = <button type="button" className="ghost" data-testid="notebook-lesson-back" onClick={leave}>Torna al Notebook</button>;
  const remove = <button type="button" className="ghost" data-testid="notebook-lesson-discard" onClick={() => setConfirming(true)}>Elimina lezione</button>;
  const citation = (i: number) => <button type="button" className="ghost nr-lesson-link" data-testid={`notebook-lesson-source-${i}`}
    onClick={() => { close(); onOpen(picked[i]!.passage); }}><Icon name="link" />Apri il brano in {picked[i]!.title}</button>;
  if (problem || !step) {
    const entries = current && (current.draft || current.phase === 'compare') ? [...done, { first: current.phase === 'compare' ? current.first : current.draft, draft: current.draft }] : done;
    return <Window title={problem ? 'Lezione sospesa' : 'Riepilogo della lezione'} stage={problem ? 'blocked' : 'end'} close={leave}>
      {problem ? <p role="alert" tabIndex={-1}>{problem}{entries.length > 0 && ' Puoi copiare le tue risposte.'}</p> : <p>Prima di chiudere, guarda cosa hai cambiato dopo aver riletto la fonte. Puoi copiare le tue risposte.</p>}
      <ol className="nr-lesson-list">{entries.map((item, i) => <li key={i}>
        {!problem && <p>{generated.steps[i]!.question}</p>}<SavedWork item={item} />{!problem && citation(i)}
      </li>)}</ol>
      <div className="nr-row">{exit}{remove}</div>
    </Window>;
  }
  const title = `Passo ${index + 1} di ${total}`;
  const { quote } = picked[index]!;
  const start = quote.indexOf(step.support);
  const source = !covered && <section aria-label="Il brano">
    <blockquote className="nr-source" tabIndex={0}>{quote.slice(0, start)}<mark>{step.support}</mark>{quote.slice(start + step.support.length)}</blockquote>
    {citation(index)}
  </section>;
  if (!current) return <Window title={title} stage="reading" close={leave}>
    <p className="nr-lesson-main">{step.explanation}</p>
    {source}
    <p className="nr-lesson-info">Il modello può sbagliare. Controlla se il brano sostiene la spiegazione.</p>
    <p>Ora decidi cosa fare in un caso diverso. Nasconderò il brano e la spiegazione.</p>
    <div className="nr-row"><button type="button" className="primary" data-testid="notebook-lesson-try" onClick={() => dispatch({ type: 'try', index })}>Prova senza testo</button>{exit}</div>
    {remove}
  </Window>;
  const hint = covered ? 'Indica anche quali dati ti mancano. Se torni al Notebook, il tentativo si chiude.' : 'Quale parte del brano conferma o smentisce la tua idea? Quale dato ti manca?';
  return <Window title={`${title}: ${covered ? 'il tuo caso' : 'confronta con il brano'}`} stage={current.phase} close={leave}>
    <p className="nr-lesson-main">{step.question}</p>
    {source}
    {!covered && <p><strong>Da controllare:</strong> {step.check}</p>}
    {current.phase === 'compare' && (current.first === null ? <p>Nessuna risposta prima del confronto.</p>
      : <details><summary>Primo tentativo</summary><p className="nb-note">{current.first}</p></details>)}
    <Field id={id} label={covered ? 'La tua risposta' : current.phase === 'compare' && current.first === null ? 'Nota sul brano' : 'Rivedi la risposta'} hint={hint}>
      <textarea id={id} data-testid="notebook-lesson-answer" rows={3} value={current.draft} maxLength={NOTEBOOK_LIMITS.passage} aria-describedby={fieldHintIds(id, { hint })}
        onChange={event => dispatch({ type: 'write', index, phase: covered ? 'recall' : 'compare', text: event.target.value })} />
    </Field>
    <div className="nr-row">{covered ? <>
      <button type="button" className="primary" data-testid="notebook-lesson-compare" disabled={!current.draft.trim()} onClick={() => dispatch({ type: 'compare', index })}>Confronta con il brano</button>
      {!current.draft.trim() && <button type="button" className="ghost" data-testid="notebook-lesson-read" onClick={() => dispatch({ type: 'read', index })}>Rileggi senza rispondere</button>}
    </> : <button type="button" className="primary" data-testid="notebook-lesson-next" onClick={() => dispatch({ type: 'next', index })}>{index + 1 === total ? 'Rivedi le risposte' : 'Passo successivo'}</button>}{exit}</div>
  </Window>;
}
