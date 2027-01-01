import { useLayoutEffect, useRef, type Dispatch } from 'react';
import { evidence, type Verdict } from './verify-evidence';
import type { Case, Path, PathEvent, Step } from './verify-path';
import { isSkill, priority, skillNames, skills, type Priority } from './verify-priority';
import { profile, type Profile, type Skill } from './verify-profile';
import { checks, report, singleCriterion, type Report } from './verify-report';

type Comparison = Extract<Path, { phase: 'compare' }>;
const cases: Record<Case, { task: string; strength: string; next: string; why: string }> = {
  apply: {
    task: 'indicare quale requisito controllare con metà delle risorse',
    strength: 'Hai indicato il requisito che guida la scelta del metodo.',
    next: 'Con metà delle risorse, quale requisito ti farebbe scartare uno dei metodi?',
    why: 'Quale condizione giustifica la tua scelta? Spiega perché conta con metà delle risorse.',
  },
  audit: {
    task: 'prevedere cosa cambia da una prova a dieci e indicare un dato che ti smentirebbe',
    strength: 'Hai formulato una previsione e indicato un dato che potrebbe smentirla.',
    next: 'Cosa prevedi passando da una prova a dieci in parallelo? Quale dato ti smentirebbe?',
    why: 'Quale condizione giustifica la tua previsione per dieci prove? Spiega quale dato la smentirebbe.',
  },
  handover: {
    task: 'dire cosa deve restare vero dopo aver invertito i passaggi e come controllarlo senza rifare il lavoro',
    strength: 'Hai indicato la relazione da preservare e come controllarla.',
    next: 'Dopo lo scambio dei passaggi, quale relazione deve ancora valere? Come la controlleresti senza rifare il lavoro?',
    why: 'Perché quella relazione deve valere anche dopo lo scambio? Spiega come lo controlleresti.',
  },
};

const questions = {
  recognize: 'Dopo il confronto con la fonte, riconosci il concetto nella coppia scelta?',
  follow: 'Ritrovi nella fonte il nesso che hai spiegato tra il passaggio e la conclusione?',
  explain: 'Hai indicato il dettaglio che distingue i due concetti e spiegato perché conta?',
  recall: 'La regola che hai scritto a memoria coincide con la fonte?',
  alone: 'Era un caso nuovo per te? Hai scritto entrambi i tentativi senza appunti né suggerimenti appena ricevuti?',
  teach: 'Il tuo esempio spiega a chi inizia quando e perché usare la regola?',
  edge: 'Hai mostrato quale condizione cambia e perché la regola vale ancora oppure no?',
};
const strengths = {
  recognize: 'Hai riconosciuto il concetto tra gli esempi.',
  follow: 'Hai seguito il ragionamento della fonte.',
  explain: 'Hai spiegato perché quel dettaglio distingue i due concetti.',
  guided: 'Hai applicato la regola con una traccia.',
  recall: 'Il richiamo della regola coincide con la fonte.',
  teach: 'Hai trovato un esempio per chi inizia.',
  edge: 'Hai messo alla prova un limite della regola.',
  pair: 'Hai ricordato la regola e l’hai applicata da solo in un caso nuovo.',
  teachAndEdge: 'Hai anche spiegato la regola con un esempio e ne hai chiarito il limite.',
};
const gaps = {
  follow: 'Resta da verificare un passaggio del ragionamento.',
  recall: 'Il richiamo a memoria è da verificare.',
  application: 'Resta da verificare come applichi la regola al caso.',
  alone: 'Resta da verificare se il caso fosse nuovo e la prova senza aiuti.',
  teach: 'Resta da verificare come lo spiegheresti a chi inizia.',
  edge: 'Il limite della regola è da verificare.',
  later: 'Questa prova non misura il ricordo nel tempo.',
  source: 'Manca un esito del confronto con la fonte sul richiamo o sul caso.',
};
const missed = {
  recognize: 'Non hai riconosciuto il concetto nella coppia scelta.',
  follow: 'Il passaggio che hai descritto non coincide con la fonte.',
  explain: 'Il confronto non conferma la distinzione tra i concetti o il motivo che hai dato.',
  guided: 'Il confronto non conferma che tu abbia applicato la regola al caso.',
  recall: 'La regola ricordata a memoria non coincide con la fonte.',
  application: 'Non tutti i criteri del caso sono soddisfatti.',
  alone: 'Il caso era noto o hai ricevuto aiuto.',
  teach: 'Il tuo esempio non chiarisce ancora quando e perché usare la regola.',
  edge: 'Il tuo esempio non chiarisce ancora il limite della regola.',
};
const next = {
  recognize: 'Confronta un esempio della fonte con un caso che sembra simile. Che cosa li distingue?',
  follow: 'Copri un passaggio della fonte e ricostruisci perché porta alla conclusione.',
  explain: 'Confronta due esempi simili. Quale dettaglio li distingue e perché conta?',
  recall: 'Chiudi la fonte e riscrivi a memoria la condizione che non può mancare.',
  alone: 'Più avanti, prova senza aiuti un caso che non conosci.',
  teach: 'Spiegalo a chi inizia con un esempio concreto e il motivo della scelta.',
  edge: 'Cambia una condizione del tuo esempio. La regola vale ancora?',
  later: 'Fra qualche giorno, ricostruisci la regola senza appunti e usala in un altro contesto.',
  source: 'Confronta un punto della fonte alla volta con il tuo tentativo.',
  retry: 'Dopo una nuova domanda del Tutor, riprova senza aiuti con parole tue.',
};

