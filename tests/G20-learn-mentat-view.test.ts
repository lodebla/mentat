// G20 review: what the snapshot of «Impara Mentat» says, read from its database row (no environment): one changed reference in the
// singular, no «Riprova» while an update is on its way, and a build that cannot be followed declared for what it is.
import { describe, expect, it } from 'vitest';
import { learnMentatView, type LearnMentatRow } from '../apps/web/src/lib/projects';

const v1 = 'a'.repeat(40);
const v2 = 'b'.repeat(40);
const snapshotId = '0195f3c4-0000-7000-8000-000000000001';
const reference = { status: 'changed', reference: { path: 'src/replica.ts', startLine: 1, endLine: 3 } };

const row = (changes: Partial<LearnMentatRow> = {}): LearnMentatRow => ({
  learn_follows: true, installed_version: '1.1.0', installed_commit: v2, installed_problem: null,
  snapshot_id: snapshotId, snapshot_commit: v2, snapshot_build_version: '1.1.0',
  snapshot_change_report: { previousSnapshotId: snapshotId, references: [] }, update_follows_build: true, update_status: 'completed',
  ...changes,
} as LearnMentatRow);

describe('G20: the «Impara Mentat» view of the snapshot', () => {
  it('counts changed references with the right number', () => {
    const one = row({ snapshot_change_report: { previousSnapshotId: snapshotId, references: [reference] } as LearnMentatRow['snapshot_change_report'] });
    expect(learnMentatView(one).notice).toMatchObject({ kind: 'updated', text: 'Impara Mentat è passato alla versione 1.1.0: 1 riferimento cambiato', changedReferences: 1 });
    const two = row({ snapshot_change_report: { previousSnapshotId: snapshotId, references: [reference, reference] } as LearnMentatRow['snapshot_change_report'] });
    expect(learnMentatView(two).notice).toMatchObject({ text: 'Impara Mentat è passato alla versione 1.1.0: 2 riferimenti cambiati' });
    expect(learnMentatView(row()).notice).toMatchObject({ text: 'Impara Mentat è passato alla versione 1.1.0: 0 riferimenti cambiati' });
  });

  it('offers «Riprova» only once no update is running', () => {
    const behind = { snapshot_commit: v1, snapshot_build_version: '1.0.0' };
    for (const status of ['accepted', 'running']) expect(learnMentatView(row({ ...behind, update_status: status })).notice).toBeNull();
    for (const status of ['failed', 'up_to_date', 'completed', null]) {
      expect(learnMentatView(row({ ...behind, update_status: status })).notice)
        .toEqual({ kind: 'behind', text: 'Stai studiando la versione 1.0.0; è installata la 1.1.0', action: 'Riprova' });
    }
  });

  it('declares a build that cannot be followed, not as a build without commit', () => {
    expect(learnMentatView(row({ installed_commit: null, installed_problem: null }))).toEqual({ follow: 'installed_version' });
    expect(learnMentatView(row({ installed_problem: 'invalid_repository_url' }))).toMatchObject({
      installedVersion: '1.1.0', installedCommit: v2, studiedCommit: v2,
      notice: { kind: 'unfollowable', text: 'Non si può seguire la versione installata 1.1.0: l’URL del repository configurato non si può importare' },
    });
    expect(learnMentatView(row({ learn_follows: false, installed_commit: null, installed_problem: 'invalid_commit' }))).toMatchObject({
      follow: 'manual', installedCommit: null,
      notice: { kind: 'unfollowable', text: 'Non si può seguire la versione installata 1.1.0: il commit della build non è un identificativo valido' },
    });
  });
});
