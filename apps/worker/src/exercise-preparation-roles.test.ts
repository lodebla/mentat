import { describe, expect, it } from 'vitest';
import type { ModelConfigurationRecord } from '@mentat/db';
import { unsuitableRoleFailure } from './exercise-preparation';

const configuration = (role: 'exercise_generator' | 'solver', modelConfigId: string, verificationStatus: ModelConfigurationRecord['verificationStatus']) =>
  ({ role, modelConfigId, verificationStatus, verificationOutcome: null }) as unknown as ModelConfigurationRecord;

describe('exercise preparation and unsuitable roles', () => {
  const active = [configuration('exercise_generator', 'g1', 'verified'), configuration('solver', 's1', 'unsuitable')];

  it('fails a new preparation when a role it needs is unsuitable', () => {
    expect(unsuitableRoleFailure(active, { exercise_generator: null, solver: null })).toMatch(/risolutore/i);
  });

  it('fails a preparation already pinned to the configuration that became unsuitable', () => {
    expect(unsuitableRoleFailure(active, { exercise_generator: 'g1', solver: 's1' })).toMatch(/risolutore/i);
  });

  it('lets a preparation pinned to an older configuration continue with it', () => {
    expect(unsuitableRoleFailure(active, { exercise_generator: 'g1', solver: 's0' })).toBeNull();
    expect(unsuitableRoleFailure([configuration('exercise_generator', 'g1', 'limited'), configuration('solver', 's1', 'experimental')], { exercise_generator: 'g1', solver: 's1' })).toBeNull();
  });
});
