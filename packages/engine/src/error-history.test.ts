import { describe, expect, it } from 'vitest';
import { recentErrors, type ErrorAttempt } from './error-history';

const rule = 'Distingue media e dispersione';
const error = 'Equal means imply equal variance';
function attempt(id: string, point = rule, claim: string | null = error): ErrorAttempt {
  const key = `c-${id}`;
  return { id, targetId: 't', targetRevision: '2', level: 3, review: {
    rubric: [{ id: key, text: point }, { id: 'm', text: 'Calcola la media' }],
    criteria: [{ id: key, met: claim === null }, { id: 'm', met: true }],
    misconceptions: claim === null ? [] : [{ criterionId: key, text: claim, quote: `Stessa media e varianza per ${id}` }],
  } };
}
const latest = attempt('treni');
const before = attempt('prezzi');
const hit = attempt('code', rule, null);
const observed = { targetId: 't', evidenceId: 'treni', criterionId: 'c-treni', misconceptionIndex: 0, kind: 'observed' };
const repeated = { ...observed, kind: 'repeated', previousEvidenceId: 'prezzi' };
const returned = { ...repeated, kind: 'after_success', metEvidenceId: 'code' };
const excluded = { ...latest, review: null };

describe('D11: the last specific error on a target', () => {
  it('distinguishes an observation, a repetition and a return after success on the same point across items', () => {
    expect(recentErrors([latest], 10)).toEqual([observed]);
    expect(recentErrors([latest, before], 10)).toEqual([repeated]);
    expect(recentErrors([latest, hit, before], 10)).toEqual([returned]);
    expect(recentErrors([hit, before], 10)).toEqual([]);
    expect(recentErrors([excluded, before], 10)).toEqual([]);
    expect(recentErrors([], 10)).toEqual([]);
  });

  it('links a success on this criterion even when another criterion failed, but not a pass on something else', () => {
    const partial = { ...hit, review: { ...hit.review!, criteria: [{ id: 'm', met: false }, { id: 'c-code', met: true }] } };
    expect(recentErrors([latest, partial, before], 10)).toEqual([returned]);
    expect(recentErrors([latest, attempt('code', 'Calcola lo scarto', null), before], 10)).toEqual([repeated]);
    expect(recentErrors([latest, { ...hit, review: null }, before], 10)).toEqual([repeated]);
  });

  it('uses the nearest previous match and only the nearest intervening success', () => {
    expect(recentErrors([latest, before, hit, attempt('antico')], 10)).toEqual([repeated]);
    expect(recentErrors([latest, hit, attempt('altro', rule, null), before], 10)).toEqual([returned]);
    expect(recentErrors([latest, hit], 10)).toEqual([observed]);
  });

  it('uses the newest attempt per target within the visible window and can reach older support beyond that window', () => {
    const other = { ...attempt('mezzi'), targetId: 's' };
    const otherObserved = { ...observed, targetId: 's', criterionId: 'c-mezzi', evidenceId: 'mezzi' };
    const intervening = Array.from({ length: 11 }, (_, i) => ({ ...attempt(`p${i}`, rule, null), targetId: 'x' }));
    expect(recentErrors([other, latest, ...intervening, hit, before], 10)).toEqual([otherObserved, returned]);
    expect(recentErrors([other, latest, hit, before], 1)).toEqual([otherObserved]);
    expect(recentErrors([latest, hit, before], 0)).toEqual([]);
  });

  it('never equates a local id, an overall failure, another level, revision or target with the same observation', () => {
    for (const unrelated of [
      { ...before, targetId: 's' }, { ...before, targetRevision: '1' }, { ...before, level: 2 as const },
      { ...before, review: null }, attempt('prezzi', 'Calcola una frequenza'), attempt('prezzi', rule, 'Means are always positive'),
    ]) expect(recentErrors([latest, unrelated], 1)).toEqual([observed]);
    expect(recentErrors([latest, { ...hit, level: 2 }, before], 10)).toEqual([repeated]);
    expect(recentErrors([latest, { ...hit, targetRevision: '1' }, before], 10)).toEqual([repeated]);
    expect(recentErrors([latest, { ...hit, targetId: 's' }, before], 10)).toEqual([repeated]);
  });

  it('does not lose case, operators, numbers or internal spaces in the matching key', () => {
    const now = attempt('treni', 'Confronta A e B', 'A > B');
    for (const text of ['A < B', 'A > b', 'A >= B', 'A  > B']) {
      expect(recentErrors([now, attempt('prezzi', 'Confronta A e B', text)], 10)).toEqual([observed]);
    }
    expect(recentErrors([attempt('treni', '1', '23'), attempt('prezzi', '12', '3')], 10)).toEqual([observed]);
    expect(recentErrors([attempt('treni', 'unità'), attempt('prezzi', ' unita\u0300 ', ` ${error} `)], 10)).toEqual([repeated]);
  });

  it('ignores legacy and off-criterion claims, blanks, missing links and assertions about a met criterion', () => {
    const entry = { text: error, quote: 'Stessa dispersione' };
    for (const misconceptions of [[entry], [{ ...entry, criterionId: null }],
      ...['m', 'assente', ''].map((criterionId) => [{ ...entry, criterionId }]),
      [{ ...entry, criterionId: 'c-treni', quote: ' ' }], [{ ...entry, criterionId: 'c-treni', text: ' ' }], []]) {
      const current = { ...latest, review: { ...latest.review!, misconceptions } };
      expect(recentErrors([current, before], 10)).toEqual([]);
    }
    const linked = { ...latest, review: { ...latest.review!, misconceptions: [
      { ...entry, criterionId: null }, { ...entry, criterionId: 'c-treni' },
    ] } };
    expect(recentErrors([linked, before], 10)).toEqual([{ ...repeated, misconceptionIndex: 1 }]);
  });

  it('keeps focus on the first missed point, and recognizes a previous observation even if that was not its first miss', () => {
    const missed = { id: 'm', met: false };
    const first = { id: 'm', text: 'Calcola la media' };
    const another = { ...before, review: { ...before.review!, rubric: [first, before.review!.rubric[0]!],
      criteria: [before.review!.criteria[0]!, missed] } };
    expect(recentErrors([another, latest], 10)).toEqual([]);
    expect(recentErrors([latest, another], 10)).toEqual([repeated]);
    const ambiguous = { ...latest, review: { ...latest.review!, rubric: [latest.review!.rubric[0]!, { ...first, text: rule }] } };
    expect(recentErrors([ambiguous, before], 10)).toEqual([]);
  });

  it('does not use ambiguous points or assign another point’s observation to this one', () => {
    const ambiguous = (row: ErrorAttempt) => ({ ...row, review: { ...row.review!,
      rubric: [row.review!.rubric[0]!, { id: 'm', text: rule }] } });
    expect(recentErrors([latest, ambiguous(before)], 1)).toEqual([observed]);
    expect(recentErrors([latest, ambiguous(hit), before], 1)).toEqual([repeated]);
    const claim = before.review!.misconceptions[0]!;
    for (const entry of [{ ...claim, criterionId: 'm' }, { ...claim, criterionId: null }, { quote: claim.quote, text: claim.text }]) {
      const other = { ...before, review: { ...before.review!, misconceptions: [entry] } };
      expect(recentErrors([latest, other], 1)).toEqual([observed]);
    }
    const second = { ...before, review: { ...before.review!, misconceptions: [{ ...claim, text: 'Confuses units' }, claim] } };
    expect(recentErrors([latest, second], 1)).toEqual([repeated]);
  });

  it('keeps the intervening success on its own target when encounters are interleaved', () => {
    const other = { ...attempt('other'), targetId: 'u' };
    const prior = { ...attempt('prior'), targetId: 'u' };
    expect(recentErrors([latest, other, hit, prior, before], 2)).toEqual([returned,
      { ...repeated, targetId: 'u', evidenceId: 'other', criterionId: 'c-other', previousEvidenceId: 'prior' }]);
  });
});
