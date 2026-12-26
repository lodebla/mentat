import { useLayoutEffect, useRef, type Dispatch } from 'react';
import { evidence, type Verdict } from './verify-evidence';
import type { Case, Path, PathEvent } from './verify-path';
import { report, singleCriterion } from './verify-report';

type Comparison = Extract<Path, { phase: 'compare' }>;
const cases: Record<Case, { task: string; strength: string; next: string }> = {
  apply: {
    task: 'indicare quale requisito controllare con metà delle risorse',
    strength: 'Hai indicato il requisito che guida la scelta del metodo.',
    next: 'Con metà delle risorse, quale requisito ti farebbe scartare uno dei metodi?',
  },
  audit: {
    task: 'prevedere cosa cambia da una prova a dieci e indicare un dato che ti smentirebbe',
    strength: 'Hai formulato una previsione e indicato un dato che potrebbe smentirla.',
    next: 'Cosa prevedi passando da una prova a dieci in parallelo? Quale dato ti smentirebbe?',
  },
  handover: {
    task: 'dire cosa deve restare vero dopo aver invertito i passaggi e come controllarlo senza rifare il lavoro',
    strength: 'Hai indicato la relazione da preservare e come controllarla.',
    next: 'Dopo lo scambio dei passaggi, quale relazione deve ancora valere? Come la controlleresti senza rifare il lavoro?',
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
  recognize: 'Non riconosci ancora il concetto tra gli esempi.',
  follow: 'Il passaggio che hai descritto non coincide con la fonte.',
  explain: 'Il confronto non conferma la distinzione tra i concetti o il motivo che hai dato.',
  guided: 'Il tuo controllo non conferma che la traccia ti abbia aiutato a risolvere il caso.',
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

function uncertainty(path: Comparison, gap: NonNullable<ReturnType<typeof report>>['gap'], reason?: string) {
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

const choices = [['yes', 'Sì'], ['no', 'No'], ['unknown', 'Non so']] as const;
function Check({ name, question, value, onChange }: {
  name: string; question: string; value: Verdict; onChange(value: Verdict): void;
}) {
  return <fieldset>
    <legend>{question}</legend>
    <div className="teach-roles verify-judgment">{choices.map(([choice, label]) => <label key={choice}>
      <input type="radio" name={name} checked={value === choice} onChange={() => onChange(choice)} />{label}</label>)}</div>
  </fieldset>;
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
  const step = path.current.step === 'recall' ? path.pairedWith?.step : path.current.step;
  const situation = step === 'apply' || step === 'audit' || step === 'handover' ? cases[step] : undefined;
  const { kind, level, strength, gap } = report(path)!;
  const confirmed = strength === 'application' ? situation!.strength : strength && strengths[strength];
  const caseQuestion = situation && `Hai applicato la regola per ${situation.task}?`;
  const question = single === 'guided' ? `La traccia ti ha aiutato ad applicare la regola per ${situation!.task}?`
    : single === 'application' ? caseQuestion : single && questions[single];
  const missing = uncertainty(path, gap, reason);
  const prompt = gap === 'application' || gap === 'guided'
    ? situation ? `Riprendi lo stesso caso. ${situation.next}` : 'Prova la regola in un caso nuovo. Quale dato cambia la scelta?'
    : gap === 'retry' && path.entry === 'unavailable'
      ? 'Quando potrai usare la memoria della scheda, riprova senza aiuti.'
      : next[gap];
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
    {marks && (['recall', 'application', 'alone'] as const).map((criterion) =>
      <Check key={criterion} name={`${id}-${criterion}`} question={criterion === 'application' ? caseQuestion! : questions[criterion]}
        value={marks[criterion]} onChange={(value) => send({ type: 'assess', criterion, value })} />)}
    {extra && (['teach', 'edge'] as const).map((criterion) =>
      <Check key={criterion} name={`${id}-${criterion}`} question={questions[criterion]} value={extra[criterion]}
        onChange={(value) => send({ type: 'assessExtra', criterion, value })} />)}
    <section className="verify-report" aria-labelledby={`${id}-report`}>
      <h3 id={`${id}-report`}>Rapporto su {title}</h3>
      <div role="status" ref={result}>
        <p><strong>{states[kind]}{level !== null && ` · ${level}/5`}</strong>{kind !== 'unmeasured' && ' · È il tuo giudizio, non è un voto di Mentat.'}</p>
        <p>{confirmed && `${confirmed} `}{missing}</p>
        <p><strong>Prossima prova.</strong> {prompt}</p>
      </div>
      <details><summary>Come leggere la scala da 0 a 5</summary>
        <p>La scala descrive il tuo controllo su questa prova. Se i riscontri non bastano per un livello, il numero resta vuoto.</p>
        <ol start={0}>
          <li>Non lo riconosco ancora.</li><li>Lo riconosco tra esempi.</li><li>Seguo il ragionamento.</li>
          <li>Lo applico con una traccia.</li><li>Lo ricordo e lo applico da solo a un caso nuovo.</li>
          <li>So anche insegnarlo con un esempio e affrontare un’eccezione.</li>
        </ol>
      </details>
    </section>
  </>;
}
