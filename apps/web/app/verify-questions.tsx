import { useLayoutEffect, useRef, type Dispatch } from 'react';
import { evidence, isPair, type Criterion, type Evidence, type Verdict } from './verify-evidence';
import { destination, type Attempt, type Case, type Cue, type Path, type PathEvent, type Step } from './verify-path';

const caseCheck = 'Senza questo concetto decideresti allo stesso modo? Indica il passaggio che lo richiede. Cambia un solo dato per mettere alla prova la tua scelta.';
const tasks: Record<Step, { title: string; question: string; check: string }> = {
  recognize: {
    title: 'Riconosci la differenza',
    question: 'In quale coppia riconosci una differenza che conta anche per questo concetto?',
    check: 'Quale parte del paragone funziona e dove smette di funzionare? Riconoscerlo fra opzioni non è ricordarlo senza aiuto.',
  },
  reconstruct: {
    title: 'Ricostruisci un passaggio',
    question: 'Manca il passaggio centrale in questa traccia. Completa: «Osservo …, quindi …, e da qui concludo …».',
    check: 'Se togli il passaggio centrale, la conclusione regge ancora? Che cosa mancava?',
  },
  recall: {
    title: 'Richiamo libero',
    question: 'Che cosa ricordi di questo concetto? Scrivi ciò che ti viene in mente senza consultare gli appunti.',
    check: 'Quale parte sapresti difendere con un esempio e quale dovresti controllare?',
  },
  explain: {
    title: 'Spiega il perché',
    question: 'Quale dettaglio distingue questo concetto da uno simile? Spiega perché fa la differenza.',
    check: 'Trova un esempio che sembra adatto ma non lo è. Il dettaglio che hai scelto basta a escluderlo?',
  },
  apply: {
    title: 'Applica il concetto',
    question: 'Due squadre ottengono lo stesso risultato con metodi diversi. Per una nuova sede hai metà delle risorse. Quale condizione richiesta dal concetto controlleresti per scegliere il metodo?',
    check: caseCheck,
  },
  audit: {
    title: 'Controlla il rapporto',
    question: 'Un rapporto propone di passare da una prova a dieci in parallelo. Cosa prevede questo concetto al cambiare della scala? Chiedi un solo dato che potrebbe smentirti.',
    check: caseCheck,
  },
  handover: {
    title: 'Decidi al cambio di turno',
    question: 'Chi ti passa il turno ha invertito due passaggi. Il risultato sembra corretto. Quale relazione prevista dal concetto deve ancora valere? Come la controlleresti senza rifare il lavoro?',
    check: caseCheck,
  },
  teach: {
    title: 'Prova a insegnarlo',
    question: 'Una collega conosce il nome ma non sa quando usarlo. Spiegaglielo con un esempio e falle una domanda per scoprire che cosa ha capito.',
    check: 'Quale risposta della collega ti farebbe cambiare spiegazione?',
  },
  edge: {
    title: 'Prova il caso limite',
    question: 'La collega conclude «allora vale sempre». Cambia il minimo indispensabile per smentirla, oppure spiega perché il limite non invalida la regola.',
    check: 'Hai cambiato una condizione necessaria o solo un dettaglio dell’esempio?',
  },
};

const cues: Record<Cue, { contrast: string; follow: string }> = {
  feature: { contrast: 'Due chiavi simili. Solo una apre.', follow: 'Come con le chiavi, completa: «Sembrano uguali, ma solo una ha …, quindi …».' },
  link: { contrast: 'Stesse fermate, in linea o ad anello.', follow: 'Come per le fermate, completa: «Se cambia il legame tra … e …, allora …».' },
  order: { contrast: 'Leggere prima di firmare o dopo.', follow: 'Come per la firma, completa: «Prima …, poi …, perché invertendoli …».' },
};

function promptFor(step: Step, last?: Attempt) {
  return step === 'reconstruct' && last?.step === 'recognize' && last.answer ? cues[last.answer].follow : tasks[step].question;
}

function answerText(attempt: Attempt) {
  return attempt.step === 'recognize' && attempt.answer ? cues[attempt.answer].contrast : attempt.answer;
}

export function copyAnswers(path: Path, notes: string) {
  const answers = [...path.previous, path.current].filter((attempt) => attempt.answer.trim());
  if (!notes && answers.length === 1) return answerText(answers[0]!);
  const parts = answers.map((attempt) => `${tasks[attempt.step].title}\n${answerText(attempt)}`);
  if (notes) parts.push(`Appunti di pratica\n${notes}`);
  return parts.join('\n\n');
}

function Previous({ answers, inline }: { answers: readonly Attempt[]; inline: Attempt | undefined }) {
  if (!answers.some((attempt) => attempt !== inline && attempt.answer.trim())) return null;
  return <details className="verify-history"><summary>Risposte precedenti</summary>
    {answers.map((attempt, index) => attempt !== inline && attempt.answer.trim() && <div key={attempt.step}>
      <h3>{tasks[attempt.step].title}</h3>
      <p>{promptFor(attempt.step, answers[index - 1])}</p>
      <p className="verify-answer">{answerText(attempt)}</p>
    </div>)}
  </details>;
}

