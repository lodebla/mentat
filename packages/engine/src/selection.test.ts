import { describe, expect, it } from 'vitest';

import {
  PRODUCTIVE_DIFFICULTY_POLICY_VERSION,
  recordSelectionBlock,
  selectProductiveExercise,
  studyExerciseLevel,
} from './index.js';
import type {
  ExerciseItem,
  ExerciseSelectionInput,
  ExerciseSelectionItem,
  Evidence,
} from './index.js';

const now = new Date('2026-11-12T12:00:00.000Z');

function item(
  itemId: string,
  difficultyBand: ExerciseItem['difficultyBand'],
  options: {
    readonly level?: 1 | 2 | 3;
    readonly memoryMeasurement?: 'recall' | 'none';
    readonly knowledgeTarget?: string;
    readonly targetRevision?: number;
    readonly status?: ExerciseItem['status'];
  } = {},
): ExerciseSelectionItem {
  const level = options.level ?? 2;
  const memoryMeasurement = level === 2 ? options.memoryMeasurement ?? 'none' : 'none';
  const common = {
    itemId,
    knowledgeTarget: options.knowledgeTarget ?? 'target-1',
    targetRevision: options.targetRevision ?? 1,
    level,
    memoryMeasurement,
    difficultyBand,
    prompt: 'Explain the selected idea.',
    estimatedDurationSeconds: 60,
    version: 1,
    status: options.status ?? 'validated',
  };
  if (level === 2) {
    const measurement = memoryMeasurement === 'recall' ? 'recall' as const : undefined;
    return {
      item: {
        ...common,
        type: 'open_short',
        referenceAnswer: 'A concise reference answer.',
        evaluation: {
          criteria: [
            { id: 'c1', text: 'Identifies the principle.', ...(measurement ? { measurement } : {}) },
            { id: 'c2', text: 'Connects the principle to the outcome.', ...(measurement ? { measurement } : {}) },
          ],
        },
      },
      poolItemVersion: 'item-v1',
    };
  }
  return {
    item: {
      ...common,
      memoryMeasurement: 'none',
      type: 'multiple_choice',
      options: [
        { id: 'o1', text: 'The correct answer.', correct: true },
        { id: 'o2', text: 'A distractor.', correct: false },
      ],
    },
    poolItemVersion: 'item-v1',
  };
}

function evidence(overrides: Partial<Evidence> = {}): Evidence {
  return {
    id: 'e1',
    administrationId: 'exercise-1',
    poolItemId: 'old-item',
    poolItemVersion: 'item-v1',
    targetId: 'target-1',
    targetRevision: '1',
    snapshotId: null,
    level: 2,
    administrationType: 'exercise',
    response: 'answer',
    verdict: 'partial',
    answeredAt: '2026-11-11T12:00:00.000Z',
    recordedAt: '2026-11-11T12:00:01.000Z',
    sequence: 1,
    afterClarification: false,
    perceivedDifficulty: null,
    reviewerVersion: null,
    engineVersion: 'exercise-engine-v1',
    policyVersion: 'productive-difficulty-v1',
    ...overrides,
  };
}

function input(overrides: Partial<ExerciseSelectionInput> = {}): ExerciseSelectionInput {
  return {
    targetId: 'target-1',
    targetRevision: '1',
    level: 2,
    source: 'tutor_study',
    now,
    items: [item('easy', 'easy'), item('middle', 'intermediate'), item('hard', 'hard')],
    evidence: [],
    validityEvents: [],
    learnerMessages: [],
    learnerRequest: null,
    lastExercise: null,
    helpSinceEvidence: [],
    memory: null,
    eloRating: null,
    targetNeedsEvidence: true,
    blockedPreparations: { interactive: false, bands: [] },
    ...overrides,
  };
}

