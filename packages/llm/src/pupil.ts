import { Type, type Static } from '@sinclair/typebox';

const closed = { additionalProperties: false } as const;
const line = 'su una riga, senza spazi ai bordi né punti interrogativi, massimo 160 caratteri';
const field = (description: string) => Type.String({ minLength: 1, maxLength: 160, description: `${description} ${line}.` });
const quote = field('Un frammento letterale e continuo della regola in text,');
const example = field('La situazione da esaminare, descritta con parole tue, senza domande o soluzioni,');
const amount = Type.Number({ minimum: -99999, maximum: 99999, description: 'Al massimo due decimali.' });
const forms = {
  regola: Type.Object({ kind: Type.Literal('regola') }, closed),
  dato: Type.Object({ kind: Type.Literal('dato'), quote }, closed),
  applica: Type.Object({
    kind: Type.Literal('applica'), quote, example,
    consequence: field('Ciò che la regola farebbe prevedere per il caso, al condizionale,'),
  }, closed),
  calcolo: Type.Object({
    kind: Type.Literal('calcolo'), quote, example,
    left: amount, operation: Type.Union([Type.Literal('+'), Type.Literal('-'), Type.Literal('*'), Type.Literal('/')]), right: amount,
    unit: Type.String({ maxLength: 24, description: 'Una breve unità di misura, senza numeri o formule. Vuota per numeri puri.' }),
    relation: Type.Union([Type.Literal('massimo'), Type.Literal('minimo'), Type.Literal('valore')]),
    comparison: Type.Union([Type.Null(), Type.Object({
      value: amount,
      reference: Type.Union([Type.Null(), field('Il frammento letterale di text che contiene per intero value,')]),
    }, closed)]),
  }, closed),
};

export const pupilForms = [forms.regola, forms.dato, forms.applica, forms.calcolo] as const;
export type PupilMove = Static<(typeof pupilForms)[number]>;
type Kind = PupilMove['kind'];
type Calcolo = Extract<PupilMove, { kind: 'calcolo' }>;

const problems = {
  quote: `quote copia alla lettera un frammento continuo di text, ${line}.`,
  field: `example e consequence sono testi brevi, ${line}, senza caratteri di controllo.`,
  example: 'example descrive gli ingressi del caso, senza ripetere la regola o il risultato. Senza riscontro usa un caso nuovo.',
  consequence: 'consequence indica una conseguenza distinta da example.',
  unit: 'unit è una breve unità di misura, senza numeri o formule, oppure una stringa vuota.',
  number: 'left, right e comparison.value hanno al massimo due decimali e valore assoluto fino a 99999.',
  division: 'Con / il divisore right non è zero e il quoziente è esatto entro quattro decimali.',
  reference: `comparison.reference copia da text un frammento che contiene per intero il numero comparison.value, segno compreso, ${line}.`,
} as const;
export const pupilProblems: readonly string[] = Object.freeze(Object.values(problems));

const short = /^(?=.*[\p{L}\p{N}])[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}?？¿]{1,160}$/u;
const unitShape = /^(?:[\p{L}\p{Sc}%‰°][\p{L}\p{M}\p{Sc}%‰°·²³/ ]{0,23})?$/u;
const clean = (value: string, shape: RegExp) => value.isWellFormed() && value === value.trim() && shape.test(value);
const plain = (value: string) => value.replace(/[\p{So}\p{Sk}\p{Variation_Selector}]/gu, '')
  .normalize('NFKC').toLocaleLowerCase('it').replace(/\p{Dash}(?=\d)/gu, '−').replace(/[\s\p{P}]+/gu, ' ').trim();
const ended = /[.!…]$/u;
const sentence = (value: string) => ended.test(value) ? value : `${value}.`;
const citation = (value: string) => `«${value}»${ended.test(value) ? '' : '.'}`;

const quoteProblem = (fragment: string, text: string) => clean(fragment, short) && text.includes(fragment) ? undefined : problems.quote;
function exampleProblem(value: string, text: string) {
  if (!clean(value, short)) return problems.field;
  return plain(text).includes(plain(value)) ? problems.example : undefined;
}

function exactCents(value: number): bigint | undefined {
  if (!Number.isFinite(value) || Math.abs(value) > 99999) return undefined;
  const scaled = Math.round(value * 100);
  return scaled / 100 === value ? BigInt(scaled) : undefined;
}

const operations = {
  '+': { sign: '+', tenThousandths: (a: bigint, b: bigint) => (a + b) * 100n },
  '-': { sign: '-', tenThousandths: (a: bigint, b: bigint) => (a - b) * 100n },
  '*': { sign: '×', tenThousandths: (a: bigint, b: bigint) => a * b },
  '/': { sign: '÷', tenThousandths: (a: bigint, b: bigint) => b !== 0n && a * 10_000n % b === 0n ? a * 10_000n / b : undefined },
} satisfies Record<Calcolo['operation'], { sign: string; tenThousandths: (a: bigint, b: bigint) => bigint | undefined }>;

