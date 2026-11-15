import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  AccountClosingErrorSchema,
  AcceptedReceiptSchema,
  BootstrapRequestSchema,
  ClosedEventSchema,
  ClientOutdatedEventSchema,
  CompletedReceiptSchema,
  CreateProjectRequestSchema,
  CommandIdReusedErrorSchema,
  CredentialMetadataSchema,
  CredentialVaultStatusSchema,
  InstanceCredentialRequestSchema,
  RecoverSecretsRequestSchema,
  ConflictCommandErrorSchema,
  EventHistoryPageSchema,
  NotFoundErrorSchema,
  ProjectEventSchema,
  ProjectSnapshotSchema,
  ProvisionalProjectEventSchema,
  ResyncEventSchema,
  StaleCommandErrorSchema,
  UuidV7Schema,
} from './index';

describe('contract formats', () => {
  it('validates email, UUID, and ISO date-time formats', () => {
    const bootstrap = { code: 'A'.repeat(43), email: 'first@example.test', password: 'a-long-test-password', birthYear: 1990 };
    expect(Value.Check(BootstrapRequestSchema, bootstrap)).toBe(true);
    expect(Value.Check(BootstrapRequestSchema, { ...bootstrap, email: 'not-an-email' })).toBe(false);

    const snapshot = {
      projectId: '123e4567-e89b-42d3-a456-426614174000',
      topic: 'Walking skeleton',
      goal: {
        expectedKnowledge: 'How replication works.',
        expectedCapabilities: 'Diagnose a replication failure.',
      },
      focus: { projectId: '123e4567-e89b-42d3-a456-426614174000', activationVersion: 0, activeSessionId: null, sessions: [], availability: [], access: [] },
      status: 'ready',
      asOfSeq: 1,
      createdAt: '2026-01-02T03:04:05.000Z',
      updatedAt: '2026-01-02T03:04:05.000Z',
      repositorySource: null,
      repositoryImport: null,
    };
    expect(Value.Check(ProjectSnapshotSchema, snapshot)).toBe(true);
    expect(Value.Check(ProjectSnapshotSchema, { ...snapshot, createdAt: 'not-a-date' })).toBe(false);
    expect(Value.Check(UuidV7Schema, '01942f85-ae76-7c2a-8fcf-6d991861209b')).toBe(true);
    expect(Value.Check(UuidV7Schema, 'not-a-uuid')).toBe(false);
  });
});

describe('credential contracts', () => {
  const metadata = {
    credentialId: '123e4567-e89b-42d3-a456-426614174000',
    ownerKind: 'instance',
    kind: 'provider_api_key',
    provider: 'openai',
    sourceId: null,
    origin: null,
    lastFour: 'last',
    conditionsSummary: null,
    linkedAt: '2026-01-02T03:04:05.000Z',
  };

  it('allows metadata but rejects a returned secret or unexpected properties', () => {
    expect(Value.Check(CredentialMetadataSchema, metadata)).toBe(true);
    expect(Value.Check(CredentialMetadataSchema, { ...metadata, value: 'must-not-be-returned' })).toBe(false);
    expect(Value.Check(InstanceCredentialRequestSchema, {
      kind: 'provider_api_key',
      provider: 'openai',
      value: 'secret-value',
    })).toBe(true);
    expect(Value.Check(InstanceCredentialRequestSchema, {
      kind: 'provider_api_key',
      provider: 'openai',
      value: 'secret-value',
      ownerId: 'someone-else',
    })).toBe(false);
  });

  it('requires an explicit credential discard and models locked key states', () => {
    expect(Value.Check(RecoverSecretsRequestSchema, { action: 'discard', confirmation: 'DISCARD_CREDENTIALS' })).toBe(true);
    expect(Value.Check(RecoverSecretsRequestSchema, { action: 'discard' })).toBe(false);
    expect(Value.Check(CredentialVaultStatusSchema, {
      keyState: 'missing',
      credentialCount: 2,
      rotationPending: 2,
      rotationInProgress: false,
    })).toBe(true);
  });
});


