import { describe, expect, it } from 'vitest';
import { applyProvisionalEvent, clearWorkProvisional, expireProvisionals, providerBusyNotice } from '../apps/web/app/provisional-state';

describe('provisional work state', () => {
  it('keeps interleaved work, snapshots and retractions independent within one project', () => {
    const projectId = '00000000-0000-4000-8000-000000000001';
    const first = '00000000-0000-4000-8000-000000000002';
    const second = '00000000-0000-4000-8000-000000000003';
    let state = applyProvisionalEvent(new Map(), { v: 1, projectId, kind: 'work_delta', workId: first, afterSeq: 1, position: 0, text: 'first' });
    state = applyProvisionalEvent(state, { v: 1, projectId, kind: 'work_snapshot', workId: second, afterSeq: 1, position: 6, text: 'second' });
    state = applyProvisionalEvent(state, { v: 1, projectId, kind: 'work_delta', workId: first, afterSeq: 1, position: 5, text: ' more' });
    expect([...state.values()]).toEqual(expect.arrayContaining([
      expect.objectContaining({ workId: first, text: 'first more' }),
      expect.objectContaining({ workId: second, text: 'second' }),
    ]));
    state = applyProvisionalEvent(state, { v: 1, projectId, kind: 'work_retracted', workId: first, afterSeq: 1, position: 0, text: '' });
    expect([...state.values()]).toEqual(expect.arrayContaining([
      expect.objectContaining({ workId: first, text: '', state: 'retracted' }),
      expect.objectContaining({ workId: second, text: 'second' }),
    ]));
  });

  it('shows the provider wait of an evaluation only until its deadline', () => {
    const projectId = '00000000-0000-4000-8000-000000000001';
    const workId = '00000000-0000-4000-8000-000000000002';
    const state = applyProvisionalEvent(new Map(), { v: 1, projectId, kind: 'provider_busy', workId, afterSeq: 1, waitSeconds: 2 }, 10_000);
    expect(providerBusyNotice([...state.values()], workId)).toBe('Il provider è occupato, nuovo tentativo tra 2 s');
    expect(providerBusyNotice([...state.values()], '00000000-0000-4000-8000-000000000003')).toBeUndefined();
    expect(providerBusyNotice([...expireProvisionals(state, 11_999).values()], workId)).toBeDefined();
    expect(providerBusyNotice([...expireProvisionals(state, 12_000).values()], workId)).toBeUndefined();
  });

  it('forgets the wait of a work when its evaluation cycle ends, without touching other works', () => {
    const projectId = '00000000-0000-4000-8000-000000000001';
    const first = '00000000-0000-4000-8000-000000000002';
    const second = '00000000-0000-4000-8000-000000000003';
    let state = applyProvisionalEvent(new Map(), { v: 1, projectId, kind: 'provider_busy', workId: first, afterSeq: 1, waitSeconds: 30 }, 0);
    state = applyProvisionalEvent(state, { v: 1, projectId, kind: 'provider_busy', workId: second, afterSeq: 1, waitSeconds: 30 }, 0);
    const settled = clearWorkProvisional(state, projectId, first);
    expect(providerBusyNotice([...settled.values()], first)).toBeUndefined();
    expect(providerBusyNotice([...settled.values()], second)).toBeDefined();
  });
});
