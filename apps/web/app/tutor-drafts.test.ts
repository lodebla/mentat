import { afterEach, describe, expect, it, vi } from 'vitest';
import { MentatApiError, newCommandId } from '@mentat/sdk';
import { retryMessage, TutorDrafts } from './tutor-drafts';

const sessionId = '0190a9a4-0000-7000-8000-000000000001';
const question = () => ({ sessionId, commandId: newCommandId(), expectedActivationVersion: 1, text: 'Quali righe mancano?' });
const stale = new MentatApiError('Stale activation', 409, 'stale', null);

function tabStorage(saved: Record<string, string> = {}) {
  const items = new Map(Object.entries(saved));
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); },
  });
  return items;
}

describe('Tutor drafts', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('keeps with the draft the question it was started for, also from a draft saved by the previous version', () => {
    const [first, second] = [newCommandId(), newCommandId()];
    const old = `mentat-tutor-draft:${sessionId}:sql`;
    const items = tabStorage({ [old]: 'Perché mancano', [`question:${old}`]: first });
    const draft = new TutorDrafts().study(sessionId, 'sql');
    draft.edit('Perché mancano le righe?', second);
    expect([...items.keys()]).toEqual([`mentat-tutor-draft:v2:${sessionId}:sql`]);
    expect(new TutorDrafts().study(sessionId, 'sql').snapshot()).toMatchObject({ text: 'Perché mancano le righe?', questionId: first });
    draft.retarget(second);
    expect(new TutorDrafts().study(sessionId, 'sql').snapshot().questionId).toBe(second);
  });

  it('never stores a private verification being written, in study or in preparation', () => {
    const items = tabStorage();
    const drafts = new TutorDrafts();
    for (const draft of [drafts.study(sessionId, 'sql'), drafts.preparation(newCommandId())]) {
      draft.edit('/verif');
      expect(items.size).toBe(1);
      draft.edit('/verify segreto\nseconda riga');
      expect(draft.snapshot().text).toContain('segreto');
      expect(items.size).toBe(0);
    }
  });

  it('returns a late refusal to the original chat and node, even if the other chat has identical text', async () => {
    const drafts = new TutorDrafts();
    const original = drafts.study(sessionId, 'sql:join');
    const message = question();
    original.edit(message.text);
    const server = Promise.withResolvers<void>();
    const delivery = original.deliver(message, 'composer', () => server.promise);
    expect(original.snapshot().text).toBe('');
    const other = drafts.study(sessionId, 'sql');
    other.edit('Cosa cambia con WHERE?');
    const parallel = drafts.study(newCommandId(), 'sql:join');
    parallel.edit(message.text);
    server.reject(stale);
    await expect(delivery).rejects.toBe(stale);
    expect(drafts.study(sessionId, 'sql:join').snapshot()).toEqual({ text: message.text, unsent: [], sending: 0 });
    original.edit('');
    expect(parallel.snapshot().text).toBe(message.text);
    expect(other.snapshot().text).toBe('Cosa cambia con WHERE?');
  });

  it('keeps the follow-up through two failures and a retry of the refusal that itself loses its receipt', async () => {
    const draft = new TutorDrafts().study(sessionId, 'sql');
    const first = question();
    const second = { ...question(), text: 'Perché?' };
    const early = Promise.withResolvers<void>();
    draft.edit(first.text);
    const delivery = draft.deliver(first, 'composer', () => early.promise);
    draft.edit(second.text);
    const later = draft.deliver(second, 'composer', () => Promise.reject(stale));
    draft.edit('Una terza ipotesi');
    await expect(later).rejects.toBe(stale);
    expect(draft.snapshot().sending).toBe(1);
    early.reject(new TypeError('Offline'));
    await expect(delivery).rejects.toThrow('Offline');
    const [refused, uncertain] = draft.snapshot().unsent;
    expect(retryMessage(uncertain!, 3)).toEqual(first);
    const retry = retryMessage(refused!, 3);
    expect(retry).toMatchObject({ text: second.text, sessionId, expectedActivationVersion: 3 });
    expect(retry.commandId).not.toBe(second.commandId);
    await expect(draft.deliver(retry, refused!, () => Promise.reject(new TypeError('Lost receipt')))).rejects.toThrow('Lost receipt');
    const pending = draft.snapshot().unsent;
    expect(pending.map((entry) => retryMessage(entry, 4))).toEqual([first, retry]);
    const confirmed: string[] = [];
    for (const entry of pending) await draft.deliver(retryMessage(entry, 4), entry, async (command) => confirmed.push(command.commandId));
    expect(confirmed).toEqual([first.commandId, retry.commandId]);
    expect(draft.snapshot()).toEqual({ text: 'Una terza ipotesi', unsent: [], sending: 0 });
  });

  it('keeps the selected question with the text if a reply fails, even when the new draft has identical words', async () => {
    const draft = new TutorDrafts().study(sessionId, 'sql');
    const first = { ...question(), replyToEntryId: newCommandId() };
    const second = { ...question(), replyToEntryId: newCommandId() };
    draft.cite(first.replyToEntryId);
    draft.edit(first.text);
    const server = Promise.withResolvers<void>();
    const delivery = draft.deliver(first, 'composer', () => server.promise);
    draft.cite(second.replyToEntryId);
    draft.edit(second.text);
    server.reject(stale);
    await expect(delivery).rejects.toBe(stale);
    const [recover] = draft.snapshot().unsent;
    expect(recover?.command).toEqual(first);
    const delivered: string[] = [];
    await draft.deliver(retryMessage(recover!, 2), recover!, async (command) => delivered.push(command.replyToEntryId!));
    expect(delivered).toEqual([first.replyToEntryId]);
    expect(draft.snapshot()).toMatchObject({ text: second.text, replyToEntryId: second.replyToEntryId, unsent: [] });
    const refusal = draft.deliver(second, 'composer', () => Promise.reject(stale));
    await expect(refusal).rejects.toBe(stale);
    expect(draft.snapshot()).toMatchObject({ text: second.text, replyToEntryId: second.replyToEntryId });
    draft.cite();
    expect(draft.snapshot().replyToEntryId).toBeUndefined();
    expect(draft.snapshot().text).toBe(second.text);
  });

  it('recovers a definitively refused reply only when the new draft is free, even if it just has a citation', async () => {
    const draft = new TutorDrafts().study(sessionId, 'sql:join');
    const first = { ...question(), replyToEntryId: newCommandId() };
    const second = newCommandId();
    draft.cite(first.replyToEntryId);
    draft.edit(first.text);
    const conflict = new MentatApiError('Closed', 409, 'conflict', {
      error: 'conflict', message: 'Closed', conflictType: 'question_not_open', factId: first.replyToEntryId,
    });
    const result = draft.deliver(first, 'composer', () => Promise.reject(conflict));
    draft.cite(second);
    await expect(result).rejects.toBe(conflict);
    const [refused] = draft.snapshot().unsent;
    expect(refused).toMatchObject({ retryable: false, questionClosed: true });
    draft.recover(refused!);
    expect(draft.snapshot()).toMatchObject({ text: '', replyToEntryId: second, unsent: [refused] });
    draft.cite();
    draft.recover(refused!);
    expect(draft.snapshot()).toMatchObject({ text: first.text, replyToEntryId: first.replyToEntryId, unsent: [] });
  });

  it('never restores an unacknowledged preparation message after approval or under a second project', async () => {
    const drafts = new TutorDrafts();
    const first = newCommandId();
    const before = drafts.preparation(first);
    const command = { commandId: newCommandId(), text: 'Che cosa serve per iniziare?', expectedActivationVersion: 0 };
    before.edit(command.text);
    const delivery = before.deliver(command, 'composer', () => Promise.reject(stale));
    const other = drafts.preparation(newCommandId());
    other.edit('Un altro progetto');
    drafts.closePreparation(first);
    await expect(delivery).rejects.toBe(stale);
    expect(drafts.preparation(first).snapshot().text).toBe('');
    expect(other.snapshot().text).toBe('Un altro progetto');
    expect(drafts.study(sessionId, 'sql').snapshot().text).toBe('');
  });
});
