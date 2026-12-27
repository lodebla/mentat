import { describe, expect, it } from 'vitest';
import type { Conversation, RephraseTutorEntryRequest } from '@mentat/contract';
import { beginRephrase, changeRephrases, currentRephrase, readRephrases, studyPoint, type Rephrases } from './pending-rephrase';

const sessionId = '0190a9a4-0000-7000-8000-000000000999';
const id = (n: number) => `0190a9a4-0000-7000-8000-${String(n).padStart(12, '0')}`;
const first = { entryId: id(1), sessionId, seq: 1, author: 'tutor', text: 'Prima domanda', action: 'ask', open: true } as const;
const second = { ...first, seq: 3, entryId: id(3), text: 'Seconda domanda' };
const example: RephraseTutorEntryRequest = { commandId: id(12), sessionId, entryId: second.entryId, expectedActivationVersion: 1, choice: 'example' };
const detail: RephraseTutorEntryRequest = { ...example, commandId: id(13), choice: 'detailed' };
const empty: Rephrases = { pending: [], point: null };
const origin = { seq: 1, question: true };
const entries: Conversation['entries'] = [first, second,
  { author: 'learner', seq: 5, sessionId, entryId: id(5), text: '↻ con un esempio', rephraseOf: second.entryId, choice: 'example' },
  { author: 'tutor', seq: 7, sessionId, entryId: id(7), text: 'Esempio', rephraseOf: second.entryId, rephraseRequestSeq: 5 }];

describe('returning from a clarification', () => {
  it('distinguishes an unconfirmed guided request from a plain example on the same entry', () => {
    const guide = { ...example, commandId: id(18), guided: true as const };
    const pending = beginRephrase(beginRephrase(empty, guide, origin), example, origin);
    expect(changeRephrases(pending, example.commandId, 5).pending.map(({ request }) => request)).toEqual([guide]);
  });

  it('prefers the chosen question to a newer one and excludes previous sections, including visits to the same node', () => {
    expect(studyPoint([first, second], 0, first.entryId)).toEqual(origin);
    expect(studyPoint([first, second], 0)).toEqual({ seq: 3, question: true });
    expect(studyPoint([first, second], 2, first.entryId)).toEqual({ seq: 3, question: true });
    const followUp = { ...second, action: 'explain' as const, open: undefined, hasQuestion: true as const };
    expect(studyPoint([first, followUp], 0)).toEqual({ seq: 3, question: true });
    expect(studyPoint([first, followUp], 0, first.entryId)).toEqual(origin);
    expect(studyPoint([first, second], 4)).toBeNull();
  });

  it('finds the original even outside the last page, never a later answer, stop or unrelated turn', () => {
    const sent = beginRephrase(empty, example, origin);
    const { point } = changeRephrases(sent, example.commandId, 5);
    expect(currentRephrase(point, entries.slice(2), 0)).toMatchObject({ origin, answer: 7 });
    expect(currentRephrase(point, entries, 2)).toBeNull();
    expect(currentRephrase(point, entries.slice(0, -1), 0)).toBeNull();
    expect(currentRephrase(point, [...entries, { ...entries[2]!, seq: 9, entryId: id(9) }], 0)).toBeNull();
    expect(currentRephrase(point, [...entries, { ...entries[2]!, seq: 9, entryId: id(9) }, { ...entries[3]!, seq: 10, entryId: id(10), rephraseRequestSeq: 9 }], 0)).toBeNull();
    expect(currentRephrase(point, [...entries, { author: 'learner', seq: 9, sessionId, entryId: id(9), text: 'Una risposta' }], 0)).toBeNull();
    expect(currentRephrase(point, [...entries.slice(0, -1), { ...entries[3]!, interrupted: true }], 0)).toBeNull();
  });

  it('does not present the response to an earlier choice as the answer to a stopped choice on that same message', () => {
    const { point } = changeRephrases(beginRephrase(empty, detail, origin), detail.commandId, 6);
    const queued = { ...entries[2]!, seq: 6, entryId: id(6), choice: detail.choice };
    const stopped = [...entries.slice(0, -1), queued, entries[3]!];
    expect(currentRephrase(point, stopped, 0)).toBeNull();
    const resumed = { ...entries[3]!, seq: 9, entryId: id(9), rephraseRequestSeq: 6 };
    expect(currentRephrase(point, [...stopped, resumed], 0)?.answer).toBe(9);
  });

  it('restores two lost receipts independently and keeps the later study point when confirmations arrive in reverse order', () => {
    const both = beginRephrase(beginRephrase(empty, example, origin), detail, { seq: 3, question: true });
    const restored = readRephrases(sessionId, JSON.stringify(both));
    expect(restored.pending.map(({ request, result }) => [request.commandId, result])).toEqual([[example.commandId, 'uncertain'], [detail.commandId, 'uncertain']]);
    const last = changeRephrases(restored, detail.commandId, 6);
    expect(last.pending.map(({ request }) => request)).toEqual([example]);
    const settled = changeRephrases(last, example.commandId, 5);
    expect(settled.point?.origin.seq).toBe(3);
    expect(settled.pending).toEqual([]);
    expect(changeRephrases(settled, detail.commandId, 6)).toEqual(settled);
  });

  it('can retry the same form on the same message for two different topics', () => {
    const latency = { ...example, topic: 'latenza' };
    const cache = { ...example, commandId: id(14), topic: 'cache' };
    const sent = beginRephrase(beginRephrase(empty, latency, origin), cache, origin);
    const restored = readRephrases(sessionId, JSON.stringify(sent));
    const confirmed = changeRephrases(restored, cache.commandId, 6);
    expect(confirmed.pending.map(({ request }) => request)).toEqual([latency]);
  });

  it('retains the unconfirmed request from the previous release, without manufacturing a study point', () => {
    const raw = JSON.stringify({ request: example, result: 'uncertain' });
    const saved = readRephrases(sessionId, raw);
    expect(saved.pending[0]?.request).toEqual(example);
    expect(changeRephrases(saved, example.commandId, 5)).toEqual(empty);
    expect(readRephrases(id(9999), raw)).toEqual(empty);
  });

  it('ignores malformed storage and a pending choice copied from another chat', () => {
    const sent = beginRephrase(empty, example, origin);
    expect(readRephrases(sessionId, '{')).toEqual(empty);
    expect(readRephrases(id(9999), JSON.stringify(sent))).toEqual(empty);
    expect(readRephrases(sessionId, JSON.stringify({ ...sent, point: { origin: { seq: -1 } } }))).toEqual(empty);
  });
});
