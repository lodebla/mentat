import type { PerceivedDifficultyChoice, SubmitExerciseAnswerRequest } from '@mentat/contract';

type ReportedConfidence = SubmitExerciseAnswerRequest['confidence'];
type ConfidenceMissing = 'skip' | 'cannot_say' | 'not_asked';

export type SubmissionSelfAssessment =
  | { readonly difficultyReason: null | 'dont_know' | 'not_asked'; readonly confidence: null; readonly confidenceMissing: 'not_asked' }
  | { readonly difficultyReason: 'not_asked'; readonly confidence: number; readonly confidenceMissing: null }
  | { readonly difficultyReason: 'not_asked'; readonly confidence: null; readonly confidenceMissing: 'skip' | 'cannot_say' };

const questions = ['difficulty', 'confidence', 'confidence', 'difficulty'] as const;
type Question = typeof questions[number];

export function sampleQuestion(prior: number): Question {
  return questions[prior % questions.length]!;
}

export function atSubmission(dontKnow: boolean, confidence: ReportedConfidence, question: Question | undefined): SubmissionSelfAssessment | null {
  if (confidence === undefined) {
    const difficultyReason = dontKnow ? 'dont_know' : question === 'confidence' ? 'not_asked' : null;
    return { difficultyReason, confidence: null, confidenceMissing: 'not_asked' };
  }
  if (dontKnow || question === 'difficulty') return null;
  if (typeof confidence === 'number') return { difficultyReason: 'not_asked', confidence, confidenceMissing: null };
  return { difficultyReason: 'not_asked', confidence: null, confidenceMissing: confidence };
}

const reportedMissing: Record<ConfidenceMissing, ReportedConfidence> = {
  skip: 'skip', cannot_say: 'cannot_say', not_asked: undefined,
};

export function reportedConfidence(row: { confidence: number | null; confidence_missing: ConfidenceMissing | null }): ReportedConfidence {
  return row.confidence ?? (row.confidence_missing === null ? undefined : reportedMissing[row.confidence_missing]);
}

export function closeDifficulty(choice: PerceivedDifficultyChoice) {
  switch (choice) {
    case 'skip':
    case 'cannot_say':
      return { status: 'skipped', value: null, reason: choice } as const;
    case 'easy':
    case 'effortful':
    case 'very_hard':
      return { status: 'recorded', value: choice, reason: null } as const;
  }
}
