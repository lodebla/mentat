// FIXI10: the tester Elo panels (I04 and I10) reload on the events that can change what they show, and on no other.
import { describe, expect, it } from 'vitest';
import { affectsTesterElo } from '../apps/web/app/tester-elo-events';

describe('affectsTesterElo', () => {
  it('is true for what writes or rewrites an administration, its evaluation, its contestation, an erasure or the roadmap whose targets the ratings list', () => {
    for (const type of ['exercise_administered', 'exercise_evaluation_completed', 'exercise_evaluation_failed', 'exercise_evaluation_retried', 'exercise_evaluation_contested',
      'session_support_deleted', 'project_support_deleted', 'roadmap_approved', 'roadmap_patch_applied']) expect(affectsTesterElo(type), type).toBe(true);
  });

  it('is false for the conversation, the provisional text and the facts that do not change an Elo reading', () => {
    for (const type of ['conversation_updated', 'session_switched', 'exercise_answer_submitted', 'exercise_difficulty_closed', 'exercise_clarification_requested',
      'exercise_clarification_answered', 'exercise_item_retired', 'attachment_archived', 'project_created']) expect(affectsTesterElo(type), type).toBe(false);
  });
});
