import type { ProviderRole } from '../../contract/src/index';
import type { MemoryPolicyOverride } from '../../engine/src/memory';
import { instanceKind } from './instance-kind';

/**
 * B-TESTMODE (review B7): the only reader of the test switches that change product behaviour. With MENTAT_TEST_MODE=1, and only then,
 * a test environment may stand in other prompt and rule revisions (T25), another Reviewer prompt version (I17), another FSRS policy (V14),
 * another telemetry information text, or a missing artifact check (T24), as a change to the build would. The allowed seams (clock,
 * DNS, egress) keep their own readers.
 *
 * Every call reads the environment it is given (`process.env` by default) at that moment: callers pass their own environment, and tests
 * change `process.env` between cases.
 */
export interface TestMode {
  /** MENTAT_TEST_MODE=1. */
  readonly enabled: boolean;
  /** The names of the switches in effect, never their values. */
  readonly switches: readonly string[];
  readonly promptRevisions: Partial<Record<ProviderRole, string>>;
  readonly ruleRevision: string | undefined;
  readonly reviewerPromptVersion: string | undefined;
  readonly memoryPolicy: MemoryPolicyOverride;
  readonly telemetryInformationVersion: string | undefined;
  readonly artifactCheckerUnavailable: boolean;
}

export const TEST_MODE_REASON = 'modalità di test attiva';

export function readTestMode(environment: Readonly<Record<string, string | undefined>> = process.env): TestMode {
  const enabled = environment.MENTAT_TEST_MODE === '1';
  const read = (name: string) => (enabled ? environment[name]?.trim() || undefined : undefined);
  const promptRevisions = read('MENTAT_TEST_PROMPT_REVISIONS');
  const ruleRevision = read('MENTAT_TEST_RULE_REVISION');
  const reviewerPromptVersion = read('MENTAT_TEST_REVIEWER_PROMPT_VERSION');
  const memoryPolicy = read('MENTAT_TEST_MEMORY_POLICY');
  const telemetryInformationVersion = read('MENTAT_TEST_TELEMETRY_INFORMATION_VERSION');
  const artifactCheckerUnavailable = enabled && environment.MENTAT_TEST_ARTIFACT_CHECKER === 'unavailable';
  const inEffect: Record<string, boolean> = {
    MENTAT_TEST_PROMPT_REVISIONS: !!promptRevisions,
    MENTAT_TEST_RULE_REVISION: !!ruleRevision,
    MENTAT_TEST_REVIEWER_PROMPT_VERSION: !!reviewerPromptVersion,
    MENTAT_TEST_MEMORY_POLICY: !!memoryPolicy,
    MENTAT_TEST_TELEMETRY_INFORMATION_VERSION: !!telemetryInformationVersion,
    MENTAT_TEST_ARTIFACT_CHECKER: artifactCheckerUnavailable,
  };
  return {
    enabled,
    switches: Object.keys(inEffect).filter((name) => inEffect[name]).sort(),
    promptRevisions: promptRevisions ? JSON.parse(promptRevisions) as Partial<Record<ProviderRole, string>> : {},
    ruleRevision,
    reviewerPromptVersion,
    memoryPolicy: memoryPolicy ? JSON.parse(memoryPolicy) as MemoryPolicyOverride : {},
    telemetryInformationVersion,
    artifactCheckerUnavailable,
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
