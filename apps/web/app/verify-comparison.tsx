import { useLayoutEffect, useRef, type Dispatch } from 'react';
import { evidence, type Verdict } from './verify-evidence';
import type { Case, Path, PathEvent, Step } from './verify-path';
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
  teach: 'Hai spiegato la regola con un esempio.',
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

function uncertainty(path: Comparison, gap: Report['gap'], reason?: string) {
  if (gap === 'retry') return reason ?? 'Non c’è una risposta da controllare.';
  if (gap === 'later') return gaps.later;
  const { review, extra, self } = path;
  const marks = review && typeof review === 'object' ? review : null;
  if (gap === 'source') return marks ? gaps.source : 'Manca un esito del confronto con la fonte.';
  if (gap === 'recognize' || gap === 'explain' || gap === 'guided') return missed[gap];
  if (gap === 'alone' && !marks) return 'Resta da provare un caso nuovo senza aiuti.';
  const value = gap === 'teach' || gap === 'edge' ? extra?.marks?.[gap] ?? self
    : gap === 'follow' ? self : marks?.[gap] ?? self;
  return value === 'no' ? missed[gap] : gaps[gap];
}

function guidance(path: Comparison, rows: Profile, gap: Report['gap'], reason?: string) {
  if (gap === 'retry' && Object.keys(path.earlier).length > 0) return {
    missing: 'L’ultima risposta non contiene un testo da controllare.',
    prompt: 'In «Risposte precedenti» puoi confrontare le altre risposte con la fonte.',
  };
  const { application } = rows;
  if (application?.value === 'yes' && rows.explain?.value === 'no'
    && (path.current.step === application.step || path.current.step === 'explain')) {
    return { missing: 'Il confronto non conferma la spiegazione.', prompt: cases[application.step].why };
  }
  let prompt: string;
  if (gap === 'application' || gap === 'guided') {
    prompt = application ? `Riprendi lo stesso caso. ${cases[application.step].next}` : 'Prova la regola in un caso nuovo. Quale dato cambia la scelta?';
  } else if (gap === 'retry' && path.entry === 'unavailable') {
    prompt = 'Quando potrai usare la memoria della scheda, riprova senza aiuti.';
  } else {
    prompt = next[gap];
  }
  if (gap === 'recall' || gap === 'application' || gap === 'teach') {
    const prior = rows[gap];
    if (!prior || !path.earlier[prior.step]) return { missing: uncertainty(path, gap, reason), prompt };
    if (prior.value === 'no') return { missing: missed[gap], prompt };
    if (prior.value === 'unknown') return {
      missing: gaps[gap],
      prompt: 'In «Risposte precedenti» confronta quella risposta con la fonte.',
    };
    return {
      missing: 'Manca una prova con richiamo e caso nuovo senza aiuti.',
      prompt: 'Scrivi la regola a memoria e prova anche un caso nuovo, senza consultare la fonte.',
    };
  }
  return { missing: uncertainty(path, gap, reason), prompt };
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

const skills = [
  ['recognize', 'Riconoscere'], ['recall', 'Ricordare'], ['explain', 'Spiegare'],
  ['application', 'Applicare'], ['teach', 'Insegnare'],
] as const satisfies readonly [Skill, string][];

function Results({ rows, id }: { rows: Profile; id: string }) {
  return <div role="group" aria-labelledby={`${id}-results`}>
    <h3 id={`${id}-results`}>I tuoi riscontri</h3>
    <dl>{skills.map(([key, title]) => {
      const row = rows[key];
      return <div key={key}>
        <dt>{title}</dt>
        <dd>{row
          ? <>{answers[row.value]}{row.guided && (key === 'recognize' ? ', tra opzioni' : ', dopo la traccia')}</>
          : <span className="visually-hidden">Nessuna prova valutabile</span>}</dd>
      </div>;
    })}</dl>
    <p><small>Una riga vuota indica che manca una prova valutabile. «Non so» indica un controllo in sospeso.</small></p>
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
  const { missing, prompt } = guidance(path, rows, gap, reason);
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
        <p>{confirmed && `${confirmed} `}{missing}</p>
        <p><strong>Prossima prova.</strong> {prompt}</p>
      </div>
      <Results rows={rows} id={id} />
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
