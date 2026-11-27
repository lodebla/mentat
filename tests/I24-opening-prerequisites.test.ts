import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readOpeningPrerequisites } from '../packages/instance/src/opening-prerequisites';

const root = mkdtempSync(join(tmpdir(), 'i24-prerequisites-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const table = (rows: string[]) => ['# Prerequisiti', '', '| Prerequisito | Stato | Evidenze |', '| --- | --- | --- |', ...rows, ''].join('\n');

describe('readOpeningPrerequisites', () => {
  it('reads the declared states as written; a «verificato» without an existing evidence file reads «non verificato»', () => {
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'evidenza.md'), 'verbale');
    writeFileSync(join(root, 'docs', 'opening-prerequisites.md'), table([
      '| DPIA | non verificato | Nessuna. |',
      '| Marchio | in verifica | Richiesta inviata. |',
      '| Minori | verificato | [verbale](evidenza.md) |',
      '| Sicurezza indipendente | verificato | `docs/mancante.md` |',
      '| Reviewer e privacy | verificato | La parola di qualcuno. |',
      '| OAuth | approvato | — |',
    ]));
    const reading = readOpeningPrerequisites({}, join(root, 'apps', 'web'));
    expect(reading).toEqual({ available: true, source: join('docs', 'opening-prerequisites.md'), prerequisites: [
      { name: 'DPIA', state: 'non verificato', evidence: 'Nessuna.', note: null },
      { name: 'Marchio', state: 'in verifica', evidence: 'Richiesta inviata.', note: null },
      { name: 'Minori', state: 'verificato', evidence: '[verbale](evidenza.md)', note: null },
      { name: 'Sicurezza indipendente', state: 'non verificato', evidence: '`docs/mancante.md`', note: 'Dichiarato «verificato» senza un’evidenza esistente.' },
      { name: 'Reviewer e privacy', state: 'non verificato', evidence: 'La parola di qualcuno.', note: 'Dichiarato «verificato» senza un’evidenza esistente.' },
      { name: 'OAuth', state: 'non verificato', evidence: '—', note: 'Stato dichiarato non riconosciuto («approvato»).' },
    ] });
  });

  it('without the file nothing is declared verified', () => {
    expect(readOpeningPrerequisites({ MENTAT_OPENING_PREREQUISITES_FILE: 'altrove/prerequisiti.md' }, root)).toEqual({ available: false, source: 'altrove/prerequisiti.md' });
  });

  it('the repository list declares every prerequisite of the spec, each state recognised and every «verificato» backed by an existing file', () => {
    const reading = readOpeningPrerequisites({}, process.cwd());
    expect(reading.available).toBe(true);
    if (!reading.available) return;
    expect(reading.prerequisites).toHaveLength(9);
    expect(reading.prerequisites.filter(({ note }) => note !== null)).toEqual([]);
  });
});