const withheld: Partial<Record<Evidence['kind'], string>> = {
  single: 'Per controllare se riesci da solo servono un richiamo a memoria e un caso nuovo, senza rileggere il primo testo.',
  recent: 'In questo turno potresti aver già visto una risposta o un indizio. Puoi esercitarti ora e riprovare dopo una nuova domanda del Tutor.',
  unavailable: 'Non posso controllare i tentativi in questa scheda. Puoi comunque esercitarti.',
  copied: 'Hai incollato o trascinato del testo. Puoi rivederlo, ma non confermare un tentativo senza aiuti.',
  duplicate: 'I due testi sono uguali o cambiano solo nella forma. Prova più avanti con un caso diverso.',
  empty: 'Manca una seconda risposta da confrontare. Riprova più avanti con un caso nuovo.',
};

const criteria: readonly (readonly [Criterion, string])[] = [
  ['recall', 'La regola che hai scritto a memoria coincide con la fonte?'],
  ['application', 'Hai applicato la regola correttamente e indicato quale dato cambia la scelta?'],
  ['alone', 'Era un caso nuovo? Hai risposto entrambe le volte da solo, senza suggerimenti appena ricevuti?'],
];
const choices: readonly (readonly [Verdict, string])[] = [['yes', 'Sì'], ['no', 'No'], ['unknown', 'Non so']];

function Review({ marks, confirmed, id, send }: {
  marks: Readonly<Record<Criterion, Verdict>>; confirmed: boolean; id: string; send: Dispatch<PathEvent>;
}) {
  const result = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const option = document.activeElement;
    if (option?.getAttribute('name') !== `${id}-alone`) return;
    const dialog = option.closest('dialog')!;
    const available = dialog.clientHeight - dialog.querySelector('header')!.offsetHeight;
    const choiceTop = option.closest('label')!.getBoundingClientRect().top;
    if (result.current!.getBoundingClientRect().bottom - choiceTop <= available) {
      result.current!.scrollIntoView({ block: 'nearest' });
    }
  }, [id, marks.alone]);
  return <>
    <h3>Controlla tu i due tentativi</h3>
    <p>Mentat non corregge i testi. Cerca la regola in una fonte affidabile. Per ogni punto essenziale, verifica se lo hai ricordato e usato nel caso. Nel dubbio scegli «Non so».</p>
    {criteria.map(([criterion, legend]) => <fieldset key={criterion}>
      <legend>{legend}</legend>
      <div className="teach-roles">{choices.map(([value, label]) => <label key={value}>
        <input type="radio" name={`${id}-${criterion}`} checked={marks[criterion] === value}
          onChange={() => send({ type: 'assess', criterion, value })} />{label}</label>)}</div>
    </fieldset>)}
    <p ref={result} role="status">{confirmed ? 'Conferma personale. Hai verificato entrambi i tentativi. Non è un voto di Mentat.'
      : marks.alone === 'no' ? 'Nessuna conferma. Riprova più avanti senza aiuti, su un caso che non conosci.'
      : marks.recall === 'no' ? 'Nessuna conferma. Confronta la regola con la fonte. Quale condizione mancava?'
      : marks.application === 'no' ? 'Nessuna conferma. Quale dato del caso ti farebbe cambiare scelta?'
      : 'Ancora nessuna conferma. Lascia aperti i punti che non hai potuto verificare.'}</p>
  </>;
}

