import type { ProviderRole } from '@mentat/contract';
import { readTestMode } from '../../instance/src/test-mode';
import { reviewerPromptVersion } from './reviewer-tool';
import { pluginRegistry } from './plugin-registry';

/**
 * The revision of the prompts and tool contracts of each role (T25). Bump the role's value with every change to what its model reads or
 * must answer: system prompts, tool names, descriptions and schemas, correction messages. A new revision gives the role's configuration a
 * new `modelConfigId` (§12 «Verifica dei modelli per ruolo»), so the role is to be verified again, and `mentat models gate` asks a valid
 * verification of it before the change is merged. `tests/T25-prompt-revision-hashes.test.ts` ties each revision to the hash of the texts
 * and schemas of the role's files and of the tools it is offered, as sent (`tests/fixtures/prompt-material.ts`): a change without a new
 * revision fails it.
 *  - tutor: `packages/llm/src/tutor-agent.ts`, `tutor-tools.ts`, `tutor-questions.ts`, `teach-back.ts`, `critic.ts`, `pupil.ts` (whole), `clarification-agent.ts`, `apps/worker/src/performance-proposals.ts`,
 *    the whole of `apps/web/src/lib/tutor-context.ts`, the pure builder of its turn context (blocks, keys, fixed texts, which entries and in
 *    which order, the preparation turn and what `read_pretest` returns) and of the messages that answer a refused action, the whole of
 *    `packages/engine/src/study-coach.ts` (local technique and hint), `packages/engine/src/preparation-context.ts` (the block `preparazione` of a turn in preparation, TUTORPREP), and the texts of
 *    `packages/db/src/model-read-texts.ts` (the fixed texts the database readers and the repository and history tools put into what it
 *    reads) and of `packages/engine/src/context-summary.ts` (the placeholders of archived and deleted attachments, the citation lines of a summary);
 *  - solver: `packages/llm/src/solver-tool.ts` and its use in `apps/worker/src/exercise-preparation.ts`;
 *  - exercise_generator: `apps/worker/src/exercise-preparation.ts`, the read tools of `tutor-tools.ts`;
 *  - roadmap_generator: `apps/worker/src/roadmap-generation.ts`, `repository-roadmap-refresh.ts`, the read tools of `tutor-tools.ts`;
 *  - artifact_generator: `apps/worker/src/static-artifacts.ts`, `artifact-data-refresh.ts`, `packages/artifacts/src/chart-rules.ts`;
 *  - continuity_summary: `apps/worker/src/context-summaries.ts`.
 * The Reviewer's revision is `REVIEWER_PROMPT_VERSION` (`reviewer-tool.ts`), recorded on each of its verifications (I17).
 * Outside the hashes, so without a revision of their own, is the logic of the database readers and tools that decides which data the
 * Tutor's context carries and what of it is withheld: the queries and selection of `readConversation` (entries, artifacts and their
 * notes, blocks, resumptions), `buildExerciseView`, `readSessionReviewView`, `readTutorArtifactOutcomes`, `activeAttachments`, of
 * `createRepositoryReader` and of `listSessions`, `searchHistory`, `readHistory`, `readPretest`, `searchNotebook` and `searchWeb`
 * (how they select and rank results), and the reads of the goal, the roadmap,
 * the preparation facts, the learning projections, the evidence rows and the summaries in `apps/web/src/lib/tutor-conversation.ts`; the selection of the prerequisites to
 * revisit, `reviewConversationScope` (`packages/engine/src/review-conversation.ts`); the redaction of archived and deleted attachments,
 * `inactiveSourcePlaceholders` and `withoutInactiveSourceContent` (`packages/db/src/attachment-archive.ts`), applied to the conversation
 * and, by `withoutInactiveSources`, to the reads kept for a retry; the redaction of other projects' sources in `readHistory`. Hashing those
 * modules whole would ask a new verification of the Tutor at every change to their SQL, their errors or the other screens they serve.
 * The texts of `readConversation` the context never carries stay in it: the failure message of a turn (the conversation has it only once
 * its latest turn failed, and the context is built during a running turn) and the labels of a stopped or queued message (the context drops
 * interrupted and queued messages). The repository tools' texts also reach the exercise and
 * roadmap generators, whose fingerprints do not list `model-read-texts.ts`. `REPHRASE_LABELS` is in `packages/engine/src/tutor-turn.ts`,
 * under `TUTOR_RULES_REVISION`.
 */
export const ROLE_PROMPT_REVISIONS: Readonly<Record<Exclude<ProviderRole, 'reviewer'>, string>> = {
  tutor: 'tutor-prompt-v31',
  solver: 'solver-prompt-v2',
  exercise_generator: 'exercise-generator-prompt-v14',
  roadmap_generator: 'roadmap-generator-prompt-v7',
  artifact_generator: 'artifact-generator-prompt-v6',
  continuity_summary: 'continuity-summary-prompt-v1',
};

/** The revision of the Tutor loop rules applied by the code (§10: `packages/engine/src/tutor-turn.ts` and the turn of the worker). */
export const TUTOR_RULES_REVISION = 'tutor-rules-v5';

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
  const plugins = pluginRegistry(environment);
  return Object.fromEntries(ROLES.map((role) => {
    if (role === 'reviewer') return [role, reviewerPromptVersion(environment)];
    const prompt = promptRevisions[role] || ROLE_PROMPT_REVISIONS[role];
    if (role === 'tutor') return [role, `${prompt}+${ruleRevision ?? TUTOR_RULES_REVISION}${plugins.tutor}`];
    return [role, role === 'exercise_generator' ? prompt + plugins.exercise_generator : prompt];
  })) as Record<ProviderRole, string>;
}

/** The prompt version that enters the `modelConfigId` of a configuration of the role. */
export function identityPromptVersion(role: ProviderRole, environment: NodeJS.ProcessEnv = process.env): string {
  return role === 'reviewer' ? MODEL_VERIFICATION_PROMPT_VERSION : rolePromptRevisions(environment)[role];
}
