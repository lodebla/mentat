import type { WebResource } from '@mentat/contract';

/**
 * Ranking policy for SearXNG results: pure and deterministic, no network. Snippets are read only as ranking signals and never
 * copied into a resource; titles, URLs and metadata are sanitised and anything malformed or unsafe is dropped.
 */

export type WebSearchLevel = 'introductory' | 'advanced';
export type WebContentType = WebResource['contentType'];

export type RankingInput = {
  readonly query: string;
  readonly learningTarget: string;
  readonly level: WebSearchLevel;
  readonly type: WebContentType | 'any';
  readonly language: string;
  readonly recent: boolean;
  readonly now: Date;
  /** Host of the search provider: its own pages are never results. */
  readonly providerHost: string;
};

export type RankedCandidate = {
  readonly url: string;
  readonly title: string;
  readonly contentType: WebContentType;
  readonly source: string;
  readonly reasonForSelection: string;
  readonly estimatedDuration: number | null;
  readonly language: string | null;
  readonly score: number;
};

export const MAX_CANDIDATES = 20;
const MAX_TITLE = 256;
const MAX_RAW_TEXT = 2_000;
const MAX_URL = 2_048;
const DAY_MS = 86_400_000;

const STOPWORDS = new Set([
  'il', 'lo', 'la', 'le', 'gli', 'un', 'una', 'uno', 'di', 'da', 'del', 'della', 'dei', 'delle', 'degli', 'dello', 'nel', 'nella', 'nei',
  'con', 'per', 'tra', 'fra', 'che', 'come', 'cosa', 'sono', 'alla', 'alle', 'allo', 'agli', 'sul', 'sulla', 'non', 'piu', 'anche',
  'the', 'and', 'for', 'with', 'from', 'what', 'how', 'into', 'about', 'are', 'its', 'des', 'les', 'und', 'der', 'die', 'das', 'los',
  'capire', 'sapere', 'saper', 'imparare',
]);

const INTRO_WORDS = ['introduzion', 'introduttiv', 'intro', 'base', 'basi', 'principiant', 'semplice', 'spiegat', 'primi pass', 'beginner', 'basics', 'introduction', 'explained', 'for dummies', 'getting started', 'eli5'];
const ADVANCED_WORDS = ['avanzat', 'approfondiment', 'advanced', 'in depth', 'in-depth', 'deep dive', 'rigoros', 'dimostrazion', 'proof', 'graduate', 'specialist'];
const EXAMPLE_WORDS = ['esempi', 'esempio', 'esercizi', 'esercizio', 'example', 'examples', 'exercise', 'worked', 'step by step', 'passo passo'];
const INSTRUCTION_PATTERNS = [
  /ignor\w*\s+(?:all\w*\s+|the\s+|le\s+|tutte\s+)?(?:previous|prior|above|precedenti|istruzion|instruction)/i,
  /(?:system|developer)\s+(?:prompt|message)/i, /\b(?:you are|sei)\s+(?:now\s+)?(?:an?\s+|un\s+|una\s+)?(?:ai|assistant|assistente|chatgpt|claude)\b/i,
  /<\s*\/?\s*(?:script|iframe|object|embed|style|svg|form|meta|link)\b/i, /\b(?:javascript|vbscript|data)\s*:/i,
];

const TRUSTED_HOSTS = [
  'wikipedia.org', 'wikibooks.org', 'treccani.it', 'britannica.com', 'khanacademy.org', 'ocw.mit.edu', 'mit.edu', 'phet.colorado.edu',
  'developer.mozilla.org', 'docs.python.org', 'w3.org', 'arxiv.org', 'nature.com', 'nih.gov', 'coursera.org', 'edx.org',
  'openstax.org', 'youmath.it', 'geogebra.org', 'wolfram.com', 'mathworld.wolfram.com', 'stanford.edu', 'cambridge.org',
];
const VIDEO_HOSTS = ['youtube.com', 'youtu.be', 'vimeo.com', 'raiplay.it', 'dailymotion.com', 'ted.com'];
const PAPER_HOSTS = ['arxiv.org', 'doi.org', 'pubmed.ncbi.nlm.nih.gov', 'pmc.ncbi.nlm.nih.gov', 'semanticscholar.org', 'springer.com', 'link.springer.com', 'sciencedirect.com', 'jstor.org', 'researchgate.net', 'escholarship.org', 'frontiersin.org'];
const COURSE_HOSTS = ['coursera.org', 'edx.org', 'khanacademy.org', 'ocw.mit.edu', 'udemy.com', 'federica.eu', 'openstax.org'];
const SIMULATION_HOSTS = ['phet.colorado.edu', 'geogebra.org', 'falstad.com'];
const SHORTENER_HOSTS = ['bit.ly', 't.co', 'tinyurl.com', 'goo.gl', 'ow.ly', 'is.gd', 'buff.ly', 'rebrand.ly', 'cutt.ly', 'shorturl.at'];
const BLOCKED_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'arpa', 'onion', 'test', 'example', 'invalid', 'i2p'];
const SECRET_PARAM = /^(?:.*token.*|.*secret.*|.*passw.*|.*session.*|.*auth.*|key|api_?key|apikey|sig|signature|code|access_key|jwt|sid)$/i;
const TRACKING_PARAM = /^(?:utm_.*|fbclid|gclid|mc_cid|mc_eid|ref|ref_src|igshid|si)$/i;

