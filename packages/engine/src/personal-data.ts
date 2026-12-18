/**
 * Minimization of personal data in the texts a Content copy carries (§16.9). It is a best effort, never declared infallible:
 * it removes email addresses, telephone numbers, links, secret-looking tokens, the identifiers the instance knows and the proper
 * names it recognizes: capitalized words introduced as a name, two or more capitalized words in a row, and any capitalized word
 * inside a sentence. A capitalized word alone inside a sentence stays only when it is exactly a concept title of the project's
 * roadmap or a common technology (I13): a name cue, a sequence of capitalized words and a known identifier still go. In doubt a
 * word goes: a place, a product or a technology the list lacks, written with a capital inside a sentence, is removed too (accepted
 * false positives). A name written in lower case, a name at the start of a sentence without a cue, a name that is also a concept
 * title or a listed technology, or a number written in words are not recognized.
 */
export interface PersonalDataOptions {
  /** Identifiers the instance knows to be personal (username, email address, file names of attachments). */
  readonly knownIdentifiers?: readonly string[];
  /** Concept titles of the project's roadmap, kept where one stands exactly, capitalized and alone, inside a sentence. */
  readonly conceptTitles?: readonly string[];
}

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const LINK = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>"')\]]+/giu;
const SECRET = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
/** A long token mixing letters and digits, as keys and passwords are (a word or a marker of ordinary length is not). */
const LONG_TOKEN = /(?<![\p{L}\p{N}_/+=-])[A-Za-z0-9_+/=-]{32,}(?![\p{L}\p{N}_/+=-])/gu;
const PHONE = /(?<![\p{L}\p{N}.,])(?:\+\d{1,3}[ .-]?)?\(?\d{2,4}\)?(?:[ .-]?\d){5,12}(?![\p{L}\p{N}]|[.,]\d)/gu;
const CAPITALIZED = String.raw`\p{Lu}[\p{Ll}'’]+(?:-\p{Lu}[\p{Ll}'’]+)?`;
const NAME_SEQUENCE = new RegExp(String.raw`(?<![\p{L}\p{N}_])${CAPITALIZED}(?:\s+${CAPITALIZED})+(?![\p{L}\p{N}_])`, 'gu');
/** The cue is matched with either case of its first letter; the name after it must be capitalized. */
const NAME_CUE = new RegExp(
  String.raw`(?<![\p{L}])((?:${['mi chiamo', 'il mio nome è', 'io sono', 'sono', 'chiamami', 'firmato', 'saluti', 'ciao', 'caro', 'cara', 'gentile',
    'my name is', 'i am', "i'm", 'call me', 'regards', 'dear', 'hi'].map((cue) => `[${cue[0]!.toUpperCase()}${cue[0]}]${cue.slice(1)}`).join('|')})[,:]?\s+)(${CAPITALIZED}(?:\s+${CAPITALIZED}){0,2})(?![\p{L}\p{N}_])`,
  'gu',
);
/** A capitalized word inside a sentence (after a word or a comma, never after a full stop or at the start of a line). */
const LONE_NAME = new RegExp(String.raw`(?<=[\p{L}\p{N},;:)\]»"'’]\s+)${CAPITALIZED}(?![\p{L}\p{N}_])`, 'gu');
/** Capitalized words that start a sentence or name a weekday or month, not a person. */
const NOT_A_NAME = new Set([
  'il', 'lo', 'la', 'i', 'gli', 'le', 'un', 'uno', 'una', 'questo', 'questa', 'quello', 'quella', 'per', 'con', 'nel', 'nella', 'in', 'di',
  'da', 'su', 'se', 'ma', 'e', 'o', 'non', 'come', 'quando', 'dove', 'perché', 'poi', 'anche', 'ora', 'oggi', 'ieri', 'domani', 'ecco',
  'the', 'a', 'an', 'this', 'that', 'for', 'with', 'on', 'of', 'and', 'or', 'but', 'if', 'when', 'then', 'now', 'today',
  'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato', 'domenica', 'gennaio', 'febbraio', 'marzo', 'aprile', 'maggio',
  'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre',
]);
/**
 * Common technologies written as one capitalized word, kept alone inside a sentence. Technologies that are also common first names
 * (Ruby, Julia, Ada, Pascal) are left out: in doubt they go.
 */
const COMMON_TECHNOLOGIES = new Set([
  'Python', 'Java', 'Kotlin', 'Swift', 'Rust', 'Go', 'Scala', 'Haskell', 'Perl', 'Lua', 'Dart', 'Elixir', 'Erlang', 'Clojure', 'Fortran',
  'Cobol', 'Prolog', 'Lisp', 'Bash', 'Linux', 'Unix', 'Windows', 'Android', 'Ubuntu', 'Debian', 'Git', 'Docker', 'Kubernetes', 'Postgres',
  'Redis', 'Kafka', 'Excel', 'Node', 'React', 'Angular', 'Vue', 'Svelte', 'Django', 'Flask', 'Rails', 'Spring', 'Laravel', 'Terraform',
  'Ansible', 'Jupyter', 'Pandas', 'Numpy', 'Matlab', 'Arduino', 'Chrome', 'Firefox',
]);

export function minimizePersonalData(text: string, options: PersonalDataOptions = {}): string {
  let result = text;
  const identifiers = [...new Set((options.knownIdentifiers ?? []).map((value) => value.trim()))].filter((value) => value.length >= 3);
  for (const identifier of identifiers.sort((a, b) => b.length - a.length)) {
    const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'giu'), '[identificativo]');
  }
  const conceptTitles = new Set(options.conceptTitles);
  return result
    .replace(EMAIL, '[email]')
    .replace(LINK, '[link]')
    .replace(SECRET, '[segreto]')
    .replace(LONG_TOKEN, (token) => (/\d/.test(token) && /[A-Za-z]/.test(token) ? '[segreto]' : token))
    .replace(PHONE, (match) => {
      const digits = match.replace(/\D/g, '').length;
      // A date, a decimal number or a short count is not a telephone number.
      if (digits < 8 || digits > 15 || /^\d{4}-\d{2}-\d{2}$/.test(match) || /^\d+[.,]\d+$/.test(match)) return match;
      return '[telefono]';
    })
    .replace(NAME_CUE, (_match, cue: string) => `${cue}[nome]`)
    .replace(NAME_SEQUENCE, (match) => {
      const words = match.split(/\s+/);
      // A sentence that starts with an article or a common word keeps it: only the words after it may form a name.
      if (NOT_A_NAME.has(words[0]!.toLowerCase())) {
        const rest = words.slice(1);
        return rest.length >= 2 && rest.every((word) => !NOT_A_NAME.has(word.toLowerCase())) ? `${words[0]} [nome]` : match;
      }
      return words.some((word) => NOT_A_NAME.has(word.toLowerCase())) ? match : '[nome]';
    })
    .replace(LONE_NAME, (word) => (NOT_A_NAME.has(word.toLowerCase()) || COMMON_TECHNOLOGIES.has(word) || conceptTitles.has(word) ? word : '[nome]'));
}

/** Every string of a JSON value minimized; keys and other values are kept. */
export function minimizePersonalDataIn(value: unknown, options: PersonalDataOptions = {}): unknown {
  if (typeof value === 'string') return minimizePersonalData(value, options);
  if (Array.isArray(value)) return value.map((entry) => minimizePersonalDataIn(entry, options));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, minimizePersonalDataIn(entry, options)]));
  }
  return value;
}