describe('selectProductiveExercise', () => {
  it('starts at the intermediate band when there is no eligible evidence', () => {
    expect(selectProductiveExercise(input())).toMatchObject({
      status: 'selected',
      candidate: { itemId: 'middle' },
      requestedBand: 'intermediate',
      selectedBand: 'intermediate',
      ruleApplied: 'initial_intermediate',
      policyVersion: PRODUCTIVE_DIFFICULTY_POLICY_VERSION,
    });
  });

  it('serves a pretest only a probe, starting with no history at the easy band; a short easy ordinary item is never one', () => {
    const probe = (itemId: string, band: ExerciseItem['difficultyBand']): ExerciseSelectionItem => ({ ...item(itemId, band), probe: true });
    const pretest = (items: ExerciseSelectionItem[]) => selectProductiveExercise(input({ source: 'code_selected', pretest: true, items }));
    expect(pretest([item('short-easy', 'easy'), probe('probe-middle', 'intermediate'), probe('probe-easy', 'easy')])).toMatchObject({
      status: 'selected',
      candidate: { itemId: 'probe-easy' },
      requestedBand: 'easy',
      selectedBand: 'easy',
      ruleApplied: 'initial_easy_pretest',
    });
    // Only ordinary items, whatever their band and duration: the pretest waits for a probe of its own.
    expect(pretest([item('short-easy', 'easy'), item('middle', 'intermediate')])).toMatchObject({
      status: 'preparation_required',
      requestedBand: 'easy',
      preparation: { difficultyBand: 'easy', priority: 'interactive' },
    });
  });

  it('never serves a probe to a study exercise, a check or a review', () => {
    const probes = [{ ...item('probe-easy', 'easy'), probe: true }, { ...item('probe-middle', 'intermediate'), probe: true }];
    for (const source of ['tutor_study', 'code_selected', 'review'] as const) {
      expect(selectProductiveExercise(input({ source, items: probes }))).toMatchObject({ status: 'preparation_required' });
      expect(selectProductiveExercise(input({ source, items: [...probes, item('ordinary', 'easy')] }))).toMatchObject({ status: 'selected', candidate: { itemId: 'ordinary' } });
    }
  });

  it('raises one band after a pass declared easy and only uses the item band as its base', () => {
    const result = selectProductiveExercise(input({
      items: [
        item('old-easy', 'easy'),
        item('easy', 'easy'),
        item('middle', 'intermediate'),
        item('hard', 'hard'),
      ],
      evidence: [evidence({
        id: 'easy-pass',
        poolItemId: 'old-easy',
        verdict: 'pass',
        perceivedDifficulty: 'easy',
      })],
    }));

    expect(result).toMatchObject({
      status: 'selected',
      candidate: { itemId: 'middle' },
      requestedBand: 'intermediate',
      ruleApplied: 'easy_pass_increases_band',
    });
  });
  it('requires the exact historical item version when deriving the prior band', () => {
    const result = selectProductiveExercise(input({
      items: [
        { ...item('old-easy', 'easy'), poolItemVersion: 'item-v2' },
        item('middle', 'intermediate'),
      ],
      evidence: [evidence({
        poolItemId: 'old-easy',
        verdict: 'pass',
        perceivedDifficulty: 'easy',
      })],
    }));

    expect(result).toMatchObject({
      status: 'blocked',
      reason: 'history_item_missing',
      requestedBand: null,
      ruleApplied: 'history_item_missing',
    });
  });


  it.each([
    ['a hard pass', 'pass', 'very_hard', 'pass_keeps_band'],
    ['an effortful pass', 'pass', 'effortful', 'pass_keeps_band'],
    ['a pass with no difficulty report', 'pass', null, 'pass_keeps_band'],
    ['a partial despite easy perception', 'partial', 'easy', 'non_pass_keeps_band'],
    ['a fail despite easy perception', 'fail', 'easy', 'non_pass_keeps_band'],
  ] as const)('keeps band B after %s', (_description, verdict, perceivedDifficulty, ruleApplied) => {
    const result = selectProductiveExercise(input({
      items: [item('old-middle', 'intermediate'), item('middle', 'intermediate')],
      evidence: [evidence({
        poolItemId: 'old-middle',
        verdict,
        perceivedDifficulty,
      })],
    }));

    expect(result).toMatchObject({ status: 'selected', requestedBand: 'intermediate', ruleApplied });
  });

  it('uses the last three active cross-session facts without a time limit and excludes invalid or unmeasured facts', () => {
    const facts = [
      evidence({ id: 'contested', poolItemId: 'old-hard', verdict: 'fail', answeredAt: '2019-01-01T00:00:00.000Z', sequence: 1 }),
      evidence({ id: 'invalidated', poolItemId: 'old-hard', verdict: 'fail', answeredAt: '2020-01-01T00:00:00.000Z', sequence: 2 }),
      evidence({ id: 'clarified', poolItemId: 'old-hard', verdict: 'fail', answeredAt: '2021-01-01T00:00:00.000Z', sequence: 3, afterClarification: true }),
      evidence({ id: 'technical', poolItemId: 'old-hard', verdict: 'technical_failure', answeredAt: '2022-01-01T00:00:00.000Z', sequence: 4 }),
      evidence({ id: 'active-old', poolItemId: 'old-hard', verdict: 'fail', answeredAt: '2023-01-01T00:00:00.000Z', sequence: 5 }),
      evidence({ id: 'active-middle', poolItemId: 'old-hard', verdict: 'partial', answeredAt: '2024-01-01T00:00:00.000Z', sequence: 6 }),
      evidence({ id: 'active-latest', poolItemId: 'old-hard', verdict: 'fail', answeredAt: '2025-01-01T00:00:00.000Z', sequence: 7 }),
    ];
    const result = selectProductiveExercise(input({
      items: [item('old-hard', 'hard'), item('hard', 'hard')],
      evidence: facts,
      validityEvents: [
        { eventId: 'contest', evidenceId: 'contested', sequence: 8, occurredAt: '2026-01-01T00:00:00.000Z', type: 'contested', reason: 'reported' },
        { eventId: 'invalidate', evidenceId: 'invalidated', sequence: 9, occurredAt: '2026-01-01T00:00:00.000Z', type: 'invalidated', reason: 'incorrect item' },
      ],
    }));

    expect(result).toMatchObject({
      status: 'blocked',
      reason: 'persistent_error',
      recentEvidenceIds: ['active-old', 'active-middle', 'active-latest'],
      requestedBand: 'hard',
    });
  });

  it('counts «Non lo so» in the recent window as a fail', () => {
    const result = selectProductiveExercise(input({
      items: [item('old-hard', 'hard'), item('hard', 'hard')],
      evidence: [
        evidence({ id: 'answered', poolItemId: 'old-hard', verdict: 'fail', answeredAt: '2025-01-01T00:00:00.000Z', sequence: 1 }),
        evidence({ id: 'dont-know', poolItemId: 'old-hard', verdict: 'dont_know', answeredAt: '2025-02-01T00:00:00.000Z', sequence: 2 }),
      ],
    }));

    expect(result).toMatchObject({ status: 'blocked', reason: 'persistent_error', recentEvidenceIds: ['answered', 'dont-know'] });
  });

  it.each([
    ['more_challenge', 'hard', 'learner_more_challenge'],
    ['consolidate', 'easy', 'learner_consolidate'],
    ['less_load', 'easy', 'learner_less_load'],
  ] as const)('applies the verified %s learner request', (kind, expectedBand, ruleApplied) => {
    const result = selectProductiveExercise(input({
      items: [item('old-middle', 'intermediate'), ...input().items],
      evidence: [evidence({ poolItemId: 'old-middle', verdict: 'fail' })],
      learnerRequest: { kind, quote: 'a bigger challenge' },
      learnerMessages: [
        { role: 'tutor', content: 'A bigger challenge might help.', sequence: 2 },
        { role: 'learner', content: 'Please give me a BIGGER challenge!', sequence: 3 },
      ],
      lastExercise: { itemId: 'old-middle', sequence: 1 },
    }));

    expect(result).toMatchObject({ status: 'selected', requestedBand: expectedBand, ruleApplied });
  });

  it('ignores a request whose quote is absent from learner messages after the last exercise', () => {
    const result = selectProductiveExercise(input({
      items: [item('old-hard', 'hard'), ...input().items],
      evidence: [evidence({ poolItemId: 'old-hard', verdict: 'pass', perceivedDifficulty: 'very_hard' })],
      learnerRequest: { kind: 'less_load', quote: 'I need a break' },
      learnerMessages: [
        { role: 'learner', content: 'I need a break.', sequence: 1 },
        { role: 'tutor', content: 'I need a break.', sequence: 3 },
        { role: 'learner', content: 'Not that request.', sequence: 4 },
      ],
      lastExercise: { itemId: 'old-hard', sequence: 2 },
    }));

    expect(result).toMatchObject({
      status: 'selected',
      requestedBand: 'hard',
      ruleApplied: 'pass_keeps_band',
      learnerRequest: { status: 'ignored', reason: 'quote_not_found' },
      notes: ['learner_request_quote_not_found'],
    });
  });

  it('blocks Tutor exercises after two consecutive non-passes until relevant help or a verified request', () => {
    const previous = evidence({
      id: 'previous-fail',
      poolItemId: 'old-middle',
      verdict: 'fail',
      answeredAt: '2026-11-10T12:00:00.000Z',
      sequence: 1,
    });
    const latest = evidence({
      id: 'latest-partial',
      poolItemId: 'old-middle',
      verdict: 'partial',
      answeredAt: '2026-11-11T12:00:00.000Z',
      sequence: 2,
    });
    const base = input({
      items: [item('old-middle', 'intermediate'), ...input().items],
      evidence: [previous, latest],
      lastExercise: { itemId: 'old-middle', sequence: 2 },
    });

    expect(selectProductiveExercise(base)).toMatchObject({
      status: 'blocked',
      reason: 'persistent_error',
      ruleApplied: 'persistent_error_blocked',
      recentEvidenceIds: ['previous-fail', 'latest-partial'],
    });

    expect(selectProductiveExercise({
      ...base,
      helpSinceEvidence: [
        { targetId: 'other-target', kind: 'explain', afterEvidenceId: 'latest-partial' },
        { targetId: 'target-1', kind: 'artifact', afterEvidenceId: 'previous-fail' },
      ],
    })).toMatchObject({ status: 'blocked', reason: 'persistent_error' });
    expect(selectProductiveExercise({
      ...base,
      helpSinceEvidence: [{ targetId: 'target-1', kind: 'explain', afterEvidenceId: 'latest-partial' }],
    })).toMatchObject({
      status: 'selected',
      requestedBand: 'intermediate',
      ruleApplied: 'persistent_error_after_help_keeps_band',
      notes: ['persistent_error_cleared_by_help'],
    });
    expect(selectProductiveExercise({
      ...base,
      learnerRequest: { kind: 'less_load', quote: 'less load' },
      learnerMessages: [{ role: 'learner', content: 'Please give me less load.', sequence: 3 }],
    })).toMatchObject({
      status: 'selected',
      requestedBand: 'easy',
      notes: ['persistent_error_cleared_by_request'],
    });
  });

  it('does not block a code-selected trial after persistent errors', () => {
    const result = selectProductiveExercise(input({
      source: 'code_selected',
      items: [item('old-middle', 'intermediate'), ...input().items],
      evidence: [
        evidence({ id: 'e1', poolItemId: 'old-middle', verdict: 'fail', sequence: 1 }),
        evidence({ id: 'e2', poolItemId: 'old-middle', verdict: 'partial', sequence: 2 }),
      ],
    }));

    expect(result.status).toBe('selected');
  });

  it('prefers recall items for an overdue L2 review and records when no recall is available', () => {
    const memory = {
      targetId: 'target-1',
      targetRevision: '1',
      status: 'scheduled',
      dueAt: '2026-11-12T11:59:00.000Z',
      lastRecallAt: '2026-10-12T12:00:00.000Z',
      supportEvidenceIds: ['memory-evidence'],
      schedulerVersion: 'fsrs-v1',
    } as const;

    expect(selectProductiveExercise(input({
      memory,
      items: [
        item('ordinary-middle', 'intermediate'),
        item('recall-easy', 'easy', { memoryMeasurement: 'recall' }),
      ],
    }))).toMatchObject({ status: 'selected', candidate: { itemId: 'recall-easy' }, selectedBand: 'easy' });

    expect(selectProductiveExercise(input({
      memory,
      items: [item('ordinary-middle', 'intermediate')],
    }))).toMatchObject({
      status: 'selected',
      candidate: { itemId: 'ordinary-middle' },
      notes: ['recall_not_measured'],
    });
  });

  it('keeps Tutor-requested L1 and L3 levels when a review is overdue', () => {
    for (const level of [1, 3] as const) {
      const result = selectProductiveExercise(input({
        level,
        memory: {
          targetId: 'target-1',
          targetRevision: '1',
          status: 'scheduled',
          dueAt: '2026-11-12T11:59:00.000Z',
          lastRecallAt: '2026-10-12T12:00:00.000Z',
          supportEvidenceIds: ['memory-evidence'],
          schedulerVersion: 'fsrs-v1',
        },
        items: [item(`level-${level}`, 'intermediate', { level })],
      }));

      expect(result).toMatchObject({
        status: 'selected',
        candidate: { itemId: `level-${level}`, level },
        notes: ['recall_due_ignored_for_level'],
      });
    }
  });

  it('filters retired, wrong-revision, wrong-level, wrong-target, and just-administered items', () => {
    const result = selectProductiveExercise(input({
      lastExercise: { itemId: 'just-used', sequence: 7 },
      items: [
        item('retired', 'intermediate', { status: 'retired' }),
        item('wrong-revision', 'intermediate', { targetRevision: 2 }),
        item('wrong-level', 'intermediate', { level: 1 }),
        item('wrong-target', 'intermediate', { knowledgeTarget: 'other-target' }),
        item('just-used', 'intermediate'),
        item('available', 'intermediate'),
      ],
    }));

    expect(result).toMatchObject({ status: 'selected', candidate: { itemId: 'available' } });
  });

  it('reviews the least recently used item and breaks equal recency by ID', () => {
    const result = selectProductiveExercise(input({
      source: 'review',
      items: [
        item('z-recent', 'intermediate'),
        item('b-tie', 'intermediate'),
        item('a-tie', 'intermediate'),
      ],
      evidence: [
        evidence({ id: 'recent', poolItemId: 'z-recent', answeredAt: '2026-11-10T12:00:00.000Z' }),
        evidence({ id: 'tie-b', poolItemId: 'b-tie', answeredAt: '2026-11-09T12:00:00.000Z' }),
        evidence({ id: 'tie-a', poolItemId: 'a-tie', answeredAt: '2026-11-09T12:00:00.000Z' }),
      ],
    }));

    expect(result).toMatchObject({ status: 'selected', candidate: { itemId: 'a-tie' } });
  });

  it('falls back to the nearest available band and requests background preparation for the empty band', () => {
    const result = selectProductiveExercise(input({
      items: [item('hard', 'hard'), item('easy', 'easy')],
    }));

    expect(result).toMatchObject({
      status: 'selected',
      candidate: { itemId: 'easy' },
      requestedBand: 'intermediate',
      selectedBand: 'easy',
      notes: ['difficulty_band_unavailable'],
      preparation: {
        targetId: 'target-1',
        targetRevision: '1',
        level: 2,
        difficultyBand: 'intermediate',
        priority: 'background',
      },
    });
  });

  it('requests interactive preparation when no eligible item remains', () => {
    expect(selectProductiveExercise(input({ items: [] }))).toMatchObject({
      status: 'preparation_required',
      preparation: {
        targetId: 'target-1',
        targetRevision: '1',
        level: 2,
        difficultyBand: 'intermediate',
        priority: 'interactive',
      },
    });
  });

  it('records Elo without letting a high rating change the requested band', () => {
    const ordinary = selectProductiveExercise(input());
    const highElo = selectProductiveExercise(input({ eloRating: 2500 }));

    expect(highElo).toMatchObject({
      status: 'selected',
      requestedBand: 'intermediate',
      ruleApplied: 'initial_intermediate',
      observedEloRating: 2500,
    });
    expect(highElo.status === 'selected' && ordinary.status === 'selected'
      ? highElo.candidate.itemId
      : null).toBe(ordinary.status === 'selected' ? ordinary.candidate.itemId : null);
  });

  describe('at the hard ceiling', () => {
    // The last pass was declared easy on a hard item: the policy wants a hard item the learner has not seen.
    const easyPassOnHard = evidence({ id: 'hard-pass', poolItemId: 'hard-old', verdict: 'pass', perceivedDifficulty: 'easy' });

    it('prefers a hard item never shown over one shown without an outcome, whatever their identifiers', () => {
      const result = selectProductiveExercise(input({
        items: [item('hard-old', 'hard'), item('a-shown', 'hard'), item('z-new', 'hard')],
        evidence: [easyPassOnHard],
        seenItemIds: ['hard-old', 'a-shown'],
      }));
      expect(result).toMatchObject({ status: 'selected', selectedBand: 'hard', candidate: { itemId: 'z-new' } });
    });

    it('prefers a hard item never seen over the ones already used', () => {
      const result = selectProductiveExercise(input({
        items: [item('hard-old', 'hard'), item('hard-new', 'hard'), item('middle', 'intermediate')],
        evidence: [easyPassOnHard],
      }));
      expect(result).toMatchObject({ status: 'selected', candidate: { itemId: 'hard-new' }, requestedBand: 'hard', selectedBand: 'hard', availability: 'requested_band', preparation: null });
    });

    it('declares the empty-band fallback and asks for a new hard item while the target still lacks evidence, never reusing a seen one', () => {
      const result = selectProductiveExercise(input({
        items: [item('hard-old', 'hard'), item('middle', 'intermediate')],
        evidence: [easyPassOnHard],
      }));
      expect(result).toMatchObject({
        status: 'selected', candidate: { itemId: 'middle' }, requestedBand: 'hard', selectedBand: 'intermediate', availability: 'band_unavailable',
        notes: ['difficulty_band_unavailable'], preparation: { difficultyBand: 'hard', priority: 'background' },
      });
    });

    it('counts an item shown without an outcome as seen', () => {
      const result = selectProductiveExercise(input({
        items: [item('hard-shown', 'hard'), item('middle-passed', 'intermediate'), item('middle', 'intermediate')],
        evidence: [evidence({ id: 'pass-middle', poolItemId: 'middle-passed', verdict: 'pass', perceivedDifficulty: 'easy' })],
        seenItemIds: ['middle-passed', 'hard-shown'],
      }));
      expect(result).toMatchObject({ status: 'selected', candidate: { itemId: 'middle' }, availability: 'band_unavailable', preparation: { difficultyBand: 'hard' } });
    });

    it('asks for an interactive preparation when only seen hard items are left', () => {
      expect(selectProductiveExercise(input({ items: [item('hard-old', 'hard')], evidence: [easyPassOnHard] }))).toMatchObject({
        status: 'preparation_required', availability: 'no_eligible_item', preparation: { difficultyBand: 'hard', priority: 'interactive' },
      });
    });

    it('generates nothing when the target already has the evidence it needs: the choice moves to another band, or to nothing', () => {
      const satisfied = { targetNeedsEvidence: false, evidence: [easyPassOnHard] };
      expect(selectProductiveExercise(input({ ...satisfied, items: [item('hard-old', 'hard'), item('middle', 'intermediate')] }))).toMatchObject({
        status: 'selected', candidate: { itemId: 'middle' }, availability: 'no_new_item', notes: ['no_new_item'], preparation: null,
      });
      expect(selectProductiveExercise(input({ ...satisfied, items: [item('hard-old', 'hard')] }))).toMatchObject({
        status: 'blocked', reason: 'no_new_item', availability: 'no_new_item',
      });
    });

    it('records a block as it records a selection: the audit fields and the reason, with no item and no Elo', () => {
      const blocked = selectProductiveExercise(input({ targetNeedsEvidence: false, evidence: [easyPassOnHard], items: [item('hard-old', 'hard')] }));
      if (blocked.status !== 'blocked') throw new Error('The decision was expected to block.');
      const record = recordSelectionBlock(blocked);
      expect(record).toMatchObject({ policyVersion: PRODUCTIVE_DIFFICULTY_POLICY_VERSION, targetId: 'target-1', availability: 'no_new_item', ruleApplied: blocked.ruleApplied, notes: ['no_new_item'], blockedReason: 'no_new_item' });
      expect(record).not.toHaveProperty('status');
      expect(record).not.toHaveProperty('reason');
      expect(record).not.toHaveProperty('observedEloRating');
      expect(record.recentEvidenceIds).toEqual(blocked.recentEvidenceIds);
    });

    it('records the two signals its notes cannot tell: whether the review was due and whether the hard ceiling was reached', () => {
      const ceiling = selectProductiveExercise(input({ items: [item('hard-old', 'hard'), item('middle', 'intermediate')], evidence: [easyPassOnHard] }));
      expect(ceiling).toMatchObject({ hardCeiling: true, recallDue: false });
      const open = selectProductiveExercise(input({ items: [item('hard-old', 'hard'), item('hard-new', 'hard'), item('middle', 'intermediate')], evidence: [easyPassOnHard] }));
      expect(open).toMatchObject({ hardCeiling: false });
      const due = selectProductiveExercise(input({ items: [item('recall', 'intermediate', { memoryMeasurement: 'recall' }), item('plain', 'intermediate')], memory: { status: 'scheduled', targetId: 'target-1', targetRevision: '1', dueAt: '2026-11-12T11:59:00.000Z', lastRecallAt: '2026-10-12T12:00:00.000Z', supportEvidenceIds: ['memory-evidence'], schedulerVersion: 'fsrs-v1' } }));
      expect(due).toMatchObject({ recallDue: true });
    });

    it('asks a recall item first at level 2 until one answer has measured the recall of the target', () => {
      const recall = { memoryMeasurement: 'recall' as const };
      // No memory yet: only a recall item gives the target a review date, so it is chosen inside the band of the request.
      expect(selectProductiveExercise(input({ items: [item('plain', 'intermediate'), item('recall', 'intermediate', recall)] })))
        .toMatchObject({ status: 'selected', candidate: { itemId: 'recall' }, recallDue: false, notes: [] });
      // With no recall item in the chosen band, the recall item of the nearest band is chosen, and the move is noted.
      expect(selectProductiveExercise(input({ items: [item('plain', 'intermediate'), item('recall-easy', 'easy', recall)] })))
        .toMatchObject({ status: 'selected', candidate: { itemId: 'recall-easy' }, selectedBand: 'easy', availability: 'requested_band', notes: ['first_recall_outside_band'] });
      // It never brings back a seen item either: with the only recall item seen, the new plain item is chosen.
      expect(selectProductiveExercise(input({ seenItemIds: ['recall'], items: [item('plain', 'intermediate'), item('recall', 'intermediate', recall)] })))
        .toMatchObject({ status: 'selected', candidate: { itemId: 'plain' } });
      // With no recall item the choice is the ordinary one, and nothing is noted: no review was due.
      expect(selectProductiveExercise(input({ items: [item('plain', 'intermediate')] })))
        .toMatchObject({ status: 'selected', candidate: { itemId: 'plain' }, notes: [] });
      // Once a recall was measured and its review is not due, the band decides again.
      const measured = { status: 'scheduled' as const, targetId: 'target-1', targetRevision: '1', dueAt: '2026-12-12T12:00:00.000Z', lastRecallAt: '2026-11-11T12:00:00.000Z', supportEvidenceIds: ['memory-evidence'], schedulerVersion: 'fsrs-v1' };
      expect(selectProductiveExercise(input({ memory: measured, items: [item('plain', 'intermediate'), item('recall-easy', 'easy', recall)] })))
        .toMatchObject({ status: 'selected', candidate: { itemId: 'plain' }, recallDue: false });
    });

    it('serves a direct request as before even when the target is satisfied: only the Tutor study stops at the ceiling', () => {
      expect(selectProductiveExercise(input({ source: 'code_selected', targetNeedsEvidence: false, evidence: [easyPassOnHard], items: [item('hard-old', 'hard')] }))).toMatchObject({
        status: 'preparation_required', availability: 'no_eligible_item', preparation: { difficultyBand: 'hard', priority: 'interactive' },
      });
    });

    it('tells an unavailable preparation apart: the fallback is declared, nothing is queued and no seen item returns', () => {
      const blocked = { blockedPreparations: { interactive: true, bands: ['hard' as const] }, evidence: [easyPassOnHard] };
      expect(selectProductiveExercise(input({ ...blocked, items: [item('hard-old', 'hard'), item('middle', 'intermediate')] }))).toMatchObject({
        status: 'selected', candidate: { itemId: 'middle' }, availability: 'band_unavailable', notes: ['difficulty_band_unavailable', 'verification_unavailable'], preparation: null,
      });
      expect(selectProductiveExercise(input({ ...blocked, items: [item('hard-old', 'hard')] }))).toMatchObject({
        status: 'blocked', reason: 'verification_unavailable', availability: 'verification_unavailable',
      });
    });

    it('applies the same ceiling to a verified request for more challenge', () => {
      const result = selectProductiveExercise(input({
        items: [item('hard-old', 'hard'), item('middle', 'intermediate')],
        evidence: [evidence({ id: 'hard-fail', poolItemId: 'hard-old', verdict: 'partial' })],
        learnerMessages: [{ role: 'learner', content: 'Voglio più sfida', sequence: 3 }],
        learnerRequest: { kind: 'more_challenge', quote: 'più sfida' },
        lastExercise: { itemId: 'other', sequence: 1 },
      }));
      expect(result).toMatchObject({ requestedBand: 'hard', ruleApplied: 'learner_more_challenge', selectedBand: 'intermediate', preparation: { difficultyBand: 'hard' } });
    });
  });

  it('keeps an overdue L2 review a recall exercise whatever the request or the rating say', () => {
    const memory = { targetId: 'target-1', targetRevision: '1', status: 'scheduled' as const, dueAt: '2026-11-12T11:00:00.000Z', lastRecallAt: '2026-11-01T11:00:00.000Z', supportEvidenceIds: [], schedulerVersion: 'fsrs-v1' };
    const result = selectProductiveExercise(input({
      memory, eloRating: 2400,
      items: [item('recall-middle', 'intermediate', { memoryMeasurement: 'recall' }), item('plain-hard', 'hard'), item('plain-middle', 'intermediate')],
      learnerMessages: [{ role: 'learner', content: 'Più sfida, per favore', sequence: 3 }],
      learnerRequest: { kind: 'more_challenge', quote: 'Più sfida' },
      lastExercise: { itemId: 'other', sequence: 1 },
    }));
    expect(result).toMatchObject({ status: 'selected', candidate: { itemId: 'recall-middle', memoryMeasurement: 'recall' }, ruleApplied: 'learner_more_challenge' });
  });
});

