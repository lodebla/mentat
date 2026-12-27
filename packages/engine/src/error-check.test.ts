import { describe, expect, it } from 'vitest';
import { resolveErrorCheck, type ErrorCheckProposal } from './error-check';

const criteria = [{ id: 'method', met: true }, { id: 'result', met: false }];
const calculation = { kind: 'execution', criterionId: 'result', basis: '√64', step: '7' } as const;
const rule = { kind: 'principle', criterionId: 'result', basis: 'Stessa media', step: 'stessa dispersione' } as const;
const order = { kind: 'procedure', criterionId: 'result', basis: 'Sommo gli scarti', step: 'poi elevo la somma al quadrato' } as const;

describe('D01: the check concerns a step of this answer, not the reason a person made a mistake', () => {
  it.each([
    ['Stessa media, stessa dispersione.', rule, 'principle'],
    ['Sommo gli scarti, poi elevo la somma al quadrato.', order, 'procedure'],
    ['Prima normalizzo; poi filtro', { ...order, basis: 'Prima normalizzo', step: 'poi filtro' }, 'procedure'],
    ['Mêmes bornes, même intégrale', { ...rule, basis: 'Mêmes bornes', step: 'même intégrale' }, 'principle'],
    ['√64=7', calculation, 'execution'],
    ['先归一化，再过滤', { ...order, basis: '先归一化', step: '再过滤' }, 'procedure'],
    ['Primo passo → secondo passo', { ...order, basis: 'Primo passo', step: 'secondo passo' }, 'procedure'],
    ['Valore: √64=7', calculation, 'execution'],
    ['√64 = −7', { ...calculation, step: '−7' }, 'execution'],
    ['Varianza 64 min². √64 = 7 min.', calculation, 'execution'],
    ['√64=71. Riprovo: √64=7.', calculation, 'execution'],
    ['2 × 6 = 13', { ...calculation, basis: '2 × 6', step: '13' }, 'execution'],
    ['1,25 × 2 = 4', { ...calculation, basis: '1,25 × 2', step: '4' }, 'execution'],
    ['Esercizio 1, 25 × 2 = 4', { ...calculation, basis: '25 × 2', step: '4' }, 'execution'],
  ] as const)('keeps the proposed check in %s', (answer, proposal, expected) => {
    expect(resolveErrorCheck(answer, criteria, proposal)).toBe(expected);
  });

  it.each<[string, ErrorCheckProposal]>([
    ['21 min', { ...calculation, basis: '21', step: 'min' }],
    ['21 min', { ...calculation, basis: '√441', step: '21' }],
    ['21', { ...calculation, basis: '2', step: '1' }],
    ['√64=7', { kind: 'unknown' }],
    ['√64=7', { ...calculation, criterionId: 'method' }],
    ['√64=7', { ...calculation, criterionId: 'elsewhere' }],
    ['√64=7', { ...calculation, basis: '7', step: '√64' }],
    ['√64=71', calculation],
    ['√64=17', calculation],
    ['√64=-7', calculation],
    ['√64=−7', calculation],
    ['√64=7,5', calculation],
    ['√64=7，5', calculation],
    ['√64=7/2', calculation],
    ['√64=7%', calculation],
    ['√64=7!', calculation],
    ['√64=7 × 2', calculation],
    ['2√64=7', calculation],
    ['21 °C', { ...calculation, basis: '21', step: '°C' }],
    ['12:30', { ...calculation, basis: '12', step: '30' }],
    ['3,5', { ...calculation, basis: '3', step: '5' }],
    ['1,25 × 2 = 4', { ...calculation, basis: '25 × 2', step: '4' }],
    ['12:30 + 1 = 31', { ...calculation, basis: '30 + 1', step: '31' }],
    ['3，5', { ...calculation, basis: '3', step: '5' }],
    ['3،5', { ...calculation, basis: '3', step: '5' }],
    ['La risposta è 21 minuti', { ...calculation, basis: 'La risposta è', step: '21 minuti' }],
    ['Risultato: 21 minuti', { ...calculation, basis: 'Risultato', step: '21 minuti' }],
    ['ventuno minuti', { ...rule, basis: 'ventuno', step: 'minuti' }],
    ['report.pdf', { ...order, basis: 'report', step: 'pdf' }],
    ['A ⇏ B', { ...rule, basis: 'A', step: 'B' }],
    ['Non vale Stessa media, stessa dispersione', rule],
    ['√64=7.5', calculation],
    ['Stessa media, non stessa dispersione', rule],
    ['Stessa media, stessa dispersione', { ...rule, basis: 'stessa media' }],
    ['Stessa media, stessa dispersione', { ...rule, step: 'stessa disper' }],
    ['Stessa media', { ...rule, step: 'media' }],
    ['Stessa media, Stessa media', { ...rule, step: 'Stessa media' }],
    ['Stessa media  ', { ...rule, step: ' ' }],
    ['Stessa media, .', { ...rule, step: '.' }],
    ['Il risultato è 71', calculation],
  ])('does not attribute a step without both quotes and its unmet criterion: %s (%j)', (answer, proposal) => {
    expect(resolveErrorCheck(answer, criteria, proposal)).toBe('unknown');
  });
});
