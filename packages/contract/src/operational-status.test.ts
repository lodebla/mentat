import { describe, expect, it } from 'vitest';
import { describeOperationalStatus, type OperationalStatus } from './operational-status';
import { PROVIDER_ROLE_NAMES, ProviderRoleSchema, type ProviderRole } from './provider-verification';

const ROLES = ProviderRoleSchema.anyOf.map(({ const: role }) => role as ProviderRole);

const status: OperationalStatus = {
  overall: 'degraded',
  database: { reachable: true, schema: { state: 'compatible', applied: 3, expected: 3 } },
  workers: { state: 'running', heartbeats: [] },
  queues: [],
  jobs: { failed: 0, uncertain: 0 },
  providers: ROLES.map((role) => ({ role, modelConfigId: null, provider: null, model: null, state: 'not_configured', verification: null, lastError: null })),
  secrets: { keyState: 'ready', credentialCount: 0, blockedFunctions: [], reason: null },
  memoryPolicy: null,
  build: { version: '0.0.0-test', commit: '', repositoryUrl: 'https://example.test/mentat' },
  capabilities: {},
};

describe('role names in the operational status (ROLES)', () => {
  it('names every role of the contract with the one map, the evaluator as «Reviewer»', () => {
    expect(Object.keys(PROVIDER_ROLE_NAMES).sort()).toEqual([...ROLES].sort());
    expect(PROVIDER_ROLE_NAMES.reviewer).toBe('Reviewer');
    const details = describeOperationalStatus(status).entries.find(({ label }) => label === 'Provider')!.details;
    expect(details).toEqual(ROLES.map((role) => `${PROVIDER_ROLE_NAMES[role]}: non configurato`));
  });
});