const relations = {
  massimo: {
    label: 'il massimo previsto', excess: (value: bigint, limit: bigint) => value - limit,
    verb: ['supera di', 'supererebbe di'], target: 'il massimo previsto', fits: ['rientra nel massimo previsto', 'rientrerebbe nel massimo previsto'],
  },
  minimo: {
    label: 'il minimo previsto', excess: (value: bigint, limit: bigint) => limit - value,
    verb: ['è inferiore di', 'sarebbe inferiore di'], target: 'al minimo previsto', fits: ['rispetta il minimo previsto', 'rispetterebbe il minimo previsto'],
  },
  valore: {
    label: 'il valore previsto', excess: (value: bigint, target: bigint) => value < target ? target - value : value - target,
    verb: ['si discosta di', 'si discosterebbe di'], target: 'dal valore previsto', fits: ['coincide con la previsione', 'coinciderebbe con la previsione'],
  },
} as const satisfies Record<Calcolo['relation'], {
  label: string; excess: (value: bigint, prediction: bigint) => bigint; verb: readonly [string, string]; target: string; fits: readonly [string, string];
}>;

function decimal(tenThousandths: bigint) {
  const size = tenThousandths < 0n ? -tenThousandths : tenThousandths;
  const fraction = (size % 10_000n).toString().padStart(4, '0').replace(/0+$/u, '');
  return `${tenThousandths < 0n ? '-' : ''}${size / 10_000n}${fraction ? `,${fraction}` : ''}`;
}

