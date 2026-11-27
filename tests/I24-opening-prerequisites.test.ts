import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readOpeningPrerequisites } from '../packages/instance/src/opening-prerequisites';

const root = mkdtempSync(join(tmpdir(), 'i24-prerequisites-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const table = (rows: string[]) => ['# Prerequisiti', '', '| Prerequisito | Stato | Evidenze | Verifica |', '| --- | --- | --- | --- |', ...rows, ''].join('\n');
const UNVERIFIED = 'Dichiarato «verificato» senza una verifica registrata (data, chi l’ha eseguita, file esistente in docs/evidence/).';

describe('readOpeningPrerequisites', () => {
  it('reads the declared states as written; a «verificato» counts only with a recorded verification whose file exists in docs/evidence/', () => {
    mkdirSync(join(root, 'docs', 'evidence'), { recursive: true });
    writeFileSync(join(root, 'docs', 'evidence', 'minori.md'), 'verbale');
    writeFileSync(join(root, 'docs', 'development.md'), 'materiale');
    writeFileSync(join(root, 'docs', 'opening-prerequisites.md'), table([
      '| DPIA | non verificato | Nessuna. | — |',
      '| Marchio | in verifica | Richiesta inviata. | — |',
      '| Minori | verificato | Materiale: [sviluppo](development.md). | 2026-12-01, Studio Rossi, `docs/evidence/minori.md` |',
      '| Diritti | verificato | Materiale: [sviluppo](development.md). | — |',
      '| Sicurezza indipendente | verificato | Materiale. | 2026-12-01, Ente X, docs/evidence/mancante.md |',
      '| Basi giuridiche | verificato | Materiale. | 2026-12-01, Studio Rossi, docs/development.md |',
      '| Reviewer e privacy | verificato | Materiale. | La parola di qualcuno. |',
      '| OAuth | approvato | — | — |',
    ]));
    const reading = readOpeningPrerequisites({}, join(root, 'apps', 'web'));
    expect(reading).toEqual({ available: true, source: join('docs', 'opening-prerequisites.md'), prerequisites: [
      { name: 'DPIA', state: 'non verificato', evidence: 'Nessuna.', verification: '—', note: null },
      { name: 'Marchio', state: 'in verifica', evidence: 'Richiesta inviata.', verification: '—', note: null },
      { name: 'Minori', state: 'verificato', evidence: 'Materiale: [sviluppo](development.md).', verification: '2026-12-01, Studio Rossi, `docs/evidence/minori.md`', note: null },
      // Material that exists is never a verification.
      { name: 'Diritti', state: 'non verificato', evidence: 'Materiale: [sviluppo](development.md).', verification: '—', note: UNVERIFIED },
      { name: 'Sicurezza indipendente', state: 'non verificato', evidence: 'Materiale.', verification: '2026-12-01, Ente X, docs/evidence/mancante.md', note: UNVERIFIED },
      { name: 'Basi giuridiche', state: 'non verificato', evidence: 'Materiale.', verification: '2026-12-01, Studio Rossi, docs/development.md', note: UNVERIFIED },
      { name: 'Reviewer e privacy', state: 'non verificato', evidence: 'Materiale.', verification: 'La parola di qualcuno.', note: UNVERIFIED },
      { name: 'OAuth', state: 'non verificato', evidence: '—', verification: '—', note: 'Stato dichiarato non riconosciuto («approvato»).' },
    ] });
  });

  it('without the file nothing is declared verified', () => {
    expect(readOpeningPrerequisites({ MENTAT_OPENING_PREREQUISITES_FILE: 'altrove/prerequisiti.md' }, root)).toEqual({ available: false, source: 'altrove/prerequisiti.md' });
  });

  it('the repository list declares every prerequisite of the spec, each state recognised and every «verificato» backed by a recorded verification', () => {
    const reading = readOpeningPrerequisites({}, process.cwd());
    expect(reading.available).toBe(true);
    if (!reading.available) return;
    expect(reading.prerequisites).toHaveLength(9);
    expect(reading.prerequisites.filter(({ note }) => note !== null)).toEqual([]);
  });
});
