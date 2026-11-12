import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import { BootstrapRequestSchema, ProjectSnapshotSchema, UuidV7Schema } from './index';

describe('contract formats', () => {
  it('validates email, UUID, and ISO date-time formats', () => {
    const bootstrap = { code: 'A'.repeat(43), email: 'first@example.test', password: 'a-long-test-password', birthYear: 1990 };
    expect(Value.Check(BootstrapRequestSchema, bootstrap)).toBe(true);
    expect(Value.Check(BootstrapRequestSchema, { ...bootstrap, email: 'not-an-email' })).toBe(false);

    const snapshot = {
      projectId: '123e4567-e89b-42d3-a456-426614174000',
      name: 'Walking skeleton',
      status: 'ready',
      asOfSeq: 1,
      createdAt: '2026-01-02T03:04:05.000Z',
      updatedAt: '2026-01-02T03:04:05.000Z',
    };
    expect(Value.Check(ProjectSnapshotSchema, snapshot)).toBe(true);
    expect(Value.Check(ProjectSnapshotSchema, { ...snapshot, createdAt: 'not-a-date' })).toBe(false);
    expect(Value.Check(UuidV7Schema, '01942f85-ae76-7c2a-8fcf-6d991861209b')).toBe(true);
    expect(Value.Check(UuidV7Schema, 'not-a-uuid')).toBe(false);
  });
});
