import type { ExampleView, RevealExampleRequest, TutorExample } from '@mentat/contract';

type Phase = ExampleView['phase'];

export function revealPhase(phase: Phase, part: RevealExampleRequest['part']): Phase | null {
  if (phase === 'completion' && part === 'completion') return 'practice';
  if (phase === 'practice' && part === 'independent') return 'review';
  if (phase === 'contrast' && part === 'contrast') return 'compared';
  if (phase === 'challenge' && part === 'challenge') return 'resolved';
  return null;
}

export function exampleView(example: TutorExample, phase: Phase): ExampleView {
  if ('decision' in example) {
    const { situation, facts, decision, solution, connection, limit } = example;
    return phase === 'resolved' ? { phase, situation, facts, decision, solution, connection, limit } : { phase: 'challenge', situation, facts, decision };
  }
  if ('counterexample' in example) {
    const { situation, claim, caseA, caseB, counterexample, rule } = example;
    return phase === 'compared' ? { phase, situation, claim, caseA, caseB, counterexample, rule } : { phase: 'contrast', situation, claim, caseA, caseB };
  }
  const { task, variable, completion, independent } = example;
  switch (phase) {
    case 'review': return { task, variable, phase, completion, independent };
    case 'practice': return { task, variable, phase, completion, independent: { given: independent.given } };
    default: return { task, variable, phase: 'completion', completion: { given: completion.given, step: completion.step } };
  }
}
