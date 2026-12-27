import { expect, it } from 'vitest';
import { distinctExampleValues } from './example-values';

it.each([
  ['x < 5', 'x = 5', 'x > 5'], ['HTTP/1', 'HTTP/2', 'TLS/1'],
  ['sms', 'sportello', 'posta ordinaria'], ['-3', '3', '0'], ['1,05', '1.5', '1,55'],
  ['0.1', '0.10000000000000000001', '0.2'], ['9007199254740992', '9007199254740993', '4'], ['papa', 'papà', 'pope'],
])('accepts different values %s, %s, %s', (a, b, c) => {
  expect(distinctExampleValues([a, b, c])).toBe(true);
});

it.each([
  ['x < 5', 'x<05,0'], ['HTTP/1', 'http/01'],
  ['', '5'], ['\u200B\u2060', '8'], ['?!', '3'], ['3 e 4', '5'], ['3', '3'], ['3', '€3'],
  ['3', '03,00 s'], ['3', 'Secondi: 3'], ['３', '3'], ['1.5', '1,50'], ['0,5', '.5'], ['-0', '0'],
  ['-3', '−3'], ['1.500', '1,5'], ['1.500', '1500'], ['1 000', '1000'], ["1'000", '1000'],
  ['SMS', 's.m.s.'], ['caffè', 'caffe\u0300'], ['posta-ordinaria', ' Posta  ordinaria. '], ['Straße', 'STRASSE'],
])('rejects repeated or unusable data %s and %s in every position', (a, b) => {
  for (const values of [[a, b, '7'], ['7', a, b], [b, '7', a]] as const) expect(distinctExampleValues(values)).toBe(false);
});