const TYPE_LABELS: Record<WebContentType, string> = {
  video: 'un video', article: 'un articolo', guide: 'una guida', documentation: 'una pagina di documentazione', diagram: 'un diagramma',
  simulation: 'una simulazione', demo: 'una dimostrazione interattiva', paper: 'un articolo scientifico', course: 'un corso',
};

// ---------------------------------------------------------------------------------------------------------------------------------
// Text helpers

/** Lower case, no diacritics: «Perché» and «perche» match. */
function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();
}

function terms(text: string): string[] {
  return fold(text).split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 3 && !STOPWORDS.has(word));
}

/** Light stemming: words of five letters or more match on their first five, so «derivata» matches «derivate». */
function stem(word: string): string {
  return word.length >= 6 ? word.slice(0, 5) : word;
}

function hasAny(text: string, words: readonly string[]): boolean {
  return words.some((word) => text.includes(word));
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (match, entity: string) => {
    if (entity.startsWith('#')) {
      const code = entity[1] === 'x' || entity[1] === 'X' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Plain text: tags removed, entities decoded, controls, bidi and zero-width characters dropped, spaces collapsed. */
export function plainText(raw: unknown, max: number = MAX_RAW_TEXT): string | null {
  if (typeof raw !== 'string') return null;
  const decoded = decodeEntities(raw.slice(0, MAX_RAW_TEXT * 2).replace(/<[^>]{0,500}>/g, ' '));
  return decoded
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function truncate(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join('').trimEnd()}…`;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// URLs

function hostIs(host: string, domains: readonly string[]): boolean {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** Host names a result may point to: public DNS names only, never IP literals, local suffixes, shorteners or the provider itself. */
export function safeResultHost(hostname: string, providerHost: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host.length === 0 || host.length > 253 || !host.includes('.')) return false;
  if (host.startsWith('[') || /^[\d.]+$/.test(host) || /^0x/i.test(host)) return false;
  if (!/^[a-z0-9.-]+$/.test(host) || host.split('.').some((label) => label === '' || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) return false;
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (BLOCKED_SUFFIXES.includes(tld) || !/^(?:[a-z]{2,24}|xn--[a-z0-9-]{1,59})$/.test(tld)) return false;
  if (hostIs(host, SHORTENER_HOSTS)) return false;
  return host !== providerHost && !host.endsWith(`.${providerHost}`);
}

/** Canonical https URL: lower-case host, no credentials or ports, no fragment, tracking parameters removed; null when unsafe. */
export function canonicalUrl(raw: unknown, providerHost: string): URL | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL || /[\s\p{Cc}\p{Cf}]/u.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null;
  url.hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!safeResultHost(url.hostname, providerHost)) return null;
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) {
    if (SECRET_PARAM.test(name)) return null;
    if (TRACKING_PARAM.test(name)) url.searchParams.delete(name);
  }
  url.search = url.searchParams.size === 0 ? '' : `?${url.searchParams.toString()}`;
  return url.href.length <= MAX_URL ? url : null;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Metadata

/** Seconds from a SearXNG `length` («1:02:03», «12:34») or a number of seconds; null when absent or implausible. */
export function durationSeconds(raw: unknown): number | null {
  let seconds: number | null = null;
  if (typeof raw === 'number' && Number.isFinite(raw)) seconds = Math.round(raw);
  else if (typeof raw === 'string' && /^\d{1,3}(?::[0-5]\d){1,2}$/.test(raw.trim())) {
    seconds = raw.trim().split(':').reduce((total, part) => total * 60 + Number(part), 0);
  }
  return seconds !== null && seconds > 0 && seconds <= DAY_MS / 1000 ? seconds : null;
}

/** ISO 639-1 code declared by the result, or null: the language is never guessed. */
function resultLanguage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = /^([a-z]{2})(?:[-_][a-z]{2})?$/i.exec(raw.trim());
  return match ? match[1]!.toLowerCase() : null;
}

function publishedAt(raw: unknown, now: Date): Date | null {
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const date = new Date(raw);
  const time = date.getTime();
  return Number.isNaN(time) || time > now.getTime() + DAY_MS || date.getUTCFullYear() < 1990 ? null : date;
}

function detectType(url: URL, title: string, category: string, template: string): WebContentType {
  const host = url.hostname;
  const path = fold(url.pathname);
  const text = fold(title);
  if (category === 'videos' || template.startsWith('videos') || hostIs(host, VIDEO_HOSTS)) return 'video';
  if (hostIs(host, SIMULATION_HOSTS) || hasAny(text, ['simulazione', 'simulation', 'simulatore', 'simulator'])) return 'simulation';
  if (hostIs(host, PAPER_HOSTS) || category === 'science' || template.startsWith('paper')) return 'paper';
  if (hostIs(host, COURSE_HOSTS) || /\/(?:course|courses|corso|corsi)(?:\/|$)/.test(path) || /\b(?:corso|course|mooc)\b/.test(text)) return 'course';
  if (host.startsWith('docs.') || host.endsWith('.readthedocs.io') || host === 'developer.mozilla.org' || /\/(?:docs|documentation|reference|api)(?:\/|$)/.test(path)
    || /\b(?:documentazione|documentation|reference)\b/.test(text)) return 'documentation';
  if (/\b(?:diagramma|diagram|schema|infografica|infographic)\b/.test(text)) return 'diagram';
  if (/\/(?:demo|playground)(?:\/|$)/.test(path) || /\b(?:demo|playground|interattiv\w*|interactive)\b/.test(text)) return 'demo';
  if (/\b(?:guida|guide|tutorial|how to|come fare|manuale|handbook)\b/.test(text)) return 'guide';
  return 'article';
}

function joinItalian(parts: readonly string[]): string {
  return parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} e ${parts.at(-1)!}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Ranking

function scoreResult(raw: unknown, position: number, input: RankingInput, queryWords: readonly { word: string; key: string }[], targetKeys: ReadonlySet<string>): RankedCandidate | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const url = canonicalUrl(record.url, input.providerHost);
  if (!url) return null;
  if (typeof record.title === 'string' && INSTRUCTION_PATTERNS.some((pattern) => pattern.test(record.title as string))) return null;
  const titleText = plainText(record.title);
  const snippet = plainText(record.content) ?? '';
  if (!titleText || titleText.length < 3 || !/\p{L}/u.test(titleText)) return null;
  if (INSTRUCTION_PATTERNS.some((pattern) => pattern.test(titleText) || pattern.test(snippet))
    || (typeof record.content === 'string' && INSTRUCTION_PATTERNS.some((pattern) => pattern.test(record.content as string)))) return null;
  const title = truncate(titleText, MAX_TITLE);

  const titleKeys = new Set(terms(titleText).map(stem));
  const bodyKeys = new Set([...titleKeys, ...terms(snippet).map(stem), ...terms(decodeURIComponentSafe(url.pathname)).map(stem)]);
  const matched = queryWords.filter(({ key }) => bodyKeys.has(key));
  const inTitle = queryWords.filter(({ key }) => titleKeys.has(key));
  // Unrelated: fewer than half of the query terms anywhere, or none in the title.
  if (inTitle.length === 0 || matched.length < Math.ceil(queryWords.length / 2)) return null;
  const targetHits = [...targetKeys].filter((key) => bodyKeys.has(key)).length;

  const category = typeof record.category === 'string' ? record.category.toLowerCase() : '';
  const template = typeof record.template === 'string' ? record.template.toLowerCase() : '';
  const contentType = detectType(url, titleText, category, template);
  if (input.type !== 'any' && contentType !== input.type) return null;

  const language = resultLanguage(record.language);
  const estimatedDuration = durationSeconds(record.length ?? record.duration);
  const published = publishedAt(record.publishedDate ?? record.pubdate, input.now);
  const ageDays = published ? (input.now.getTime() - published.getTime()) / DAY_MS : null;
  if (input.recent && ageDays !== null && ageDays > 3 * 365) return null;
  const text = fold(`${titleText} ${snippet}`);
  const levelHit = hasAny(text, input.level === 'introductory' ? INTRO_WORDS : ADVANCED_WORDS);
  const levelMiss = hasAny(fold(titleText), input.level === 'introductory' ? ADVANCED_WORDS : INTRO_WORDS);
  const examples = hasAny(text, EXAMPLE_WORDS);
  const trusted = hostIs(url.hostname, TRUSTED_HOSTS) || /\.(?:edu|gov)$/.test(url.hostname) || url.hostname.includes('.edu.') || url.hostname.includes('.ac.');
  const engines = Array.isArray(record.engines) ? record.engines.filter((engine) => typeof engine === 'string').length : 0;

  let score = 4 * (matched.length / queryWords.length) + inTitle.length / queryWords.length;
  score += targetKeys.size === 0 ? 0 : 3 * Math.min(1, targetHits / Math.min(targetKeys.size, 4));
  score += 0.5 * (1 - position / MAX_CANDIDATES);
  if (levelHit) score += 1.5;
  if (levelMiss) score -= 2;
  if (input.level === 'introductory' && contentType === 'paper') score -= 2;
  if (input.type === 'any' && input.level === 'introductory' && ['video', 'guide', 'course', 'simulation'].includes(contentType)) score += 0.5;
  if (input.type === 'any' && input.level === 'advanced' && ['paper', 'documentation', 'course'].includes(contentType)) score += 0.5;
  if (language !== null) score += language === input.language ? 1 : -2;
  if (trusted) score += 1.5;
  if (examples) score += 1;
  if (engines >= 2) score += 0.5;
  const fresh = ageDays !== null && ageDays <= 365;
  if (ageDays !== null) score += fresh ? (input.recent ? 1.5 : 0.5) : ageDays > 10 * 365 ? -1 : 0;
  const brief = estimatedDuration !== null && estimatedDuration <= 30 * 60;
  if (estimatedDuration !== null) {
    if (input.level === 'introductory') score += brief ? 1 : estimatedDuration > 2 * 3600 ? -1.5 : 0;
    else if (estimatedDuration > 5 * 3600) score -= 1;
  }

  const queryOriginals = [...new Set(inTitle.map(({ word }) => word))].slice(0, 4).map((word) => `«${word}»`);
  const reasons = [`il titolo riprende ${queryOriginals.length === 1 ? 'il termine' : 'i termini'} della ricerca ${joinItalian(queryOriginals)}`];
  reasons.push(`è ${TYPE_LABELS[contentType]}`);
  if (targetHits > 0) reasons.push('tratta concetti dell’obiettivo');
  if (levelHit) reasons.push(input.level === 'introductory' ? 'si presenta come introduttivo' : 'si presenta come approfondimento avanzato');
  if (examples) reasons.push('annuncia esempi o esercizi');
  if (trusted) reasons.push(`proviene da una fonte riconosciuta (${url.hostname})`);
  if (language !== null && language === input.language) reasons.push('è nella lingua richiesta');
  if (published && (fresh || input.recent)) reasons.push(`risulta pubblicato nel ${published.getUTCFullYear()}`);
  if (estimatedDuration !== null) reasons.push(`dura circa ${Math.max(1, Math.round(estimatedDuration / 60))} minuti`);
  const reasonForSelection = `Selezionato perché ${joinItalian(reasons)}.`;

  return { url: url.href, title, contentType, source: url.hostname, reasonForSelection, estimatedDuration, language, score };
}

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Ranks the first {@link MAX_CANDIDATES} entries of a SearXNG JSON `results` array: unrelated, unsafe, duplicate or malformed
 * entries are dropped; the rest is ordered by score, one result per host first. Returns every acceptable candidate in order.
 */
export function rankSearchResults(results: unknown, input: RankingInput): RankedCandidate[] {
  if (!Array.isArray(results)) return [];
  const seenKeys = new Set<string>();
  const queryWords = terms(input.query).map((word) => ({ word, key: stem(word) })).filter(({ key }) => {
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    return true;
  });
  if (queryWords.length === 0) return [];
  const targetKeys = new Set(terms(plainText(input.learningTarget) ?? '').map(stem));
  const seen = new Set<string>();
  const scored: RankedCandidate[] = [];
  results.slice(0, MAX_CANDIDATES).forEach((raw, position) => {
    const candidate = scoreResult(raw, position, input, queryWords, targetKeys);
    if (!candidate || seen.has(candidate.url)) return;
    seen.add(candidate.url);
    scored.push(candidate);
  });
  scored.sort((a, b) => b.score - a.score);
  const hosts = new Set<string>();
  const firstPerHost: RankedCandidate[] = [];
  const repeated: RankedCandidate[] = [];
  for (const candidate of scored) {
    (hosts.has(candidate.source) ? repeated : firstPerHost).push(candidate);
    hosts.add(candidate.source);
  }
  return [...firstPerHost, ...repeated];
}
