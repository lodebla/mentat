import { Type, type Static } from '@sinclair/typebox';

const Band = Type.Union([Type.Literal('easy'), Type.Literal('intermediate'), Type.Literal('hard')]);

export const TesterSelectionStepSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal('recent_window'), Type.Literal('learner_request'), Type.Literal('persistent_error'), Type.Literal('band'), Type.Literal('recall'),
      Type.Literal('fixed'), Type.Literal('hard_ceiling'), Type.Literal('availability'), Type.Literal('candidate'),
    ]),
    rule: Type.String({ minLength: 1 }),
    applied: Type.Boolean(),
    text: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

/** Why the code chose (or refused) a challenge, in the order the policy applied its rules; read from the decision stored before the outcome. */
const explanationFields = {
  policyVersion: Type.String({ minLength: 1 }),
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
  ruleApplied: Type.String({ minLength: 1 }),
  requestedBand: Type.Union([Band, Type.Null()]),
  selectedBand: Type.Optional(Band),
  availability: Type.Optional(Type.Union([Type.Literal('requested_band'), Type.Literal('band_unavailable'), Type.Literal('no_new_item'), Type.Literal('no_eligible_item'), Type.Literal('verification_unavailable')])),
  candidateItemId: Type.Optional(Type.String()),
  blockedReason: Type.Optional(Type.Union([Type.Literal('persistent_error'), Type.Literal('history_item_missing'), Type.Literal('no_new_item'), Type.Literal('verification_unavailable')])),
  learnerRequest: Type.Union([
    Type.Object({ status: Type.Literal('none') }, { additionalProperties: false }),
    Type.Object({ status: Type.Literal('verified'), kind: Type.String(), quote: Type.String() }, { additionalProperties: false }),
    /** The words of a quote that was not verified are the model's, not the learner's: they are not published. */
    Type.Object({ status: Type.Literal('ignored'), kind: Type.String(), quote: Type.Optional(Type.Literal('')), reason: Type.Literal('quote_not_found') }, { additionalProperties: false }),
  ]),
  notes: Type.Array(Type.String()),
  steps: Type.Array(TesterSelectionStepSchema),
};

export const TesterSelectionSchema = Type.Object(
  { exerciseId: Type.String(), shownAt: Type.String(), ...explanationFields },
  { additionalProperties: false },
);
/** A selection that ended in a block: no administration holds it, the decision is kept as a fact of its own. */
export const TesterSelectionBlockSchema = Type.Object(
  { blockId: Type.String(), decidedAt: Type.String(), tutorTurnId: Type.Union([Type.String(), Type.Null()]), ...explanationFields },
  { additionalProperties: false },
);
export const TesterSelectionsViewSchema = Type.Object(
  {
    /** The choices that became an administration, in the order they were shown. Decisions stored before the policy kept its reasons are left out. */
    selections: Type.Array(TesterSelectionSchema),
    /** The choices the policy refused, oldest first. */
    blocks: Type.Array(TesterSelectionBlockSchema),
  },
  { additionalProperties: false },
);

export type TesterSelection = Static<typeof TesterSelectionSchema>;
export type TesterSelectionBlock = Static<typeof TesterSelectionBlockSchema>;
export type TesterSelectionsView = Static<typeof TesterSelectionsViewSchema>;
