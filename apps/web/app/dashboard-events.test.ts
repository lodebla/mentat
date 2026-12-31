import { describe, expect, it } from 'vitest';
import { projectListChanges, refreshesSnapshot } from './dashboard-events';

describe('which facts reload the dashboard snapshot', () => {
  it('reloads after exercise, pretest and test-out facts', () => {
    for (const type of ['exercise_shown', 'exercise_evaluation_completed', 'pretest_started', 'test_out_concluded']) expect(refreshesSnapshot(type)).toBe(true);
  });

  it('reloads after an attachment is archived, which changes its status with no exercise fact when no item cites it', () => {
    expect(refreshesSnapshot('attachment_archived')).toBe(true);
  });

  it('reloads after an attachment is restored, which makes it an active source again', () => {
    expect(refreshesSnapshot('attachment_restored')).toBe(true);
  });

  it('reloads after an attachment is erased for good', () => {
    expect(refreshesSnapshot('attachment_deleted')).toBe(true);
  });

  it('reloads after a review fact, which moves the review the snapshot shows (V03)', () => {
    for (const type of ['review_started', 'review_advanced', 'review_completed']) expect(refreshesSnapshot(type)).toBe(true);
  });

  it('reloads after a costs fact, which is the only sign that a summary of the conversation changed the consumption (I09)', () => {
    expect(refreshesSnapshot('costs_updated')).toBe(true);
  });

  it('does not reload after unrelated facts', () => {
    expect(refreshesSnapshot('tutor_message_sent')).toBe(false);
  });
});

describe('projects when the tab becomes visible', () => {
  const sql = { projectId: 'sql', topic: 'SQL', status: 'ready', asOfSeq: 2 } as const;
  const other = { ...sql, projectId: 'index', topic: 'Indici' };
  const archived = { ...sql, archivedAt: '2026-01-02T03:04:05.000Z', asOfSeq: 3 };

  it('does not reopen an archived project from an earlier list, or rewind a newer project', () => {
    const updated = { ...other, asOfSeq: 4 };
    expect(projectListChanges([sql, other], [updated], new Set([sql.projectId])))
      .toEqual({ active: [updated], withdrawn: [] });
  });

  it('withdraws a previously active project, without announcing old archives or treating a missing project as archived', () => {
    const history = { ...archived, projectId: 'history' };
    const missing = { ...sql, projectId: 'missing' };
    expect(projectListChanges([history, other, archived], [sql, missing], new Set()))
      .toEqual({ active: [other], withdrawn: ['sql'] });
  });
});
