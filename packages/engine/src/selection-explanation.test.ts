import { describe, expect, it } from 'vitest';

import { explainSelection, normalizeStoredSelection } from './index.js';
import type { SelectionExplainable } from './index.js';

const base: SelectionExplainable = {
  policyVersion: 'productive-difficulty-v2', targetId: 't1', targetRevision: '1', level: 1, recentEvidenceIds: ['e1', 'e2'],
  learnerRequest: { status: 'none' }, requestedBand: 'intermediate', availability: 'requested_band', ruleApplied: 'pass_keeps_band', notes: [],
  candidateItemId: 'item-9', candidatePoolItemVersion: '1', selectedBand: 'intermediate', recallDue: false, hardCeiling: false,
};
const rulesOf = (record: SelectionExplainable) => explainSelection(record).steps.map((step) => step.rule);

describe('the historical reasons of a selection, read from the stored decision only', () => {
  it('lists the rules in the order the policy applied them, each as a sentence, and names the applied one', () => {
    const explained = explainSelection(base);
    expect(explained).toMatchObject({ policyVersion: 'productive-difficulty-v2', ruleApplied: 'pass_keeps_band', candidateItemId: 'item-9', learnerRequest: { status: 'none' } });
    expect(rulesOf(base)).toEqual(['recent_window', 'learner_request', 'persistent_error', 'pass_keeps_band', 'fixed_constraints', 'recall_due', 'hard_ceiling', 'band_availability', 'candidate_choice']);
    expect(explained.steps.filter((step) => step.applied).map((step) => step.rule)).toContain('pass_keeps_band');
    for (const step of explained.steps) expect(step.text.length).toBeGreaterThan(10);
    expect(explained.steps.map((step) => step.kind)).toEqual(['recent_window', 'learner_request', 'persistent_error', 'band', 'fixed', 'recall', 'hard_ceiling', 'availability', 'candidate']);
  });

  it('never carries Elo: not as a step, not in the text, not even when the stored decision has the observed rating', () => {
    const explained = explainSelection({ ...base, observedEloRating: 1234 } as SelectionExplainable & { observedEloRating: number });
    expect(JSON.stringify(explained)).not.toMatch(/elo|rating|1234/i);
  });

  it('reports the quote of a verified request and why an unverified one was ignored', () => {
    const verified = explainSelection({ ...base, ruleApplied: 'learner_less_load', requestedBand: 'easy', learnerRequest: { status: 'verified', kind: 'less_load', quote: 'qualcosa di più leggero' } });
    expect(verified.learnerRequest).toEqual({ status: 'verified', kind: 'less_load', quote: 'qualcosa di più leggero' });
    const request = verified.steps.find((step) => step.kind === 'learner_request')!;
    expect(request).toMatchObject({ applied: true });
    expect(request.text).toContain('qualcosa di più leggero');
    expect(verified.steps.find((step) => step.rule === 'learner_less_load')).toMatchObject({ applied: true, kind: 'band' });

    const ignored = explainSelection({ ...base, learnerRequest: { status: 'ignored', kind: 'less_load', quote: 'mai detta', reason: 'quote_not_found' }, notes: ['learner_request_quote_not_found'] });
    // The previous tester client requires a string `quote` here: it gets the empty redaction, never the words of the model.
    expect(ignored.learnerRequest).toEqual({ status: 'ignored', kind: 'less_load', quote: '', reason: 'quote_not_found' });
    expect(ignored.steps.find((step) => step.kind === 'learner_request')).toMatchObject({ applied: false });
    expect(ignored.steps.find((step) => step.kind === 'learner_request')!.text).toMatch(/non trovata|non c’è/i);
  });

  it('says an erased quote was erased, and does not pretend to know the words', () => {
    const explained = explainSelection({ ...base, ruleApplied: 'learner_more_challenge', learnerRequest: { status: 'verified', kind: 'more_challenge', quote: 'cancellato su richiesta' } });
    expect(explained.steps.find((step) => step.kind === 'learner_request')!.text).toMatch(/cancellat/i);
  });

  it('makes «band unavailable» and «recall not measured» visible, and the hard ceiling', () => {
    const fallback = explainSelection({ ...base, ruleApplied: 'easy_pass_increases_band', requestedBand: 'hard', selectedBand: 'intermediate', availability: 'band_unavailable', notes: ['difficulty_band_unavailable'], hardCeiling: true });
    expect(fallback.steps.find((step) => step.kind === 'availability')).toMatchObject({ applied: true });
    expect(fallback.steps.find((step) => step.kind === 'availability')!.text).toMatch(/non disponibile/i);
    expect(fallback.steps.find((step) => step.kind === 'hard_ceiling')).toMatchObject({ applied: true });

    const unmeasured = explainSelection({ ...base, level: 2, recallDue: true, notes: ['recall_not_measured'] });
    const recall = unmeasured.steps.find((step) => step.kind === 'recall')!;
    expect(recall).toMatchObject({ rule: 'recall_due', applied: false });
    expect(recall.text).toMatch(/non misurato/i);
    expect(explainSelection({ ...base, level: 2, recallDue: true }).steps.find((step) => step.kind === 'recall')).toMatchObject({ applied: true });
    expect(explainSelection({ ...base, recallDue: true, notes: ['recall_due_ignored_for_level'] }).steps.find((step) => step.kind === 'recall')!.text).toMatch(/livello/i);
  });

  it('shows the persistent error and how it was cleared, by help or by a verified request', () => {
    const helped = explainSelection({ ...base, ruleApplied: 'persistent_error_after_help_keeps_band', notes: ['persistent_error_cleared_by_help'] });
    expect(helped.steps.find((step) => step.kind === 'persistent_error')).toMatchObject({ applied: true });
    expect(helped.steps.find((step) => step.kind === 'persistent_error')!.text).toMatch(/aiuto/i);
    const requested = explainSelection({ ...base, ruleApplied: 'learner_more_challenge', learnerRequest: { status: 'verified', kind: 'more_challenge', quote: 'più sfida' }, notes: ['persistent_error_cleared_by_request'] });
    expect(requested.steps.find((step) => step.kind === 'persistent_error')!.text).toMatch(/richiesta/i);
    expect(explainSelection(base).steps.find((step) => step.kind === 'persistent_error')).toMatchObject({ applied: false });
  });

  it('explains a block with its reason and no candidate, and tells apart «no new item» from an unavailable verification', () => {
    const blocked = explainSelection({ ...base, ruleApplied: 'persistent_error_blocked', availability: null, notes: [], candidateItemId: undefined, selectedBand: undefined, blockedReason: 'persistent_error' });
    expect(blocked).toMatchObject({ blockedReason: 'persistent_error' });
    expect(blocked.candidateItemId).toBeUndefined();
    expect(blocked.steps.some((step) => step.kind === 'candidate')).toBe(false);
    expect(blocked.steps.find((step) => step.rule === 'persistent_error_blocked')).toMatchObject({ applied: true, kind: 'band' });
    const none = explainSelection({ ...base, availability: 'no_new_item', notes: ['no_new_item'], candidateItemId: undefined, blockedReason: 'no_new_item' });
    expect(none.steps.find((step) => step.kind === 'availability')!.text).toMatch(/nessun nuovo/i);
    const unavailable = explainSelection({ ...base, availability: 'verification_unavailable', notes: ['verification_unavailable'], candidateItemId: undefined, blockedReason: 'verification_unavailable' });
    expect(unavailable.steps.find((step) => step.kind === 'availability')!.text).toMatch(/verifica non disponibile|preparazione non disponibile/i);
  });

  it('describes a decision of the first policy version without inventing the signals it did not store', () => {
    const { recallDue: _r, hardCeiling: _h, availability: _a, ...old } = base;
    void _r; void _h; void _a;
    const explained = explainSelection(old as SelectionExplainable);
    expect(explained.steps.find((step) => step.kind === 'recall')).toBeUndefined();
    expect(explained.steps.find((step) => step.kind === 'hard_ceiling')).toBeUndefined();
    expect(explained.steps.find((step) => step.kind === 'availability')).toBeUndefined();
  });

  it('publishes no word of an unverified quote: only the status, the kind and the reason', () => {
    const ignored = explainSelection({ ...base, learnerRequest: { status: 'ignored', kind: 'less_load', quote: 'mai detta', reason: 'quote_not_found' }, notes: ['learner_request_quote_not_found'] });
    expect(JSON.stringify(ignored)).not.toContain('mai detta');
    expect(ignored.steps.find((step) => step.kind === 'learner_request')!.text).toMatch(/non trovata/i);
  });

  it('says a band that cannot move at the edge of the scale stays where it is, in both directions', () => {
    const up = (baseBand: 'intermediate' | 'hard') => explainSelection({ ...base, ruleApplied: 'easy_pass_increases_band', requestedBand: 'hard', baseBand }).steps.find((step) => step.kind === 'band')!.text;
    expect(up('intermediate')).toMatch(/sale di un gradino/);
    expect(up('hard')).toMatch(/resta difficile/);
    expect(up('hard')).not.toMatch(/sale di un gradino/);
    const down = (baseBand: 'intermediate' | 'easy') => explainSelection({ ...base, ruleApplied: 'learner_less_load', learnerRequest: { status: 'verified', kind: 'less_load', quote: 'più leggero' }, requestedBand: 'easy', baseBand }).steps.find((step) => step.kind === 'band')!.text;
    expect(down('intermediate')).toMatch(/scende di un gradino/);
    expect(down('easy')).toMatch(/resta facile/);
    expect(down('easy')).not.toMatch(/scende di un gradino/);
    // A decision that did not store where it started does not claim a move.
    expect(explainSelection({ ...base, ruleApplied: 'easy_pass_increases_band', requestedBand: 'hard' }).steps.find((step) => step.kind === 'band')!.text).not.toMatch(/sale di un gradino/);
  });

  it('does not say a persistent error is absent when it exists but the block does not apply (a direct check)', () => {
    const direct = explainSelection({ ...base, ruleApplied: 'non_pass_keeps_band', persistentError: true }).steps.find((step) => step.kind === 'persistent_error')!;
    expect(direct).toMatchObject({ applied: false });
    expect(direct.text).toMatch(/durante lo studio/i);
    expect(direct.text).not.toMatch(/non sono entrambe non superate/);
    const none = explainSelection({ ...base, persistentError: false }).steps.find((step) => step.kind === 'persistent_error')!;
    expect(none.text).toMatch(/nessun errore persistente/i);
    // A decision that did not store the signal states nothing about the verdicts.
    expect(explainSelection(base).steps.find((step) => step.kind === 'persistent_error')!.text).not.toMatch(/non sono entrambe non superate/);
  });

  it('shows the fixed constraints before the recall filter, and not at all in a block that never reached the pool', () => {
    const l2 = explainSelection({ ...base, level: 2, recallDue: true });
    const order = l2.steps.map((step) => step.kind);
    expect(order.indexOf('fixed')).toBeGreaterThan(-1);
    expect(order.indexOf('fixed')).toBeLessThan(order.indexOf('recall'));
    for (const ruleApplied of ['persistent_error_blocked', 'history_item_missing']) {
      const early = explainSelection({ ...base, ruleApplied, availability: null, candidateItemId: undefined, selectedBand: undefined, recallDue: undefined, hardCeiling: undefined, blockedReason: ruleApplied === 'persistent_error_blocked' ? 'persistent_error' : 'history_item_missing' });
      expect(early.steps.some((step) => step.kind === 'fixed')).toBe(false);
    }
  });

  it('announces an ordinary item for an unmeasured recall only when one was chosen', () => {
    const chosen = explainSelection({ ...base, level: 2, recallDue: true, notes: ['recall_not_measured'] }).steps.find((step) => step.kind === 'recall')!.text;
    expect(chosen).toMatch(/non misurato/i);
    expect(chosen).toMatch(/item ordinario/);
    const blocked = explainSelection({ ...base, level: 2, recallDue: true, notes: ['recall_not_measured', 'verification_unavailable'], availability: 'verification_unavailable', candidateItemId: undefined, selectedBand: undefined, blockedReason: 'verification_unavailable' });
    const text = blocked.steps.find((step) => step.kind === 'recall')!.text;
    expect(text).toMatch(/non misurato/i);
    expect(text).not.toMatch(/item ordinario/);
  });

  it('reads a decision stored by the first policy version: the candidate and the band fallback it did keep', () => {
    // The shape `productive-difficulty-v1` stored: the whole decision, the candidate nested, no `availability`, the fallback only as a note.
    const stored = {
      status: 'selected', policyVersion: 'productive-difficulty-v1', targetId: 't1', targetRevision: '1', level: 1, recentEvidenceIds: ['e1'],
      learnerRequest: { status: 'none' }, observedEloRating: 1500, requestedBand: 'hard', ruleApplied: 'easy_pass_increases_band', notes: ['difficulty_band_unavailable'],
      candidate: { itemId: 'old-item', difficultyBand: 'intermediate', prompt: 'Non va letto' }, candidatePoolItemVersion: '1', selectedBand: 'intermediate', preparation: null,
    };
    const explained = explainSelection(normalizeStoredSelection(stored));
    expect(explained).toMatchObject({ candidateItemId: 'old-item', availability: 'band_unavailable', selectedBand: 'intermediate' });
    expect(explained.steps.find((step) => step.kind === 'candidate')!.text).toContain('old-item');
    expect(explained.steps.find((step) => step.kind === 'availability')!.text).toMatch(/non disponibile/i);
    expect(JSON.stringify(explained)).not.toMatch(/Non va letto|1500/);
    // A decision of the current policy passes through unchanged.
    expect(normalizeStoredSelection(base)).toEqual(base);
  });
});