// A correction to an earlier answer can change the advice, not why the last result is limited.
function limitation(path: Comparison, gap: Report['gap'], reason?: string) {
  if (gap === 'retry') return Object.keys(path.earlier).length
    ? 'L’ultima risposta non contiene un testo da controllare.'
    : reason ?? 'Non c’è una risposta da controllare.';
  if (gap === 'source') return path.pairedWith ? gaps.source : 'Manca il confronto con la fonte per l’ultima risposta.';
  if (gap === 'alone') {
    const marks = path.review;
    if (!marks || typeof marks === 'string') return 'Resta da provare un caso nuovo senza aiuti.';
    return marks.alone === 'no' ? missed.alone : gaps.alone;
  }
  return null;
}

function guidance(path: Comparison, rows: Profile, gap: Priority) {
  if (gap === 'pair') return {
    missing: 'Manca una prova con richiamo e caso nuovo senza aiuti.',
    prompt: 'Scrivi la regola a memoria e prova anche un caso nuovo, senza consultare la fonte.',
  };
  if (gap === 'retry') return {
    missing: null,
    prompt: Object.keys(path.earlier).length ? 'In «Risposte precedenti» puoi confrontare le altre risposte con la fonte.'
      : path.entry === 'unavailable' ? 'Quando potrai usare la memoria della scheda, riprova senza aiuti.' : next.retry,
  };
  if (gap === 'source' || gap === 'alone') return { missing: null, prompt: next[gap] };
  if (gap === 'later') return { missing: gaps.later, prompt: next.later };
  const { application } = rows;
  const row = isSkill(gap) ? rows[gap] : null;
  if (row?.value === 'unknown' && path.earlier[row.step]) return {
    missing: 'Il confronto con la fonte è ancora in sospeso.',
    prompt: 'In «Risposte precedenti» confronta quella risposta con la fonte.',
  };
  if (gap === 'explain' && application?.value === 'yes') return {
    missing: 'Hai confermato l’applicazione, non la spiegazione della differenza tra i due concetti.',
    prompt: `${cases[application.step].why} Verifica la risposta nella fonte.`,
  };
  let prompt: string;
  if (gap === 'application' || gap === 'guided') {
    prompt = application ? `Riprendi lo stesso caso. ${cases[application.step].next}` : 'Prova la regola in un caso nuovo. Quale dato cambia la scelta?';
  } else {
    prompt = next[gap];
  }
  if (row && path.earlier[row.step]) prompt = `È il primo «No» nell’elenco, non per forza il più importante. ${prompt}`;
  if (gap === 'recognize' || gap === 'explain' || gap === 'guided') return { missing: missed[gap], prompt };
  const value = gap === 'edge' ? path.extra?.marks?.edge ?? path.self : gap === 'follow' ? path.self : row?.value;
  return { missing: value === 'no' ? missed[gap] : gaps[gap], prompt };
}

