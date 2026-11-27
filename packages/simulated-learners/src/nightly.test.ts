import { describe, expect, it } from 'vitest';
import { nightlyConfiguration } from './nightly';

const configured = {
  MENTAT_SIMULATED_LEARNERS_ENABLED: '1',
  MENTAT_SIMULATED_LEARNERS_BASE_URL: 'https://qa.example.test',
  MENTAT_SIMULATED_LEARNERS_EMAIL: 'ada@example.test',
  MENTAT_SIMULATED_LEARNERS_PASSWORD: 'password lunga',
  MENTAT_SIMULATED_LEARNERS_MODEL_ENDPOINT: 'https://llm.example.test/v1',
  MENTAT_SIMULATED_LEARNERS_MODEL: 'learner-model',
  MENTAT_SIMULATED_LEARNERS_API_KEY: 'sk-learner',
  MENTAT_SIMULATED_LEARNERS_REPORT_DIR: '/tmp/learner-reports',
};

describe('I23 nightly configuration of the simulated learners', () => {
  it('starts only when enabled and fully configured, with every scenario by default', () => {
    const configuration = nightlyConfiguration(configured);
    expect(configuration).toMatchObject({ ok: true, input: { baseUrl: 'https://qa.example.test', learnerModel: { endpoint: 'https://llm.example.test/v1', model: 'learner-model' } } });
    expect(configuration.ok && configuration.input.scenarios).toEqual(['help_during_exercise', 'clarification_explain_only', 'explain_streak', 'repeatable_clarifications', 'next_by_code']);
  });

  it('does not start without the activation or with a missing value', () => {
    expect(nightlyConfiguration({ ...configured, MENTAT_SIMULATED_LEARNERS_ENABLED: undefined })).toMatchObject({ ok: false, reason: expect.stringMatching(/non è attivato/) });
    expect(nightlyConfiguration({ ...configured, MENTAT_SIMULATED_LEARNERS_API_KEY: ' ' })).toMatchObject({ ok: false, reason: expect.stringMatching(/MENTAT_SIMULATED_LEARNERS_API_KEY/) });
  });

  it('refuses the controlled provider of a test environment (test mode), whatever its scheme', () => {
    for (const endpoint of ['http://127.0.0.1:4010/v1', 'https://llm.example.test/v1']) {
      expect(nightlyConfiguration({ ...configured, MENTAT_TEST_MODE: '1', MENTAT_SIMULATED_LEARNERS_MODEL_ENDPOINT: endpoint })).toMatchObject({ ok: false, reason: expect.stringMatching(/fittizio/) });
    }
  });

  it('accepts a local LLM reached in plain HTTP outside test mode', () => {
    expect(nightlyConfiguration({ ...configured, MENTAT_SIMULATED_LEARNERS_MODEL_ENDPOINT: 'http://127.0.0.1:11434/v1' }))
      .toMatchObject({ ok: true, input: { learnerModel: { endpoint: 'http://127.0.0.1:11434/v1' } } });
    expect(nightlyConfiguration({ ...configured, MENTAT_SIMULATED_LEARNERS_MODEL_ENDPOINT: 'ftp://llm.example.test/v1' })).toMatchObject({ ok: false });
  });

  it('carries the spend cap of the limits to the run', () => {
    expect(nightlyConfiguration(configured)).toMatchObject({ ok: true, input: { spendCapUsd: 2 } });
    expect(nightlyConfiguration(configured, { simulatedLearnersSpendCapUsd: 0.5 })).toMatchObject({ ok: true, input: { spendCapUsd: 0.5 } });
  });
});