// Match the sign and any intervening currency symbol as part of the number, even if the quote starts at the digits.
const numberToken = /(?:(?<![\p{L}\p{N}_.,+\p{Dash}])(?:[\p{Dash}+][\p{Zs}\t]*(?:\p{Sc}[\p{Zs}\t]*)?)?|(?<=\d\p{Dash}))\d+(?:(?:[.,:/’']|\p{Zs}+)\d+)*(?:[eE][\p{Dash}+]?\d+)?/gu;
function tokenCents(token: string) {
  const parsed = /^([-−+]?|–(?=\d))\p{Zs}*(?:\p{Sc}\p{Zs}*)?(\d+|[1-9]\d{0,2}(?:\p{Zs}\d{3})+)(?:[.,](\d+))?$/u.exec(token);
  if (!parsed) return undefined;
  const whole = parsed[2]!;
  const fraction = parsed[3] ?? '';
  const ambiguousThousands = whole !== '0' && whole.length <= 3 && fraction.length === 3;
  if (ambiguousThousands || /[1-9]/u.test(fraction.slice(2))) return undefined;
  const size = BigInt(whole.replace(/\p{Zs}/gu, '') + fraction.slice(0, 2).padEnd(2, '0'));
  return parsed[1] && parsed[1] !== '+' ? -size : size;
}

function citesWholeNumber(text: string, reference: string, hundredths: bigint) {
  let start = text.indexOf(reference);
  for (const match of text.matchAll(numberToken)) {
    while (start >= 0 && start + reference.length < match.index + match[0].length) start = text.indexOf(reference, start + 1);
    if (start < 0) return false;
    if (start <= match.index && tokenCents(match[0]) === hundredths) return true;
  }
  return false;
}

function namesOperand(example: string, left: bigint, right: bigint) {
  for (const [token] of example.matchAll(numberToken)) {
    const value = tokenCents(token);
    if (value === left || value === right) return true;
  }
  return false;
}

function calcoloProblem(move: Calcolo, text: string) {
  const reference = move.comparison?.reference;
  const problem = quoteProblem(move.quote, text) ?? exampleProblem(move.example, reference == null ? text : move.quote)
    ?? (clean(move.unit, unitShape) ? undefined : problems.unit);
  if (problem) return problem;
  const left = exactCents(move.left);
  const right = exactCents(move.right);
  const value = move.comparison && exactCents(move.comparison.value);
  if (left === undefined || right === undefined || value === undefined) return problems.number;
  if (operations[move.operation].tenThousandths(left, right) === undefined) return problems.division;
  if (value === null || reference == null) return undefined;
  if (!clean(reference, short) || !citesWholeNumber(text, reference, value)) return problems.reference;
  const example = plain(move.example);
  if (example === plain(reference)) return problems.example;
  if (plain(text).includes(example) && !namesOperand(move.example, left, right)) return problems.example;
  return undefined;
}

function calcoloMessage(move: Calcolo) {
  const { operation, relation, comparison } = move;
  const unit = (tenThousandths: bigint) => `${decimal(tenThousandths)}${move.unit ? ` ${move.unit}` : ''}`;
  const left = exactCents(move.left)!;
  const right = exactCents(move.right)!;
  const result = operations[operation].tenThousandths(left, right)!;
  const shownRight = right < 0n ? `(${decimal(right * 100n)})` : decimal(right * 100n);
  const { label, excess, verb, target, fits } = relations[relation];
  const reference = comparison?.reference;
  const hypothetical = reference == null;
  const lines = [
    `Applico la regola ${citation(move.quote)}`,
    `Caso${hypothetical ? ' ipotetico' : ''}: ${sentence(move.example)}`,
    `Calcolo ${label}: ${decimal(left * 100n)} ${operations[operation].sign} ${shownRight} = ${unit(result)}.`,
  ];
  if (comparison === null) return lines.join('\n');
  const value = exactCents(comparison.value)! * 100n;
  const gap = excess(value, result);
  if (!hypothetical) lines.push(`Nel tuo testo: ${citation(reference)}`);
  const start = hypothetical ? `Se il valore fosse ${unit(value)},` : `Il valore di ${unit(value)}`;
  const mood = hypothetical ? 1 : 0;
  lines.push(gap > 0n
    ? `${start} ${verb[mood]} ${unit(gap)} ${target}. Come si concilia questo caso con la regola?`
    : `${start} ${fits[mood]}.`);
  return lines.join('\n');
}

type Entry<M> = { guide: string; problem(move: M, text: string): string | undefined; message(move: M): string };
const moves: { readonly [K in Kind]: Entry<Extract<PupilMove, { kind: K }>> } = {
  regola: {
    guide: 'Nel testo non c’è una regola operativa da applicare a un caso nuovo. Non proporne una tu. Se non sai che cosa chiedere, usa questa mossa.',
    problem: () => undefined,
    message: () => 'Quale regola devo seguire in un caso nuovo?',
  },
  dato: {
    guide: 'C’è una regola, ma un suo parametro o una sua condizione è incerto, per esempio una soglia non detta. Copia in quote solo quel frammento. Non inventare il valore mancante.',
    problem: (move, text) => quoteProblem(move.quote, text),
    message: (move) => `Per applicare «${move.quote}» mi manca un dato. Quale valore o condizione devo usare?`,
  },
  applica: {
    guide: 'Solo se la previsione non si può ottenere con una delle quattro operazioni, per esempio per una decisione qualitativa. Copia la regola in quote, inventa in'
      + ' example il caso nuovo e scrivi in consequence che cosa la regola prevede per quel caso.'
      + ' Niente voti, verdetti, domande, osservazioni inventate o cause.',
    problem: (move, text) => quoteProblem(move.quote, text) ?? exampleProblem(move.example, text)
      ?? (!clean(move.consequence, short) ? problems.field : plain(move.example).includes(plain(move.consequence)) ? problems.consequence : undefined),
    message: (move) => [
      `Applico la regola ${citation(move.quote)}`,
      `Caso ipotetico: ${sentence(move.example)}`,
      `Secondo la regola, mi aspetto questo: ${sentence(move.consequence)}`,
    ].join('\n'),
  },
  calcolo: {
    guide: 'Una regola numerica richiede calcolo anche se devi scegliere tu i dati del caso. In quote copia la regola operativa. In example descrivi gli ingressi senza'
      + ' domande. Usa left, operation, right per ricavare il limite o la previsione. In relation usa massimo per un tetto, minimo per una soglia inferiore, valore'
      + ' solo per una quantità esatta. Se text dà il risultato effettivo, mettilo in comparison.value, mai negli operandi. Copia in reference il frammento che lo'
      + ' riporta. Confronta solo la stessa grandezza, con la stessa unità. Senza riscontro usa comparison null. Per un confronto esplicitamente ipotetico usa'
      + ' reference null. Non inventare una smentita. Mentat calcola il risultato e lo scarto.',
    problem: calcoloProblem,
    message: calcoloMessage,
  },
};

export const pupilGuide = 'allievo: applica la regola insegnata dalla persona. Cerca prima in text un caso con un risultato riportato. Se c’è, quel caso ha la precedenza: usa proprio'
  + ' i suoi dati e confronta la previsione con il risultato riportato. Non sostituirlo con un altro caso. Solo se manca un riscontro confrontabile, inventa un'
  + ' caso che distingua due letture della regola. Leggi text fino all’ultima frase: una rettifica sostituisce la regola ritirata.'
  + ' Solo text può contenere la regola o un riscontro. Il titolo non è una spiegazione. Copia quote e reference alla lettera, senza i punti interrogativi.'
  + ' Distingui i dati variabili di un esempio dai parametri che solo la persona può precisare.'
  + ' Scegli una sola mossa in presentation.kind. Mentat scrive il messaggio.\n'
  + Object.entries(moves).map(([kind, move]) => `${kind}: ${move.guide}`).join('\n');

export const pupilFormat = 'Per allievo presentation ha una sola di queste forme, con tutte le proprietà indicate: {kind "regola"}; {kind "dato", quote};'
  + ' {kind "applica", quote, example, consequence}; {kind "calcolo", quote, example, left, operation fra + - * /, right, unit, relation fra massimo minimo valore,'
  + ' comparison null oppure {value, reference testo o null}}. Ogni testo sta su una riga, senza spazi ai bordi né punti interrogativi.'
  + ' I numeri hanno al massimo due decimali e valore assoluto fino a 99999. Con / il divisore non è zero e il quoziente è esatto entro quattro decimali.';

export function pupilProblem(move: PupilMove, text: string): string | undefined {
  return (moves[move.kind] as Entry<PupilMove>).problem(move, text);
}

export function pupilMessage(move: PupilMove): string {
  return (moves[move.kind] as Entry<PupilMove>).message(move);
}
