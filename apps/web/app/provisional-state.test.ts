import { describe, expect, it } from 'vitest';
import type { ProvisionalProjectEvent } from '@mentat/contract';
import { applyProvisionalEvent, provisionalKey, reconcileProvisionals, type ProvisionalDisplay } from './provisional-state';

const projectId = crypto.randomUUID();
const turnId = crypto.randomUUID();
const nextTurnId = crypto.randomUUID();
const empty: ReadonlyMap<string, ProvisionalDisplay> = new Map();
const snapshotText = (id: string, afterSeq: number): ProvisionalProjectEvent => ({ v: 1, projectId, kind: 'turn_snapshot', turnId: id, afterSeq, position: 6, text: 'Bozza.' });

describe('provisional text and confirmed snapshots', () => {
  it('remembers which confirmed event announced the turn', () => {
    const shown = applyProvisionalEvent(empty, snapshotText(turnId, 12));
    expect(shown.get(provisionalKey(projectId, 'turn', turnId))).toMatchObject({ state: 'streaming', text: 'Bozza.', afterSeq: 12 });
    const grown = applyProvisionalEvent(shown, { v: 1, projectId, kind: 'tutor_delta', turnId, afterSeq: 12, position: 6, text: ' Altro.' });
    expect(grown.get(provisionalKey(projectId, 'turn', turnId))).toMatchObject({ text: 'Bozza. Altro.', afterSeq: 12 });
  });

  it('drops the draft of a turn the snapshot has already settled, even if its final event was never seen', () => {
    const shown = applyProvisionalEvent(empty, snapshotText(turnId, 12));
    const settled = reconcileProvisionals(shown, { projectId, asOfSeq: 15, conversation: { status: 'idle', turnId } });
    expect(settled.size).toBe(0);
    const failed = reconcileProvisionals(shown, { projectId, asOfSeq: 12, conversation: { status: 'failed', turnId } });
    expect(failed.size).toBe(0);
  });

  it('keeps the draft of the turn still being answered and of turns the snapshot does not know yet', () => {
    const shown = applyProvisionalEvent(empty, snapshotText(turnId, 12));
    expect(reconcileProvisionals(shown, { projectId, asOfSeq: 15, conversation: { status: 'responding', turnId } })).toBe(shown);
    expect(reconcileProvisionals(shown, { projectId, asOfSeq: 11, conversation: { status: 'idle' } })).toBe(shown);
  });

  it('drops the draft of an earlier turn when a queued one is now being answered, and leaves other projects alone', () => {
    const otherProject = crypto.randomUUID();
    const shown = applyProvisionalEvent(applyProvisionalEvent(empty, snapshotText(turnId, 12)), { ...snapshotText(nextTurnId, 20), projectId: otherProject });
    const reconciled = reconcileProvisionals(shown, { projectId, asOfSeq: 30, conversation: { status: 'responding', turnId: nextTurnId } });
    expect([...reconciled.keys()]).toEqual([provisionalKey(otherProject, 'turn', nextTurnId)]);
  });
});
