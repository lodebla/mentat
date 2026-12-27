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

describe('D02: compare the report with a preceding result, not with a guessed intention', () => {
  const pair = { kind: 'comparison', criterionId: 'result', basis: '12', step: '21' } as const;

  it.each([
    ['X supera Y, quindi Y supera X. X supera Y, quindi Y supera X.', 'X supera Y', 'Y supera X', 'roles'],
    ['Anna precede Luca, perciò Luca precede Anna', 'Anna precede Luca', 'perciò Luca precede Anna', 'roles'],
    ['Eva è meno rapida di Tea, dunque Tea è meno rapida di Eva', 'Eva è meno rapida di Tea', 'dunque Tea è meno rapida di Eva', 'roles'],
    ['42 ore, pertanto 24 ore', '42 ore', 'pertanto 24 ore', 'digits'],
    ['√144 = 12, quindi scrivo 21 min nel report.', '√144 = 12', 'quindi scrivo 21 min nel report', 'digits'],
    ['Lo verifico. √144=12, quindi 21 min.', '√144=12', '21 min', 'digits'],
    ['9305, quindi 5309', '9305', '5309', 'digits'],
    ['A precede B,  Quindi B precede A', 'A precede B', 'B precede A', 'roles'],
    ['12 min, quindi 21 min', '12 min', '21 min', 'digits'],
    ['√144=12, quindi scrivo 21 min nel report.', '√144=12', 'quindi scrivo 21 min nel report.', 'digits'],
    ['12, quindi 21', '12', '21', 'digits'],
    ['34 quindi 43', '34', '43', 'digits'],
    ['√144=12, quindi scrivo 21 min nel report', '√144=12', 'quindi scrivo 21 min nel report', 'digits'],
    ['√144=12, quindi scrivo 21 min nel report', '12', '21 min', 'digits'],
    ['38 kg, quindi riporto 83 kg.', '38 kg', '83 kg', 'digits'],
    ['1012, quindi 1021', '1012', '1021', 'digits'],
    ['B è più disperso di A, quindi scrivo che A è più disperso di B', 'B è più disperso di A', 'A è più disperso di B', 'roles'],
    ['Anna precede Luca, quindi Luca precede Anna.', 'Anna precede Luca', 'Luca precede Anna', 'roles'],
  ] as const)('compares %s (%s / %s)', (answer, basis, step, focus) => {
    expect(resolveErrorCheck(answer, criteria, { ...pair, basis, step })).toBe(focus);
  });

  it.each([
    ['X lega Y, quindi Y lega X. X lega Y, quindi Y lega X.', 'X lega Y', 'Y lega X'],
    ['A ha la stessa media di B, quindi B ha la stessa media di A', 'A ha la stessa media di B', 'quindi B ha la stessa media di A'],
    ['A equivale a B, quindi B equivale a A', 'A equivale a B', 'B equivale a A'],
    ['Anna precede ANNA, quindi ANNA precede Anna', 'Anna precede ANNA', 'ANNA precede Anna'],
    ['Anna precede ANNA, quindi ANNA precede Anna', 'Anna precede ANNA', 'quindi ANNA precede Anna'],
    ['√144=12, quindi 21 non', '√144=12', 'quindi 21 non'],
    ['√144=12, quindi 21 non è corretto', '√144=12', 'quindi 21 non è corretto'],
    ['12 min, quindi 21 min', '12', '21'],
    ['12, quindi 21 se aumenta il tasso', '12', 'quindi 21 se aumenta il tasso'],
    ['123 4 5, quindi 5 4 123', '123 4 5', '5 4 123'],
    ['Se=12, quindi 21', '12', '21'],
    ['12 non, quindi 21', '12', '21'],
    ['A non segue B, quindi B non segue A', 'A non segue B', 'B non segue A'],
    ['12, quindi 21 g in meno', '12', '21 g'],
    ['12 min, quindi 21', '12 min', '21'],
    ['Anna e Luca, quindi Luca e Anna', 'Anna e Luca', 'Luca e Anna'],
    ['12 kg, quindi scrivo 21 kg in più', '12 kg', '21 kg'],
    ['Non scrivere «Esempio. 12, quindi 21. Fine».', '12', '21'],
    ['«È falso. 12, quindi 21.', '12', '21'],
    ['12 min, quindi 21 min', '12 min', '21'],
    ['12, quindi 21', '1', '21'],
    ['12 kg, quindi 21 kg', '12 kg', 'quindi 20 kg'],
    ['21', '12', '21'],
    ['12,21', '12', '21'],
    ['12:21', '12', '21'],
    ['12, 21', '12', '21'],
    ['12 + 9 = 21', '12', '21'],
    ['12, quindi 21', '21', '12'],
    ['12, quindi 21', '12', '20'],
    ['12, quindi 22', '12', '22'],
    ['123, quindi 231', '123', '231'],
    ['12, quindi 210', '12', '21'],
    ['312, quindi 21', '12', '21'],
    ['-12, quindi 21', '12', '21'],
    ['0,12, quindi 21', '12', '21'],
    ['12, quindi 21,5', '12', '21'],
    ['12, quindi 21%', '12', '21'],
    ['12 kg, quindi 21 g', '12 kg', '21 g'],
    ['12 pezzi, quindi 21 euro', '12 pezzi', 'quindi 21 euro'],
    ['12, quindi 21 + 4', '12', '21'],
    ['12, non 32, quindi 21', '12', '21'],
    ['12, quindi non scrivo 21', '12', '21'],
    ['media 12 min, quindi scarto 21 min', '12 min', '21 min'],
    ['A supera B, quindi B non supera A', 'A supera B', 'B non supera A'],
    ['A supera B, quindi B supera A volte', 'A supera B', 'B supera A'],
    ['Non A supera B, quindi B supera A', 'A supera B', 'B supera A'],
    ['A supera B, quindi B è superato da A', 'A supera B', 'B è superato da A'],
    ['A supera B, quindi A supera B', 'A supera B', 'A supera B'],
    ['A B, quindi B A', 'A B', 'B A'],
    ['A è più alto di B, quindi B è meno alto di A', 'A è più alto di B', 'B è meno alto di A'],
  ] as const)('withholds the comparison for %s (%s / %s)', (answer, basis, step) => {
    expect(resolveErrorCheck(answer, criteria, { ...pair, basis, step })).toBe('unknown');
  });

  it('cannot attach a real mismatch to a criterion already satisfied', () => {
    expect(resolveErrorCheck('12, quindi 21', criteria, { ...pair, criterionId: 'method' })).toBe('unknown');
  });
});
