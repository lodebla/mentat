import { instanceKind } from './instance-kind';

/**
 * B-TESTMODE (review B7): the only reader of the test switches that change product behaviour. With MENTAT_TEST_MODE=1, and only then,
 * a test environment may stand in other prompt and rule revisions (T25), another Reviewer prompt version (I17), another FSRS policy (V14),
 * another telemetry information text, a missing artifact check (T24), or every target of the approved roadmap counted as covered (TAUGHT:
 * the harness default, so a test that is not about the gate of study exercises needs no Tutor explanation first), as a change to the
 * build would. The allowed seams (clock, DNS, egress) keep their own readers.
 *
 * Every call reads the environment it is given (`process.env` by default) at that moment: callers pass their own environment, and tests
 * change `process.env` between cases. Nothing here parses a value: the two JSON overrides are passed on as they are (unset or empty means
 * absent) and parsed only by their consumer, so a malformed one fails that consumer alone, never the start-up line or the status.
 */
export interface TestMode {
  /** MENTAT_TEST_MODE=1. */
  readonly enabled: boolean;
  /** The names of the switches in effect, never their values. */
  readonly switches: readonly string[];
  /** MENTAT_TEST_PROMPT_REVISIONS as set: JSON by role, parsed by `rolePromptRevisions`. */
  readonly promptRevisions: string | undefined;
  readonly ruleRevision: string | undefined;
  readonly reviewerPromptVersion: string | undefined;
  /** MENTAT_TEST_MEMORY_POLICY as set: JSON, parsed by `buildMemoryPolicy`. */
  readonly memoryPolicy: string | undefined;
  readonly telemetryInformationVersion: string | undefined;
  readonly artifactCheckerUnavailable: boolean;
  /** MENTAT_TEST_TARGETS_COVERED=all: every target of the approved roadmap counts as covered, so the gate of study exercises never refuses. */
  readonly targetsCovered: boolean;
}

export const TEST_MODE_REASON = 'modalità di test attiva';

export function readTestMode(environment: Readonly<Record<string, string | undefined>> = process.env): TestMode {
  const enabled = environment.MENTAT_TEST_MODE === '1';
  const trimmed = (name: string) => (enabled ? environment[name]?.trim() || undefined : undefined);
  const asSet = (name: string) => (enabled ? environment[name] || undefined : undefined);
  const promptRevisions = asSet('MENTAT_TEST_PROMPT_REVISIONS');
  const ruleRevision = trimmed('MENTAT_TEST_RULE_REVISION');
  const reviewerPromptVersion = trimmed('MENTAT_TEST_REVIEWER_PROMPT_VERSION');
  const memoryPolicy = asSet('MENTAT_TEST_MEMORY_POLICY');
  const telemetryInformationVersion = trimmed('MENTAT_TEST_TELEMETRY_INFORMATION_VERSION');
  const artifactCheckerUnavailable = enabled && environment.MENTAT_TEST_ARTIFACT_CHECKER === 'unavailable';
  const targetsCovered = enabled && environment.MENTAT_TEST_TARGETS_COVERED === 'all';
  const inEffect: Record<string, boolean> = {
    MENTAT_TEST_PROMPT_REVISIONS: !!promptRevisions,
    MENTAT_TEST_RULE_REVISION: !!ruleRevision,
    MENTAT_TEST_REVIEWER_PROMPT_VERSION: !!reviewerPromptVersion,
    MENTAT_TEST_MEMORY_POLICY: !!memoryPolicy,
    MENTAT_TEST_TELEMETRY_INFORMATION_VERSION: !!telemetryInformationVersion,
    MENTAT_TEST_ARTIFACT_CHECKER: artifactCheckerUnavailable,
    MENTAT_TEST_TARGETS_COVERED: targetsCovered,
  };
  return {
    enabled,
    switches: Object.keys(inEffect).filter((name) => inEffect[name]).sort(),
    promptRevisions,
    ruleRevision,
    reviewerPromptVersion,
    memoryPolicy,
    telemetryInformationVersion,
    artifactCheckerUnavailable,
    targetsCovered,
  };
}

/** The line web and worker write at start while test mode is active, or null: switch names only, never values. */
export function testModeStartupLine(mode: TestMode): string | null {
  if (!mode.enabled) return null;
  return `Modalità di test attiva (MENTAT_TEST_MODE=1): ${mode.switches.length > 0 ? `interruttori attivi: ${mode.switches.join(', ')}` : 'nessun interruttore attivo'}.`;
}

/**
 * The test-mode section of the operational status: present, and the status degraded, while test mode is active on an instance that
 * does not declare itself a test instance (`MENTAT_INSTANCE_KIND=test`, as the harness instances and the nightly one do).
 */
export function testModeStatus(environment: Readonly<Record<string, string | undefined>> = process.env): { readonly reason: string; readonly switches: string[] } | null {
  const mode = readTestMode(environment);
  if (!mode.enabled) return null;
  let declaredTest = false;
  try {
    declaredTest = instanceKind(environment) === 'test';
  } catch {
    // An invalid declaration is not a test instance (`/ready` already answers 503 for it).
  }
  return declaredTest ? null : { reason: TEST_MODE_REASON, switches: [...mode.switches] };
}