describe('selectProductiveExercise for a review chosen by the plan (V03)', () => {
  const due = {
    targetId: 'target-1', targetRevision: '1', status: 'scheduled', dueAt: '2026-11-12T11:59:00.000Z', lastRecallAt: '2026-10-12T12:00:00.000Z',
    supportEvidenceIds: ['memory-evidence'], schedulerVersion: 'fsrs-v1',
  } as const;
  const lasting = (entry: ExerciseSelectionItem, seconds: number): ExerciseSelectionItem => ({ ...entry, item: { ...entry.item, estimatedDurationSeconds: seconds } });

  it('considers only recall items on a due L2 review and never falls back to ordinary ones', () => {
    expect(selectProductiveExercise(input({ source: 'review', memory: due, items: [item('ordinary-middle', 'intermediate')] })))
      .toMatchObject({ status: 'preparation_required', reason: 'no_eligible_item' });
    expect(selectProductiveExercise(input({
      source: 'review', memory: due,
      items: [item('ordinary-middle', 'intermediate'), item('recall-hard', 'hard', { memoryMeasurement: 'recall' })],
    }))).toMatchObject({ status: 'selected', candidate: { itemId: 'recall-hard' }, selectedBand: 'hard', availability: 'band_unavailable' });
  });

  it('serves a spaced hard recall as a last resort, but never repeats the immediately preceding item', () => {
    const hard = item('hard-old', 'hard', { memoryMeasurement: 'recall' });
    const review = input({
      source: 'review', memory: due, items: [hard],
      evidence: [evidence({ poolItemId: 'hard-old', verdict: 'pass', perceivedDifficulty: 'easy' })],
      lastExercise: { itemId: 'other', sequence: 2 },
    });
    expect(selectProductiveExercise(review)).toMatchObject({ status: 'selected', candidate: { itemId: 'hard-old' } });
    expect(selectProductiveExercise({ ...review, items: [hard, item('other-recall', 'easy', { memoryMeasurement: 'recall' })] }))
      .toMatchObject({ status: 'selected', candidate: { itemId: 'other-recall' } });
    expect(selectProductiveExercise({ ...review, lastExercise: { itemId: 'hard-old', sequence: 2 } })).toMatchObject({ status: 'preparation_required' });
  });

  it('applies the band and the learner request inside the recall group', () => {
    const result = selectProductiveExercise(input({
      source: 'review', memory: due,
      items: [item('ordinary-hard', 'hard'), item('recall-easy', 'easy', { memoryMeasurement: 'recall' }), item('recall-hard', 'hard', { memoryMeasurement: 'recall' })],
      learnerRequest: { kind: 'more_challenge', quote: 'più difficile' },
      learnerMessages: [{ role: 'learner', content: 'Vorrei qualcosa di più difficile', sequence: 2 }],
      lastExercise: { itemId: 'other', sequence: 1 },
    }));
    expect(result).toMatchObject({ status: 'selected', candidate: { itemId: 'recall-hard' }, ruleApplied: 'learner_more_challenge', requestedBand: 'hard' });
  });

  it('never selects an item that does not fit the time left', () => {
    expect(selectProductiveExercise(input({
      source: 'review', memory: due, maxDurationSeconds: 60,
      items: [lasting(item('recall-middle-long', 'intermediate', { memoryMeasurement: 'recall' }), 120), lasting(item('recall-easy-short', 'easy', { memoryMeasurement: 'recall' }), 45)],
    }))).toMatchObject({ status: 'selected', candidate: { itemId: 'recall-easy-short' } });
    expect(selectProductiveExercise(input({
      source: 'review', memory: due, maxDurationSeconds: 30,
      items: [lasting(item('recall-easy-short', 'easy', { memoryMeasurement: 'recall' }), 45)],
    }))).toMatchObject({ status: 'preparation_required', reason: 'no_eligible_item' });
  });

  it('keeps proposing the planned review after two errors on the target', () => {
    const result = selectProductiveExercise(input({
      source: 'review', memory: due,
      items: [item('old-recall', 'intermediate', { memoryMeasurement: 'recall' }), item('recall-middle', 'intermediate', { memoryMeasurement: 'recall' })],
      evidence: [
        evidence({ id: 'e1', poolItemId: 'old-recall', verdict: 'fail', sequence: 1 }),
        evidence({ id: 'e2', poolItemId: 'old-recall', verdict: 'partial', sequence: 2 }),
      ],
    }));
    expect(result).toMatchObject({ status: 'selected', candidate: { itemId: 'recall-middle' } });
  });
});

