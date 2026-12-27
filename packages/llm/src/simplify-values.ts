const markers = [
  'se e solo se', 'solo se', 'soltanto se', 'anche se', 'a meno che', 'a condizione che', 'a patto che',
  'purché', 'salvo', 'tranne', 'finché', 'eccetto', 'quando', 'se',
].map((phrase) => phrase.split(' '));
const connective = new Set(['e', 'o', 'ma', 'invece', 'quindi', 'però', 'oppure']);
const qualification = /^(?:non|mai|sempre|solo|soltanto|almeno|massimo|minimo|circa|entro|può|possono|potrebbe|potrebbero|probabilmente|spesso|quasi|raramente|nessun[oa]?|senza|tutt[ie]|alcun[ie]|solito|devi|deve|devono|prima|dopo|sotto|sopra)$/u;
const writtenUnits = new Map([
  ['milligramm', 'mg'], ['gramm', 'g'], ['chilogramm', 'kg'], ['chil', 'kg'], ['millimetr', 'mm'], ['centimetr', 'cm'],
  ['metr', 'm'], ['chilometr', 'km'], ['millilitr', 'ml'], ['litr', 'l'], ['millisecond', 'ms'], ['second', 's'], ['minut', 'min'],
]);
const token = /[+−-]?\d+(?:[.,]\d+)*(?:[ \t]*(?:[%‰]|(?:mg|g|kg|mm|cm|m\/s|m|km|ml|l|ms|s|min|h|°C|°F)\b))?|[\p{L}\p{M}\p{N}]+|!=|[≤≥<>≠=]+|[.,;!?\n]/gu;
const stop = /^[.;!?\n]$/;

function analyze(text: string) {
  if (!text.isWellFormed() || /[^\P{Cc}\t\n\r]|\p{Bidi_Control}|\u200b|\u00ad/u.test(text)) return;
  const terms = Array.from(text.matchAll(token), (match) => ({
    key: match[0].normalize('NFC').toLowerCase().replace(/[ \t]/g, ''),
    start: match.index,
    end: match.index + match[0].length,
  }));
  const limits: string[] = [];
  const words: string[] = [];
  const facts: string[] = [];
  let front = true;
  for (let i = 0; i < terms.length; i++) {
    const { key, start } = terms[i]!;
    if (stop.test(key)) { front = true; continue; }
    if (key === ',') continue;
    if (markers.some((marker) => marker.every((part, j) => terms[i + j]?.key === part))) {
      let end = i + 1;
      while (end < terms.length && !stop.test(terms[end]!.key) && !(front && terms[end]!.key === ',')) end++;
      limits.push(text.slice(start, terms[end - 1]!.end));
      i = end - 1;
      continue;
    }
    if (!connective.has(key)) front = false;
    if (qualification.test(key) || /[\p{N}≤≥<>≠=]/u.test(key)) {
      const next = terms[i + 1]?.key;
      const unit = next && /\d$/.test(key)
        ? next === 'ore' ? 'h' : /[oi]$/.test(next) ? writtenUnits.get(next.slice(0, -1)) : undefined
        : undefined;
      facts.push(unit ? key + unit : key);
    }
    words.push(key);
  }
  if (!words.length && !limits.length) return;
  return {
    limits,
    clauses: limits.map((limit) => limit.normalize('NFC').toLowerCase().replace(/’/g, "'").replace(/\s+/gu, ' ')),
    facts: facts.join(' '),
    main: words.join(' '),
  };
}

export const simplificationIssues = {
  copy: 'Usa parole diverse per spiegare la parte principale, oltre alle condizioni.',
  limits: 'Controlla i passaggi in limits. Riportali interi nello stesso ordine, senza aggiungere altre condizioni.',
  facts: 'Controlla numeri, unità, negazioni e parole che limitano la regola. Ripetili come nella fonte e nello stesso ordine.',
};
export function simplificationRules(source: string) {
  const original = analyze(source);
  return {
    limits: original?.limits ?? [],
    refusal(message: string): string | undefined {
      const answer = analyze(message);
      if (!original || !answer?.main || answer.main === original.main) return simplificationIssues.copy;
      if (answer.facts !== original.facts) return simplificationIssues.facts;
      if (answer.clauses.length !== original.clauses.length || answer.clauses.some((clause, i) => clause !== original.clauses[i])) {
        return simplificationIssues.limits;
      }
      return undefined;
    },
  };
}
