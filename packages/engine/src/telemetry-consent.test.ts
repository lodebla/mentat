import { describe, expect, it } from 'vitest';
import { telemetryConsent, type TelemetryConsentInput, type TelemetryDecisionState } from './telemetry-consent';

const now = new Date('2026-06-01T00:00:00.000Z');
const destination = 'https://collector.example.test';
const version = 'telemetry-v1';
const decision = (scope: TelemetryDecisionState['scope'], level: TelemetryDecisionState['level'], enabled: boolean, order: number, informationVersion = version): TelemetryDecisionState =>
  ({ scope, level, enabled, destination, informationVersion, order });
const selfHostedChoices = (content: { instance: boolean; account: boolean }, informationVersion = version): TelemetryDecisionState[] => [
  decision('instance', 'diagnostics', false, 1, informationVersion), decision('instance', 'quality', false, 2, informationVersion),
  decision('instance', 'content', content.instance, 3, informationVersion), decision('account', 'quality', false, 4, informationVersion),
  decision('account', 'content', content.account, 5, informationVersion),
];
const consent = (input: Partial<TelemetryConsentInput>) => telemetryConsent({
  deploymentMode: 'self-hosted', birthYear: 1990, isTest: false, now, destination, informationVersion: version, decisions: [], ...input,
});

describe('Content consent', () => {
  it('in self-hosted requires both the administrator decision and the learner consent', () => {
    expect(consent({ decisions: selfHostedChoices({ instance: true, account: true }) })).toMatchObject({ authorized: { content: true }, contentSince: 5 });
    expect(consent({ decisions: selfHostedChoices({ instance: false, account: true }) })).toMatchObject({ authorized: { content: false }, contentSince: null });
    expect(consent({ decisions: selfHostedChoices({ instance: true, account: false }) })).toMatchObject({ authorized: { content: false }, contentSince: null });
  });

  it('in the managed service the learner decides, after the choice', () => {
    const managed = [decision('account', 'diagnostics', false, 7), decision('account', 'quality', false, 8), decision('account', 'content', true, 9)];
    expect(consent({ deploymentMode: 'managed', decisions: managed })).toMatchObject({ authorized: { content: true }, contentSince: 9 });
    expect(consent({ deploymentMode: 'managed', decisions: managed.slice(0, 2) })).toMatchObject({ requiresChoice: true, authorized: { content: false } });
  });

  it('suspends Content when the information text changes, until a consent for the current version', () => {
    const old = selfHostedChoices({ instance: true, account: true }, 'telemetry-v0');
    expect(consent({ decisions: old })).toMatchObject({ requiresChoice: true, authorized: { content: false }, contentSince: null });
    const renewedInstance = [...old.slice(0, 3).map((entry, index) => ({ ...entry, informationVersion: version, order: 10 + index })), ...old.slice(3)];
    expect(consent({ decisions: renewedInstance })).toMatchObject({ authorized: { content: false } });
  });

  it('never authorizes minors, test accounts or a missing destination', () => {
    const decisions = selfHostedChoices({ instance: true, account: true });
    expect(consent({ decisions, birthYear: 2012 })).toMatchObject({ isMinor: true, authorized: { content: false } });
    expect(consent({ decisions, isTest: true })).toMatchObject({ authorized: { content: false } });
    expect(consent({ decisions: decisions.map((entry) => ({ ...entry, destination: null })), destination: null })).toMatchObject({ authorized: { content: false } });
  });

  it('places the authorization after the latest decision it relies on', () => {
    const decisions = selfHostedChoices({ instance: true, account: true }).map((entry) => (entry.level === 'diagnostics' ? { ...entry, order: 40 } : entry));
    expect(consent({ decisions }).contentSince).toBe(40);
  });
});

describe('Quality consent', () => {
  const choices = (quality: { instance: boolean; account: boolean }): TelemetryDecisionState[] => [
    decision('instance', 'diagnostics', false, 1), decision('instance', 'quality', quality.instance, 2), decision('instance', 'content', false, 3),
    decision('account', 'quality', quality.account, 4), decision('account', 'content', false, 5),
  ];

  it('needs the completed choice, the instance and the learner, and places the authorization after the decisions', () => {
    expect(consent({ decisions: choices({ instance: true, account: true }) })).toMatchObject({ authorized: { quality: true }, qualitySince: 5 });
    expect(consent({ decisions: choices({ instance: false, account: true }) })).toMatchObject({ authorized: { quality: false }, qualitySince: null });
    expect(consent({ decisions: choices({ instance: true, account: false }) })).toMatchObject({ authorized: { quality: false }, qualitySince: null });
    expect(consent({ decisions: choices({ instance: true, account: true }).slice(0, 4) })).toMatchObject({ requiresChoice: true, authorized: { quality: false }, qualitySince: null });
  });

  it('never includes minors, test accounts or an instance without destination', () => {
    const decisions = choices({ instance: true, account: true });
    expect(consent({ decisions, birthYear: 2012 })).toMatchObject({ authorized: { quality: false }, qualitySince: null });
    expect(consent({ decisions, isTest: true })).toMatchObject({ authorized: { quality: false }, qualitySince: null });
    expect(consent({ decisions: decisions.map((entry) => ({ ...entry, destination: null })), destination: null })).toMatchObject({ authorized: { quality: false }, qualitySince: null });
  });
});