describe('studyExerciseLevel', () => {
  const ladder = (requiredLevel: 2 | 3, facts: readonly Evidence[], validityEvents: ExerciseSelectionInput['validityEvents'] = [], pretestVerified = false) =>
    studyExerciseLevel({ targetId: 'target-1', targetRevision: '1', requiredLevel, evidence: facts, validityEvents, now, pretestVerified });
  const pass = (id: string, level: 1 | 2 | 3, overrides: Partial<Evidence> = {}) => evidence({ id, level, verdict: 'pass', ...overrides });

  it('starts at level 1 and climbs one level per valid pass up to the required level', () => {
    expect(ladder(3, [])).toBe(1);
    expect(ladder(3, [pass('p1', 1)])).toBe(2);
    expect(ladder(3, [pass('p1', 1), pass('p2', 2)])).toBe(3);
    expect(ladder(2, [pass('p1', 1), pass('p2', 2)])).toBe(2);
    expect(ladder(3, [pass('p1', 1), pass('p2', 2), pass('p3', 3)])).toBe(3);
  });

  it('starts above a study or deferred-review pass at level 2 that skipped level 1', () => {
    expect(ladder(3, [pass('study', 2)])).toBe(3);
    expect(ladder(2, [pass('study', 2)])).toBe(2);
    expect(ladder(3, [pass('deferred', 2, { administrationType: 'deferred_review' })])).toBe(3);
  });

  it('never counts a pretest pass as the top; a concept the pretest verified starts its targets at level 2', () => {
    expect(ladder(3, [pass('pretest', 2, { administrationType: 'pretest' })])).toBe(1);
    expect(ladder(2, [pass('pretest', 2, { administrationType: 'pretest' })])).toBe(1);
    expect(ladder(3, [], [], true)).toBe(2);
    expect(ladder(2, [], [], true)).toBe(2);
    expect(ladder(3, [pass('pretest', 2, { administrationType: 'pretest' })], [], true)).toBe(2);
    // Above level 2 only a study pass lifts it.
    expect(ladder(3, [pass('study', 2)], [], true)).toBe(3);
  });

  it('never goes down after a non-pass', () => {
    expect(ladder(3, [pass('p1', 1), evidence({ id: 'f2', level: 2, verdict: 'fail', sequence: 2 }), evidence({ id: 'f3', level: 2, verdict: 'partial', sequence: 3 })])).toBe(2);
  });

  it('ignores passes that are not valid: another target or revision, after a clarification, contested, not yet answered', () => {
    expect(ladder(3, [
      pass('other-target', 2, { targetId: 'target-2' }),
      pass('old-revision', 2, { targetRevision: '0' }),
      pass('clarified', 2, { afterClarification: true }),
      pass('contested', 2),
      pass('future', 2, { answeredAt: '2026-11-13T12:00:00.000Z' }),
    ], [{ eventId: 'v1', evidenceId: 'contested', sequence: 9, occurredAt: '2026-11-11T13:00:00.000Z', type: 'contested', reason: 'learner' }])).toBe(1);
  });
});

