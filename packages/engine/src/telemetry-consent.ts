/** The telemetry consent rules (§16.9), shared by the web (preferences) and the worker (Content copies). */
export type TelemetryLevel = 'diagnostics' | 'quality' | 'content';
export type TelemetryScope = 'instance' | 'account';
export type DeploymentMode = 'self-hosted' | 'managed';

/** The latest decision of one scope and level. `order` is its position in the sequence shared with the Content sources. */
export interface TelemetryDecisionState {
  readonly scope: TelemetryScope;
  readonly level: TelemetryLevel;
  readonly enabled: boolean;
  readonly destination: string | null;
  readonly informationVersion: string;
  readonly order: number;
}

export interface TelemetryConsentInput {
  readonly deploymentMode: DeploymentMode;
  readonly birthYear: number | null;
  readonly isTest: boolean;
  readonly now: Date;
  /** The destination declared by the instance; null when none is configured. */
  readonly destination: string | null;
  /** The version of the information text the processes run with. */
  readonly informationVersion: string;
  readonly decisions: readonly TelemetryDecisionState[];
}

export interface TelemetryConsent {
  readonly isMinor: boolean;
  readonly requiresChoice: boolean;
  readonly choices: {
    readonly account: Readonly<Record<TelemetryLevel, boolean | null>>;
    readonly instance: Readonly<Record<TelemetryLevel, boolean>> | null;
  };
  readonly authorized: Readonly<Record<TelemetryLevel, boolean>>;
  /**
   * With Content authorized, the position after which a source is covered by the current decisions: one produced before
   * them (before a new information text was accepted, before a revocation was withdrawn) is never copied. Null otherwise.
   */
  readonly contentSince: number | null;
  /** The same position for Quality: a fact produced before the current decisions that authorize Quality is never aggregated. */
  readonly qualitySince: number | null;
}

export function isMinorBirthYear(birthYear: number | null, now: Date): boolean {
  return birthYear === null || now.getUTCFullYear() <= birthYear + 18;
}

export function telemetryConsent(input: TelemetryConsentInput): TelemetryConsent {
  const isMinor = isMinorBirthYear(input.birthYear, input.now);
  const latest = new Map(input.decisions.map((decision) => [`${decision.scope}:${decision.level}`, decision]));
  const current = (scope: TelemetryScope, level: TelemetryLevel): TelemetryDecisionState | undefined => {
    const decision = latest.get(`${scope}:${level}`);
    return decision && decision.destination === input.destination && decision.informationVersion === input.informationVersion ? decision : undefined;
  };
  const defaultChoice = (scope: TelemetryScope, level: TelemetryLevel): boolean => {
    if (scope === 'account' && (isMinor || input.isTest) && level !== 'diagnostics') return false;
    return level !== 'content';
  };
  const choice = (scope: TelemetryScope, level: TelemetryLevel): boolean => current(scope, level)?.enabled ?? defaultChoice(scope, level);
  const selfHosted = input.deploymentMode === 'self-hosted';
  const required: ReadonlyArray<readonly [TelemetryScope, TelemetryLevel]> = selfHosted
    ? [['instance', 'diagnostics'], ['instance', 'quality'], ['instance', 'content'], ['account', 'quality'], ['account', 'content']]
    : [['account', 'diagnostics'], ['account', 'quality'], ['account', 'content']];
  const requiresChoice = input.birthYear === null || required.some(([scope, level]) => current(scope, level) === undefined);
  const destinationReady = input.destination !== null;
  const deciding: TelemetryScope = selfHosted ? 'instance' : 'account';
  const restricted = isMinor || input.isTest;
  const authorized = {
    diagnostics: !requiresChoice && destinationReady && choice(deciding, 'diagnostics'),
    quality: !requiresChoice && destinationReady && !restricted && choice(deciding, 'quality') && choice('account', 'quality'),
    content: !requiresChoice && destinationReady && !restricted && choice(deciding, 'content') && choice('account', 'content'),
  };
  const since = requiresChoice ? 0 : Math.max(...required.map(([scope, level]) => current(scope, level)!.order));
  return {
    isMinor,
    requiresChoice,
    choices: {
      account: {
        diagnostics: selfHosted ? null : choice('account', 'diagnostics'),
        quality: choice('account', 'quality'),
        content: choice('account', 'content'),
      },
      instance: selfHosted
        ? { diagnostics: choice('instance', 'diagnostics'), quality: choice('instance', 'quality'), content: choice('instance', 'content') }
        : null,
    },
    authorized,
    contentSince: authorized.content ? since : null,
    qualitySince: authorized.quality ? since : null,
  };
}