describe('public project protocol', () => {
  const projectSnapshot = {
    projectId: '123e4567-e89b-42d3-a456-426614174000',
    topic: 'Protocol',
    goal: {
      expectedKnowledge: 'How the protocol carries events.',
      expectedCapabilities: 'Recover a project after reconnecting.',
    },
    focus: { projectId: '123e4567-e89b-42d3-a456-426614174000', activationVersion: 0, activeSessionId: null, sessions: [], availability: [], access: [] },
    status: 'ready',
    asOfSeq: 2,
    createdAt: '2026-01-02T03:04:05.000Z',
    updatedAt: '2026-01-02T03:04:06.000Z',
    repositorySource: null,
    repositoryImport: null,
  };
  const confirmedEvent = {
    v: 1,
    seq: 2,
    eventId: '123e4567-e89b-42d3-a456-426614174001',
    projectId: projectSnapshot.projectId,
    type: 'project_created',
    occurredAt: '2026-01-02T03:04:06.000Z',
    recordedAt: '2026-01-02T03:04:06.000Z',
    causedBy: '01942f85-ae76-7c2a-8fcf-6d991861209b',
    refs: { projectId: projectSnapshot.projectId },
    data: projectSnapshot,
  };

  it('requires complete confirmed-event envelopes and strict current-view payloads', () => {
    expect(Value.Check(ProjectEventSchema, confirmedEvent)).toBe(true);
    expect(Value.Check(ProjectEventSchema, { ...confirmedEvent, refs: undefined })).toBe(false);
    expect(Value.Check(ProjectEventSchema, { ...confirmedEvent, refs: {} })).toBe(false);
    expect(Value.Check(ProjectEventSchema, { ...confirmedEvent, data: { ...projectSnapshot, secret: 'hidden' } })).toBe(false);
    expect(Value.Check(ProjectEventSchema, { ...confirmedEvent, type: 'session_switched' })).toBe(false);
  });

  it('keeps provisional updates and stream controls separate from confirmed facts', () => {
    const turnUpdate = {
      v: 1,
      projectId: projectSnapshot.projectId,
      turnId: projectSnapshot.projectId,
      afterSeq: 2,
      position: 0,
      text: 'Partial reply',
    };
    for (const kind of ['tutor_delta', 'tutor_retracted', 'turn_snapshot'] as const) {
      const provisional = { ...turnUpdate, kind };
      expect(Value.Check(ProvisionalProjectEventSchema, provisional)).toBe(true);
      expect(Value.Check(ProvisionalProjectEventSchema, { ...provisional, id: 3 })).toBe(false);
      expect(Value.Check(ProvisionalProjectEventSchema, { ...provisional, seq: 3 })).toBe(false);
    }
    expect(Value.Check(ProvisionalProjectEventSchema, { ...turnUpdate, kind: 'future_tutor_event' })).toBe(false);
    const progress = {
      v: 1,
      projectId: projectSnapshot.projectId,
      kind: 'work_progress',
      workId: projectSnapshot.projectId,
      afterSeq: 2,
      elapsedSeconds: 1,
    };
    expect(Value.Check(ProvisionalProjectEventSchema, progress)).toBe(true);
    expect(Value.Check(ProvisionalProjectEventSchema, { ...progress, seq: 3 })).toBe(false);
    const workUpdate = {
      v: 1,
      projectId: projectSnapshot.projectId,
      workId: projectSnapshot.projectId,
      afterSeq: 2,
      position: 0,
      text: 'Partial provider response',
    };
    for (const kind of ['work_delta', 'work_retracted', 'work_snapshot', 'work_interrupted'] as const) {
      const provisional = { ...workUpdate, kind };
      expect(Value.Check(ProvisionalProjectEventSchema, provisional)).toBe(true);
      expect(Value.Check(ProvisionalProjectEventSchema, { ...provisional, id: 3 })).toBe(false);
      expect(Value.Check(ProvisionalProjectEventSchema, { ...provisional, seq: 3 })).toBe(false);
      expect(Value.Check(ProvisionalProjectEventSchema, { ...provisional, turnId: projectSnapshot.projectId })).toBe(false);
    }
    expect(Value.Check(ResyncEventSchema, { v: 1, reason: 'cursor_expired' })).toBe(true);
    expect(Value.Check(ClosedEventSchema, { v: 1, reason: 'account_closing' })).toBe(true);
    expect(Value.Check(ClosedEventSchema, { v: 1, reason: 'server_shutdown' })).toBe(true);
    expect(Value.Check(ClientOutdatedEventSchema, {
      v: 1,
      reason: 'protocol_incompatible',
      requiredProtocol: 2,
    })).toBe(true);
  });

  it('models completed and accepted receipts, typed conflicts, stale versions, and history pages', () => {
    const accepted = {
      status: 'accepted',
      commandId: '01942f85-ae76-7c2a-8fcf-6d991861209b',
      workId: projectSnapshot.projectId,
      projectId: projectSnapshot.projectId,
      refs: { projectId: projectSnapshot.projectId },
      seq: 1,
      acceptedAt: '2026-01-02T03:04:05.000Z',
    };
    const acceptedEvaluation = {
      status: 'accepted',
      commandId: '01942f85-ae76-7c2a-8fcf-6d99186120aa',
      evaluationRunId: projectSnapshot.projectId,
      projectId: projectSnapshot.projectId,
      refs: { evaluationRunId: projectSnapshot.projectId },
      seq: 2,
      acceptedAt: '2026-01-02T03:04:05.000Z',
    };
    const completed = {
      status: 'completed',
      commandId: accepted.commandId,
      projectId: projectSnapshot.projectId,
      refs: { projectId: projectSnapshot.projectId },
      seq: 2,
      completedAt: '2026-01-02T03:04:06.000Z',
    };
    expect(Value.Check(AcceptedReceiptSchema, accepted)).toBe(true);
    expect(Value.Check(AcceptedReceiptSchema, acceptedEvaluation)).toBe(true);
    expect(Value.Check(AcceptedReceiptSchema, { ...accepted, workId: undefined })).toBe(false);
    expect(Value.Check(AcceptedReceiptSchema, { ...accepted, refs: {} })).toBe(false);
    expect(Value.Check(CompletedReceiptSchema, completed)).toBe(true);
    expect(Value.Check(StaleCommandErrorSchema, {
      error: 'stale',
      message: 'This view is outdated.',
      currentVersion: 3,
      snapshotUrl: `/api/projects/${projectSnapshot.projectId}`,
    })).toBe(true);
    expect(Value.Check(ConflictCommandErrorSchema, {
      error: 'conflict',
      message: 'The command conflicts with an existing fact.',
      conflictType: 'project_already_ready',
      factId: '123e4567-e89b-42d3-a456-426614174002',
    })).toBe(true);
    expect(Value.Check(AccountClosingErrorSchema, { error: 'account_closing', message: 'Account is closing.' })).toBe(true);
    expect(Value.Check(CommandIdReusedErrorSchema, { error: 'command_id_reused', message: 'The commandId is already in use.' })).toBe(true);
    expect(Value.Check(NotFoundErrorSchema, { error: 'not_found', message: 'Project not found.' })).toBe(true);
    expect(Value.Check(EventHistoryPageSchema, {
      projectId: projectSnapshot.projectId,
      events: [confirmedEvent],
      nextBefore: 2,
    })).toBe(true);
  });
});
describe('initial project goal contract', () => {
  it('accepts an argument and both non-blank initial answers in the create command', () => {
    const command = {
      commandId: '01942f85-ae76-7c2a-8fcf-6d991861209b',
      topic: 'Distributed systems',
      goal: {
        expectedKnowledge: 'How replicated logs remain consistent.',
        expectedCapabilities: 'Diagnose a split-brain failure.',
      },
    };
    expect(Value.Check(CreateProjectRequestSchema, command)).toBe(true);
    expect(Value.Check(CreateProjectRequestSchema, {
      ...command,
      goal: { ...command.goal, expectedKnowledge: '   ' },
    })).toBe(false);
  });
});