describe('passed items', () => {
  it('uses a linked pass for the next level, never as the history of a question on the linked target', () => {
    const linked = evidence({ targetId: 'side', administrationType: 'linked_criterion', verdict: 'pass' });
    const ask = input({ targetId: 'side', items: [item('fresh', 'intermediate', { knowledgeTarget: 'side' })], evidence: [linked] });
    expect(studyExerciseLevel({ ...ask, requiredLevel: 2, pretestVerified: false })).toBe(2);
    expect(selectProductiveExercise(ask)).toMatchObject({ status: 'selected', candidate: { itemId: 'fresh' }, recentEvidenceIds: [] });
  });

  it('reads the last trial, not a linked pass that would sort last', () => {
    const source = evidence({ id: 'a', level: 3 });
    const linked = evidence({ id: 'z', targetId: 'side', administrationType: 'linked_criterion', verdict: 'pass' });
    const task = item('old-item', 'intermediate');
    const fresh = item('fresh', 'intermediate');
    const result = selectProductiveExercise(input({ level: 3, items: [task, fresh].map((entry) => ({ ...entry, item: { ...entry.item, level: 3 as const } })),
      evidence: [linked, source], source: 'code_selected' }));
    expect(result).toMatchObject({ status: 'selected', candidate: { itemId: 'fresh' }, recentEvidenceIds: ['a'] });
  });

  it('never come back, whatever the outcome and whatever administered them; one shown without an answer may', () => {
    const result = selectProductiveExercise(input({
      source: 'code_selected',
      items: [item('passed-pretest', 'intermediate'), item('passed-study', 'intermediate'), item('failed', 'intermediate'), item('shown', 'intermediate')],
      seenItemIds: ['passed-pretest', 'passed-study', 'failed', 'shown'],
      evidence: [
        evidence({ id: 'e1', poolItemId: 'passed-pretest', verdict: 'pass', sequence: 1 }),
        evidence({ id: 'e2', poolItemId: 'passed-study', verdict: 'fail', sequence: 2 }),
        evidence({ id: 'e3', poolItemId: 'passed-study', verdict: 'pass', sequence: 3 }),
        evidence({ id: 'e4', poolItemId: 'failed', verdict: 'fail', sequence: 4 }),
      ],
    }));
    expect(result).toMatchObject({ status: 'selected', candidate: { itemId: 'shown' } });
  });

  it('leave the request as one with no candidate when every candidate was passed', () => {
    const result = selectProductiveExercise(input({
      source: 'code_selected',
      items: [item('passed', 'intermediate')],
      evidence: [evidence({ id: 'e1', poolItemId: 'passed', verdict: 'pass' })],
    }));
    expect(result).toMatchObject({ status: 'preparation_required', reason: 'no_eligible_item' });
  });

  it.each(['pass', 'partial', 'fail', 'dont_know'] as const)('are never offered as a copy after %s: a new one is asked for, or the block is said', (verdict) => {
    const done = { source: 'code_selected' as const, items: [item('done', 'intermediate')], evidence: [evidence({ id: 'e1', poolItemId: 'done', verdict })] };
    expect(selectProductiveExercise(input(done))).toMatchObject({ status: 'preparation_required', preparation: { priority: 'interactive' } });
    expect(selectProductiveExercise(input({ ...done, blockedPreparations: { interactive: true, bands: [] } }))).toMatchObject({ status: 'blocked', reason: 'verification_unavailable' });
    // A contested grade takes the evidence out of the estimates, not the solution out of the learner's memory.
    expect(selectProductiveExercise(input({ ...done,
      validityEvents: [{ eventId: 'v1', evidenceId: 'e1', sequence: 9, occurredAt: '2026-11-11T13:00:00.000Z', type: 'contested', reason: 'learner' }] })))
      .toMatchObject({ status: 'preparation_required' });
  });

  it('serve a pretest probe again when it was not passed', () => {
    const probe = { ...item('probe', 'easy'), probe: true };
    const ask = (verdict: Evidence['verdict']) => selectProductiveExercise(input({ source: 'code_selected', pretest: true, items: [probe],
      evidence: [evidence({ poolItemId: 'probe', verdict, administrationType: 'pretest' })] }));
    expect(ask('fail')).toMatchObject({ status: 'selected', candidate: { itemId: 'probe' } });
    expect(ask('pass')).toMatchObject({ status: 'preparation_required' });
  });

  it('stay eligible for a review: a spaced recall of the same item is legitimate', () => {
    const result = selectProductiveExercise(input({
      source: 'review',
      items: [item('passed', 'intermediate')],
      evidence: [evidence({ id: 'e1', poolItemId: 'passed', verdict: 'pass' })],
    }));
    expect(result).toMatchObject({ status: 'selected', candidate: { itemId: 'passed' } });
  });
});

