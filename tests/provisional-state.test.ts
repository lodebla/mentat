import { describe, expect, it } from 'vitest';
import { applyProvisionalEvent } from '../apps/web/app/provisional-state';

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
});
