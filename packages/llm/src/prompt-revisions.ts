import type { ProviderRole } from '@mentat/contract';
import { readTestMode } from '../../instance/src/test-mode';
import { reviewerPromptVersion } from './reviewer-tool';

/**
 * The revision of the prompts and tool contracts of each role (T25). Bump the role's value with every change to what its model reads or
 * must answer: system prompts, tool names, descriptions and schemas, correction messages. A new revision gives the role's configuration a
 * new `modelConfigId` (§12 «Verifica dei modelli per ruolo»), so the role is to be verified again, and `mentat models gate` asks a valid
 * verification of it before the change is merged. `tests/T25-prompt-revision-hashes.test.ts` ties each revision to the hash of the texts
 * and schemas of the role's files and of the tools it is offered, as sent (`tests/fixtures/prompt-material.ts`): a change without a new
 * revision fails it.
 *  - tutor: `packages/llm/src/tutor-agent.ts`, `tutor-tools.ts`, `clarification-agent.ts`, `apps/worker/src/performance-proposals.ts`, and
 *    the whole of `apps/web/src/lib/tutor-context.ts`, the pure builder of its turn context (blocks, keys, fixed texts, which entries and in
 *    which order) and of the messages that answer a refused action;
 *  - solver: `packages/llm/src/solver-tool.ts` and its use in `apps/worker/src/exercise-preparation.ts`;
 *  - exercise_generator: `apps/worker/src/exercise-preparation.ts`, the read tools of `tutor-tools.ts`;
 *  - roadmap_generator: `apps/worker/src/roadmap-generation.ts`, `repository-roadmap-refresh.ts`, the read tools of `tutor-tools.ts`;
 *  - artifact_generator: `apps/worker/src/static-artifacts.ts`, `artifact-data-refresh.ts`, `packages/artifacts/src/chart-rules.ts`;
 *  - continuity_summary: `apps/worker/src/context-summaries.ts`.
 * The Reviewer's revision is `REVIEWER_PROMPT_VERSION` (`reviewer-tool.ts`), recorded on each of its verifications (I17).
 * Outside the hashes, so without a revision of their own: the data the Tutor's context carries, as the database readers return it (the log
 * of `readConversation`, the goal and roadmap, the learning projections, the evidence rows, the summaries, `activeAttachments`,
 * `readSessionReviewView`, `readTutorArtifactOutcomes`, `buildExerciseView`), which is the learner's and changes with those readers, not
 * with a text; and two helpers that `tutor-context.ts` shares with other screens, `attachmentPlaceholder`
 * (`packages/engine/src/context-summary.ts`, «[allegato archiviato: nome]») and `dataDate` (`packages/db/src/artifact-data.ts`, the date
 * of «dati aggiornati il …»). `REPHRASE_LABELS` is in `packages/engine/src/tutor-turn.ts`, under `TUTOR_RULES_REVISION`.
 */
export const ROLE_PROMPT_REVISIONS: Readonly<Record<Exclude<ProviderRole, 'reviewer'>, string>> = {
  tutor: 'tutor-prompt-v2',
  solver: 'solver-prompt-v1',
  exercise_generator: 'exercise-generator-prompt-v1',
  roadmap_generator: 'roadmap-generator-prompt-v1',
  artifact_generator: 'artifact-generator-prompt-v1',
  continuity_summary: 'continuity-summary-prompt-v1',
};

/** The revision of the Tutor loop rules applied by the code (§10: `packages/engine/src/tutor-turn.ts` and the turn of the worker). */
export const TUTOR_RULES_REVISION = 'tutor-rules-v1';

/**
 * The prompt version in the identity of every configuration saved before T25, and still in the Reviewer's: its prompt version is recorded
 * on each verification instead (I17), so a new Reviewer prompt asks the calibration again without changing the configuration.
 */
export const MODEL_VERIFICATION_PROMPT_VERSION = 'provider-verification-v1';

/**
 * The revisions of the first release with T25, which match the prompts and rules of the configurations saved before it (no revision in
 * their identity). Such a configuration keeps its verification state only while its role is still at this revision. Never change them.
 */
export const T25_BASE_REVISIONS: Readonly<Record<Exclude<ProviderRole, 'reviewer'>, string>> = {
  tutor: 'tutor-prompt-v1+tutor-rules-v1',
  solver: 'solver-prompt-v1',
  exercise_generator: 'exercise-generator-prompt-v1',
  roadmap_generator: 'roadmap-generator-prompt-v1',
  artifact_generator: 'artifact-generator-prompt-v1',
  continuity_summary: 'continuity-summary-prompt-v1',
};

const ROLES: readonly ProviderRole[] = ['tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary'];

/**
 * The current revision of prompts and rules of every role, as the code sees it. Only a test environment (MENTAT_TEST_MODE=1) may stand
 * in others: `MENTAT_TEST_PROMPT_REVISIONS` (JSON by role) and `MENTAT_TEST_RULE_REVISION`, as `MENTAT_TEST_REVIEWER_PROMPT_VERSION`.
 */
export function rolePromptRevisions(environment: NodeJS.ProcessEnv = process.env): Readonly<Record<ProviderRole, string>> {
  const { promptRevisions: promptRevisionsJson, ruleRevision } = readTestMode(environment);
  const promptRevisions = promptRevisionsJson ? JSON.parse(promptRevisionsJson) as Partial<Record<ProviderRole, string>> : {};
  return Object.fromEntries(ROLES.map((role) => {
    if (role === 'reviewer') return [role, reviewerPromptVersion(environment)];
    const prompt = promptRevisions[role] || ROLE_PROMPT_REVISIONS[role];
    return [role, role === 'tutor' ? `${prompt}+${ruleRevision ?? TUTOR_RULES_REVISION}` : prompt];
  })) as Record<ProviderRole, string>;
}

/** The prompt version that enters the `modelConfigId` of a configuration of the role. */
export function identityPromptVersion(role: ProviderRole, environment: NodeJS.ProcessEnv = process.env): string {
  return role === 'reviewer' ? MODEL_VERIFICATION_PROMPT_VERSION : rolePromptRevisions(environment)[role];
}