const answers = { yes: 'Sì', no: 'No', unknown: 'Non so' };
const choices = ['yes', 'no', 'unknown'] as const;
function Check({ name, question, value, onChange }: {
  name: string; question: string; value: Verdict; onChange(value: Verdict): void;
}) {
  return <fieldset>
    <legend>{question}</legend>
    <div className="teach-roles verify-judgment">{choices.map((choice) => <label key={choice}>
      <input type="radio" name={name} checked={value === choice} onChange={() => onChange(choice)} />{answers[choice]}</label>)}</div>
  </fieldset>;
}

function applicationQuestion(step: Case) {
  return `Hai applicato la regola per ${cases[step].task}?`;
}

export function EarlierCheck({ id, step, value, send }: {
  id: string; step: Step; value: Verdict; send: Dispatch<PathEvent>;
}) {
  const question = step === 'apply' || step === 'audit' || step === 'handover'
    ? applicationQuestion(step) : questions[checks[step]];
  return <Check name={`${id}-previous-${step}`} question={question} value={value}
    onChange={(value) => send({ type: 'assessPrevious', step, value })} />;
}

const results = { yes: 'Riuscito', no: 'Da consolidare', unknown: 'Da controllare' };
const practiceTasks: Record<Skill, string> = {
  recognize: 'Trova nella fonte due esempi simili. Quale dei due rispetta la regola? Indica il dettaglio decisivo.',
  recall: 'Chiudi la fonte e scrivi la regola. Poi riaprila e cerca una condizione che potresti aver tralasciato.',
  explain: 'Pensa a un concetto simile. Quale dettaglio li distingue e perché conta? Verificalo nella fonte.',
  application: 'Riparti dal caso. Completa «Se osservo … scelgo …». Quale dato ti farebbe cambiare scelta?',
  teach: 'Fai un esempio per chi inizia. Quale domanda ti aiuterebbe a scoprire un equivoco?',
};

function Results({ rows, path, id, send }: { rows: Profile; path: Comparison; id: string; send: Dispatch<PathEvent> }) {
  const { practice, notes } = path;
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (!practice) return;
    field.current!.focus({ preventScroll: true });
    field.current!.scrollIntoView({ block: 'center' });
  }, [practice]);
  return <div role="group" aria-labelledby={`${id}-results`}>
    <h3 id={`${id}-results`}>I tuoi riscontri</h3>
    <p>Scegli una capacità per esercitarti, anche senza un riscontro.</p>
    <dl>{skills.map(key => {
      const row = rows[key];
      const selected = practice === key;
      return <div key={key}>
        <dt><button type="button" className="ghost" data-testid={`verify-practice-${key}`} aria-pressed={selected}
          aria-label={`Esercitati: ${skillNames[key]}`} aria-describedby={`${id}-${key}-result`}
          onClick={() => send({ type: 'practice', skill: selected ? null : key })}>{skillNames[key]}</button></dt>
        <dd id={`${id}-${key}-result`}>{row
          ? <>{results[row.value]}{row.guided && (key === 'recognize' ? ', tra opzioni' : ', dopo la traccia')}</>
          : 'Non osservato'}</dd>
      </div>;
    })}</dl>
    {practice && <div className="verify-practice">
      <label htmlFor={`${id}-notes`}>Appunti di pratica: {skillNames[practice]}</label>
      <p id={`${id}-exercise`}>{practice === 'application' && !rows.application
        ? 'Pensa a una decisione concreta. Quale dato controlleresti prima di applicare la regola?' : practiceTasks[practice]}</p>
      <textarea key={practice} ref={field} id={`${id}-notes`} data-testid="verify-practice-notes" rows={3} autoComplete="off"
        aria-describedby={`${id}-exercise ${id}-private`} value={notes[practice] ?? ''}
        onChange={event => send({ type: 'note', skill: practice, text: event.target.value })} />
      <small id={`${id}-private`}>Questi appunti non cambiano il risultato. Non li inviamo e li perdi se chiudi o ricarichi.</small>
    </div>}
    {rows.teach && <p><small>Per «Insegnare» valuti il tuo esempio, non cosa ha capito chi lo legge.</small></p>}
  </div>;
}

const states = { unmeasured: 'Non misurato', provisional: 'Provvisorio', confirmed: 'Confermato da te' };