describe('an answer «In parte»', () => {
  const missingPoints = { exerciseId: 'exercise-1', keptCriterionIds: ['c1'], missing: [{ id: 'c2', request: 'the selected idea' }] };
  const partial = evidence({ poolItemId: 'old', missingPoints });
  const ask = (overrides: Partial<ExerciseSelectionInput> = {}) => selectProductiveExercise(input({
    completion: true, items: [item('old', 'intermediate'), item('fresh', 'intermediate')], evidence: [partial], lastExercise: { itemId: 'old', sequence: 2 }, ...overrides }));

  it('is completed with the same question, only for its missing points, even right after it', () => {
    expect(ask()).toMatchObject({ status: 'selected', candidate: { itemId: 'old' }, completes: missingPoints, ruleApplied: 'completes_missing_points', preparation: null });
  });

  it('gives a new exercise when nothing precise is missing, or the learner moved on', () => {
    const fresh = { status: 'selected', candidate: { itemId: 'fresh' } };
    const plain = evidence({ poolItemId: 'old' });
    expect(ask({ evidence: [plain] })).toMatchObject(fresh);
    expect(ask({ completion: false })).toMatchObject(fresh);
    expect(ask({ items: [item('old', 'intermediate', { status: 'retired' }), item('fresh', 'intermediate')] })).toMatchObject(fresh);
    expect(ask({ validityEvents: [{ eventId: 'v1', evidenceId: 'e1', sequence: 9, occurredAt: '2026-11-11T13:00:00.000Z', type: 'contested', reason: 'learner' }] })).toMatchObject(fresh);
    expect(ask({ source: 'code_selected', evidence: [partial, evidence({ id: 'e2', poolItemId: 'old', verdict: 'dont_know', sequence: 3 })] })).toMatchObject(fresh);
    expect(ask({ learnerRequest: { kind: 'less_load', quote: 'something else' }, learnerMessages: [{ role: 'learner', content: 'Give me something else', sequence: 3 }] })).toMatchObject(fresh);
  });

  it('waits for an explanation after two misses in a row, like any other exercise of the Tutor', () => {
    const again = evidence({ id: 'e2', administrationId: 'exercise-2', poolItemId: 'old', sequence: 3, missingPoints });
    expect(ask({ evidence: [partial, again] })).toMatchObject({ status: 'blocked', reason: 'persistent_error' });
    expect(ask({ evidence: [partial, again], helpSinceEvidence: [{ targetId: 'target-1', kind: 'explain', afterEvidenceId: 'e2' }] })).toMatchObject({ status: 'selected', completes: missingPoints });
  });
});
