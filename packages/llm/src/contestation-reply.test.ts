import { describe, expect, it } from 'vitest';
import { contestationMessage } from './contestation-reply';

const explain = (message: string) => ({ type: 'toolCall' as const, id: 'one', name: 'explain_contestation', arguments: { message } });
const valid = explain('  Il picco dipende dalla scala.  ');

describe('answer to a contested grade', () => {
  it('only publishes the dedicated answer, never private reasoning or other text', () => {
    expect(contestationMessage({ stopReason: 'toolUse', content: [{ type: 'text', text: 'Not for publication' }, valid] }))
      .toBe('Il picco dipende dalla scala.');
  });

  it('refuses extra actions, a verdict, incomplete output and text that cannot be stored', () => {
    for (const content of [[], [valid, valid], [{ ...valid, name: 'submit_verdict' }],
      [{ ...valid, arguments: { message: 'Bene', outcome: 'pass' } }], [explain('  ')], [explain('x'.repeat(1_201))],
      [explain('\u200b')], [explain('\t\u2066\u2800\ufe0f')],
      [explain('testo\0')], [explain('testo\ud800')]]) {
      expect(contestationMessage({ stopReason: 'toolUse', content })).toBeNull();
    }
    expect(contestationMessage({ stopReason: 'length', content: [valid] })).toBeNull();
  });
});