export function VerificationComparison({ path, title, id, send, reason }: {
  path: Comparison; title: string; id: string; send: Dispatch<PathEvent>; reason?: string;
}) {
  const result = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const option = document.activeElement;
    if (!(option instanceof HTMLInputElement) || !option.name.startsWith(`${id}-`)) return;
    const dialog = option.closest('dialog')!;
    const available = dialog.clientHeight - dialog.querySelector('header')!.offsetHeight - 8;
    const limit = option.closest('label')!.getBoundingClientRect().top + available;
    const panel = result.current!;
    const target = panel.getBoundingClientRect().bottom <= limit ? panel : panel.firstElementChild!;
    if (target.getBoundingClientRect().bottom <= limit) target.scrollIntoView({ block: 'nearest' });
  }, [id, path]);
  const verdict = evidence(path);
  const single = singleCriterion(path);
  const marks = 'marks' in verdict ? verdict.marks : null;
  const extra = path.extra?.marks;
  const rows = profile(path)!;
  const caseStep = rows.application?.step;
  const { kind, level, strength, gap } = report(path)!;
  const confirmed = strength === 'application' ? cases[caseStep!].strength : strength && strengths[strength];
  const caseQuestion = caseStep && applicationQuestion(caseStep);
  const question = single === 'guided' || single === 'application' ? caseQuestion : single && questions[single];
  const focus = priority(path, rows, gap);
  const limit = limitation(path, gap, reason);
  const { missing, prompt } = guidance(path, rows, focus);
  return <>
    {path.extra?.answer.trim() && <>
      <h3>Esempio e limite</h3>
      <p className="study-advice verify-answer">{path.extra.answer}</p>
      {marks && !extra && <p>{path.extra.copied ? 'Hai incollato o trascinato del testo.' : 'Manca un testo distinto e utilizzabile per l’esempio.'} Puoi ancora controllare i primi due testi.</p>}
    </>}
    {(marks || single) && <>
      {marks && <h3>Controlla tu i due tentativi</h3>}
      <p>Mentat non corregge i testi. Per ogni punto della regola cerca un riscontro nella fonte e nelle tue parole. Se non puoi verificarlo, scegli «Non so».</p>
    </>}
    {question && <Check name={`${id}-self`} question={question} value={path.self} onChange={(value) => send({ type: 'self', value })} />}
    {path.guide !== null && <Check name={`${id}-guide`} question="La traccia ti ha aiutato a risolvere questo caso?"
      value={path.guide} onChange={(value) => send({ type: 'assessGuide', value })} />}
    {marks && (['recall', 'application', 'alone'] as const).map((criterion) =>
      <Check key={criterion} name={`${id}-${criterion}`} question={criterion === 'application' ? caseQuestion! : questions[criterion]}
        value={marks[criterion]} onChange={(value) => send({ type: 'assess', criterion, value })} />)}
    {extra && (['teach', 'edge'] as const).map((criterion) =>
      <Check key={criterion} name={`${id}-${criterion}`} question={questions[criterion]} value={extra[criterion]}
        onChange={(value) => send({ type: 'assessExtra', criterion, value })} />)}
    <section className="verify-report" aria-labelledby={`${id}-report`}>
      <h3 id={`${id}-report`}>Rapporto su {title}</h3>
      <div role="status" ref={result}>
        <p><strong>{states[kind]}{level !== null && ` · ${level}/5`}</strong>{single && path.previous.length > 0 && ' · Ultima risposta'}{kind !== 'unmeasured' && ' · È il tuo giudizio, non è un voto di Mentat.'}</p>
        <p>{confirmed && `${confirmed} `}{limit}{limit && missing && ' '}{missing}</p>
        <p><strong>Prossima prova{isSkill(focus) ? `: ${skillNames[focus]}` : focus === 'guided' ? ': Applicare' : ''}.</strong> {prompt}</p>
      </div>
      <Results rows={rows} path={path} id={id} send={send} />
      {gap !== 'later' && <p><small>{gaps.later}</small></p>}
      <details><summary>Come leggere la scala da 0 a 5</summary>
        <p>La scala descrive il tuo controllo su questa prova. Se i riscontri non bastano per un livello, il numero resta vuoto.</p>
        <ol start={0}>
          <li>Non lo riconosco ancora.</li><li>Lo riconosco tra esempi.</li><li>Seguo il ragionamento.</li>
          <li>Lo applico con una traccia.</li><li>Lo ricordo e lo applico da solo a un caso nuovo.</li>
          <li>Ho anche scritto un esempio per chi inizia e discusso un’eccezione.</li>
        </ol>
      </details>
    </section>
  </>;
}
