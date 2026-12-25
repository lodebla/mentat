import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { RephraseTutorEntryRequestSchema, type RephraseTutorEntryRequest } from '@mentat/contract';

const Pending = Type.Object({
  request: RephraseTutorEntryRequestSchema,
  result: Type.Union([Type.Literal('uncertain'), Type.Literal('refused')]),
}, { additionalProperties: false });

function key(sessionId: string): string {
  return `mentat-tutor-rephrase:${sessionId}`;
}

export function pendingRephrase(sessionId: string): Static<typeof Pending> | null {
  try {
    const stored = sessionStorage.getItem(key(sessionId));
    if (!stored) return null;
    const value: unknown = JSON.parse(stored);
    return Value.Check(Pending, value) && value.request.sessionId === sessionId ? value : null;
  } catch { return null; }
}

export function rememberRephrase(request: RephraseTutorEntryRequest, result: 'uncertain' | 'refused' | 'clear'): void {
  try {
    // A reply from a study view that has since closed must not clear a newer request.
    if (result !== 'uncertain' && pendingRephrase(request.sessionId)?.request.commandId !== request.commandId) return;
    if (result === 'clear') sessionStorage.removeItem(key(request.sessionId));
    else sessionStorage.setItem(key(request.sessionId), JSON.stringify({ request, result }));
  } catch { /* Without storage the current view can still retry. */ }
}
