import type { ExampleView, RevealExampleRequest, WorkedExample } from '@mentat/contract';

type Phase = ExampleView['phase'];

export function revealPhase(phase: Phase, part: RevealExampleRequest['part']): Phase | null {
  if (phase === 'completion' && part === 'completion') return 'practice';
  if (phase === 'practice' && part === 'independent') return 'review';
  return null;
}

export function exampleView({ task, variable, completion, independent }: WorkedExample, phase: Phase): ExampleView {
  switch (phase) {
    case 'completion': return { task, variable, phase, completion: { given: completion.given, step: completion.step } };
    case 'practice': return { task, variable, phase, completion, independent: { given: independent.given } };
    case 'review': return { task, variable, phase, completion, independent };
  }
}