function Question({ path, firstCase, second, id, send }: {
  path: Path; firstCase: Case; second: boolean; id: string; send: Dispatch<PathEvent>;
}) {
  const { step, answer } = path.current;
  const draggingHere = useRef(false);
  const { title } = tasks[step];
  const last = path.previous.at(-1);
  const prompt = promptFor(step, last);
  const stuck = destination(path, 'stuck', firstCase);
  const more = destination(path, 'more', firstCase);
  const other = destination(path, 'other', firstCase);
  const pair = destination(path, 'pair', firstCase);
  const pasted = () => send({ type: 'paste', from: step });
  return <>
    {step === 'recognize' ? <fieldset aria-describedby={`${id}-subject ${id}-privacy`}>
      <legend>{prompt}</legend>
      <div className="teach-roles">{(['feature', 'link', 'order'] as const).map((cue) =>
        <label key={cue}><input data-first={cue === 'feature' || undefined} type="radio" name={id} checked={answer === cue}
          onChange={() => send({ type: 'pick', answer: cue })} />{cues[cue].contrast}</label>)}</div>
    </fieldset> : <>
      <p id={`${id}-question`}><strong>{title}.</strong> {prompt}</p>
      <label htmlFor={id}>{second ? 'Il tuo secondo tentativo' : last ? 'La tua risposta' : 'Il tuo primo tentativo'}</label>
      <textarea data-first id={id} rows={3} autoComplete="off" aria-describedby={`${id}-subject ${id}-question ${id}-privacy`} value={answer}
        onChange={(event) => send({ type: 'write', step, answer: event.target.value })}
        onPaste={(event) => {
          if (event.clipboardData.types.includes('text/plain')) pasted();
          else event.preventDefault();
        }}
        onDragStart={() => { draggingHere.current = true; }} onDragEnd={() => { draggingHere.current = false; }}
        onDrop={(event) => {
          if (!draggingHere.current && event.dataTransfer.types.includes('text/plain')) pasted();
          draggingHere.current = false;
        }} />
    </>}
    <p><small id={`${id}-privacy`}>Nessun invio o voto. Se chiudi o ricarichi la pagina, perdi le risposte.</small></p>
    <div className="teach-actions">
      {!!answer.trim() && <button type="button" className={pair ? undefined : 'primary'} onClick={() => send({ type: 'compare', from: step })}>Termina e rivedi</button>}
      {pair && <button type="button" className="primary" onClick={() => send({ type: 'move', via: 'pair', from: step })}>{pair === 'recall' ? 'Prova anche a memoria' : 'Prova anche un caso'}</button>}
      {more && <button type="button" onClick={() => send({ type: 'move', via: 'more', from: step })}>{tasks[more].title}</button>}
      {other && <button type="button" onClick={() => send({ type: 'move', via: 'other', from: step })}>Cambia caso</button>}
    </div>
    <div className="teach-actions verify-support">
      {stuck && stuck !== more && <button type="button" onClick={() => send({ type: 'move', via: 'stuck', from: step })}>Mi blocco, cambia domanda</button>}
      <button type="button" className="ghost" onClick={() => send({ type: 'help', from: step })}>Passa alla pratica</button>
    </div>
  </>;
}

export function VerificationTask({ path, firstCase, id, send, practice, onPractice }: {
  path: Path; firstCase: Case; id: string; send: Dispatch<PathEvent>; practice: string; onPractice: Dispatch<string>;
}) {
  const { phase, previous, current } = path;
  const { title, check } = tasks[current.step];
  const last = previous.at(-1);
  const draft = phase === 'question' && current.step === 'reconstruct' && last?.step !== 'recognize' && last?.answer.trim() ? last : undefined;
  const verdict = evidence(path);
  const pair = isPair(path);
  const first = phase === 'compare' ? path.pairedWith : undefined;
  const reason = phase === 'question' && verdict.kind === 'single' ? undefined : withheld[verdict.kind];
  return <>
    {draft && <div>
      <p><small><strong>{tasks[draft.step].title}.</strong> {tasks[draft.step].question}</small></p>
      <small>La tua bozza</small>
      <p className="study-advice verify-answer verify-draft">{draft.answer}</p>
    </div>}
    {phase === 'question' && pair && <p className="study-advice">Secondo tentativo. Il primo testo resta nascosto fino al confronto.</p>}
    {phase === 'question' && <Question key={current.step} path={path} firstCase={firstCase} second={pair} id={id} send={send} />}
    {first ? <>
      <h3>I tuoi due tentativi</h3>
      {[first, current].map((attempt) => <div key={attempt.step}>
        <p><strong>{tasks[attempt.step].title}.</strong> {promptFor(attempt.step)}</p>
        <p className="study-advice verify-answer">{answerText(attempt)}</p>
      </div>)}
      {'marks' in verdict && <Review marks={verdict.marks} confirmed={verdict.kind === 'confirmed'} id={id} send={send} />}
    </> : <>
      {phase !== 'question' && <>
        <p><strong>{title}.</strong> {promptFor(current.step, last)}</p>
        {!!current.answer.trim() && <p className="study-advice verify-answer">{answerText(current)}</p>}
      </>}
      {phase === 'compare' && <>
        <h3>Mettilo alla prova</h3>
        <p>{check}</p>
        {(current.step === 'reconstruct' || previous.some(({ step }) => step === 'recognize' || step === 'reconstruct')) &&
          <p>Hai visto opzioni o una traccia. Per sapere cosa ricordi da solo servirà una prova diversa.</p>}
      </>}
    </>}
    {reason && <p role="status">{reason}</p>}
    {phase === 'help' && <>
      <h3>Pratica guidata</h3>
      <p>Puoi consultare gli appunti. La pratica non misura che cosa ricordi da solo.</p>
      <p id={`${id}-guide`}>{current.step === 'apply' || current.step === 'audit' || current.step === 'handover'
        ? 'Parti dal dato che ti manca. Completa «Se osservo … scelgo … perché …».'
        : 'Parti da un esempio noto. Completa «Sembra … ma si distingue perché …».'}</p>
      <label htmlFor={id}>Appunti di pratica</label>
      <textarea id={id} rows={3} value={practice} aria-describedby={`${id}-guide`} autoComplete="off" onChange={(event) => onPractice(event.target.value)} />
    </>}
    {!pair && <Previous answers={previous} inline={draft} />}
  </>;
}
