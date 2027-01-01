import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { CriticFocusSchema, RoadmapPatchOutputSchema, TeachBackStrategySchema } from '../../packages/contract/src/index';
import { CONTESTATION_TOOL, CORE_TUTOR_TOOLS, HISTORY_TUTOR_TOOLS, NOTEBOOK_TUTOR_TOOL, OPEN_NODE_TUTOR_TOOL, REPOSITORY_TUTOR_TOOLS, REVIEWER_VERDICT_TOOL, SOLVER_FEEDBACK_TOOL, WEB_SEARCH_TUTOR_TOOL, challengeTurn, contrastTurn, simplifyTurn, teachBackTurn, workedExampleTurn } from '../../packages/llm/src/index';
import { notebookLessonTool } from '../../packages/llm/src/notebook-lesson';
import { summaryTool } from '../../apps/worker/src/context-summaries';
import { decisionTool, draftTool, repairDecisionTool } from '../../apps/worker/src/exercise-preparation';
import { refreshRepositoryReferencesTool } from '../../apps/worker/src/repository-roadmap-refresh';
import { proposalTool } from '../../apps/worker/src/roadmap-generation';
import { artifactTool } from '../../apps/worker/src/static-artifacts';

/**
 * T25: the files of what each role's model reads (prompts, tool names, descriptions and schemas, correction messages), as listed in
 * `packages/llm/src/prompt-revisions.ts`, and of the Tutor loop rules. The Tutor's include the pure builders of its turn context
 * (`tutor-context.ts`, and `preparation-context.ts` for a turn in preparation) and the fixed texts that the database readers and tools put
 * into what it reads (`model-read-texts.ts`, `context-summary.ts`).
 */
export const PROMPT_SOURCES = {
  tutor: ['packages/llm/src/tutor-agent.ts', 'packages/llm/src/tutor-plugins.ts', 'packages/llm/src/plugins.ts', 'packages/llm/src/tutor-tools.ts', 'packages/llm/src/tutor-questions.ts', 'packages/llm/src/teach-back.ts', 'packages/llm/src/critic.ts', 'packages/llm/src/pupil.ts', 'packages/llm/src/clarification-agent.ts', 'packages/llm/src/contestation-reply.ts', 'packages/llm/src/contestation-context.ts', 'apps/worker/src/performance-proposals.ts', 'apps/web/src/lib/tutor-context.ts', 'apps/web/src/lib/exercise-focus.ts', 'apps/web/src/lib/node-evidence.ts',
    'packages/llm/src/notebook-lesson.ts', 'packages/llm/src/worked-example.ts', 'packages/llm/src/contrast.ts', 'packages/llm/src/contrast-values.ts',
    'packages/llm/src/challenge.ts', 'packages/llm/src/challenge-values.ts',
    'packages/llm/src/simplify.ts', 'packages/llm/src/simplify-values.ts',
    'packages/engine/src/study-coach.ts', 'packages/engine/src/error-history.ts', 'packages/engine/src/preparation-context.ts', 'packages/db/src/model-read-texts.ts', 'packages/engine/src/context-summary.ts'],
  solver: ['packages/llm/src/solver-tool.ts'],
  exercise_generator: ['apps/worker/src/exercise-preparation.ts', 'apps/worker/src/exercise-plugins.ts', 'packages/llm/src/plugins.ts', 'packages/llm/src/tutor-tools.ts'],
  roadmap_generator: ['apps/worker/src/roadmap-generation.ts', 'apps/worker/src/repository-roadmap-refresh.ts', 'packages/llm/src/tutor-tools.ts'],
  // The chart rules give the generator back its correction messages.
  artifact_generator: ['apps/worker/src/static-artifacts.ts', 'apps/worker/src/artifact-data-refresh.ts', 'packages/artifacts/src/chart-rules.ts'],
  continuity_summary: ['apps/worker/src/context-summaries.ts'],
  reviewer: ['packages/llm/src/reviewer-tool.ts'],
  tutor_rules: ['packages/engine/src/tutor-turn.ts'],
} as const;

/**
 * The tools each role's model is offered, as sent: serialized, they carry the schemas imported from other packages (`ExerciseItemSchema`,
 * `ReviewerVerdictSchema`, `RoadmapProposalSchema`, `RoadmapPatchOutputSchema`, `CodeRefSchema`, `NextReasonSchema`, `UuidSchema`), which
 * the texts of the files above do not show. Tools that are not exported and only use their file's own schemas are in those texts; the patch
 * tool of the roadmap is its imported schema. What stays outside is the logic of the database readers and tools that selects and redacts
 * the data the Tutor's context carries (`readConversation`, `reviewConversationScope`, `withoutInactiveSourceContent`, `readHistory`, …),
 * named in full with the reason in `packages/llm/src/prompt-revisions.ts`.
 */
export const PROMPT_TOOLS: Readonly<Record<keyof typeof PROMPT_SOURCES, readonly unknown[]>> = {
  tutor: [...CORE_TUTOR_TOOLS, ...REPOSITORY_TUTOR_TOOLS, ...HISTORY_TUTOR_TOOLS, OPEN_NODE_TUTOR_TOOL, NOTEBOOK_TUTOR_TOOL, WEB_SEARCH_TUTOR_TOOL, CONTESTATION_TOOL,
    notebookLessonTool,
    ...[undefined, ...TeachBackStrategySchema.anyOf.map((item) => item.const)].flatMap((strategy) =>
      teachBackTurn({ conceptId: 'a', title: 'Alfa', text: 'Una regola', strategy }).registry.tools),
    ...teachBackTurn({ conceptId: 'a', title: 'Alfa', text: 'Una domanda', strategy: 'socratic' }).registry.tools,
    ...workedExampleTurn({ conceptId: 'a', source: 'Una domanda', request: 'Un esempio' }).registry.tools,
    ...contrastTurn({ conceptId: 'a', source: 'Una domanda', request: 'Un confronto' }).registry.tools,
    ...challengeTurn({ conceptId: 'a', source: 'Una domanda', request: 'Una sfida' }, []).registry.tools,
    ...simplifyTurn({ conceptId: 'a', source: 'Una domanda', request: 'Più semplice' }).registry.tools,
    ...CriticFocusSchema.anyOf.flatMap(({ const: focus }) => teachBackTurn({ conceptId: 'a', title: 'Alfa', strategy: 'critico',
      text: 'Un motivo', defense: { choice: 'Una scelta', focus } }).registry.tools)],
  solver: [SOLVER_FEEDBACK_TOOL],
  exercise_generator: [draftTool, decisionTool, repairDecisionTool, ...REPOSITORY_TUTOR_TOOLS],
  roadmap_generator: [proposalTool, RoadmapPatchOutputSchema, refreshRepositoryReferencesTool, ...REPOSITORY_TUTOR_TOOLS],
  artifact_generator: [artifactTool('diagram'), artifactTool('chart'), artifactTool('interactive_chart'), artifactTool('interactive'), artifactTool('animation')],
  continuity_summary: [summaryTool],
  reviewer: [REVIEWER_VERDICT_TOOL],
  tutor_rules: [],
};

const SQL = /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i;

/**
 * What a model reads in a prompt file: its texts (string and template literals, SQL and module paths aside) and the numbers of its TypeBox
 * schemas, in order. The rest of the code may change without a new revision.
 */
function promptText(path: string, source: string): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const texts: string[] = [];
  const inSchema = (node: ts.Node): boolean => {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isCallExpression(parent) && parent.expression.getText(file).startsWith('Type.')) return true;
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (!SQL.test(node.text)) texts.push(node.text);
    } else if (ts.isNumericLiteral(node) && inSchema(node)) {
      texts.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return texts;
}

/**
 * The files that count whole, not by their texts: the rules of the Tutor loop, and the builders of the Tutor's context, whose keys are
 * identifiers and whose filters and order decide what the Tutor reads as much as its texts do.
 */
const WHOLE_SOURCES: readonly string[] = ['packages/llm/src/contestation-context.ts', 'packages/engine/src/tutor-turn.ts', 'apps/web/src/lib/tutor-context.ts', 'apps/web/src/lib/exercise-focus.ts', 'apps/web/src/lib/node-evidence.ts', 'packages/engine/src/error-history.ts', 'packages/llm/src/teach-back.ts', 'packages/llm/src/critic.ts', 'packages/llm/src/pupil.ts', 'packages/llm/src/worked-example.ts', 'packages/llm/src/contrast.ts', 'packages/llm/src/contrast-values.ts', 'packages/llm/src/simplify.ts', 'packages/llm/src/simplify-values.ts', 'packages/engine/src/preparation-context.ts'];

/** The hash of what the model of `key` reads: the texts of its files, or the whole of a file of `WHOLE_SOURCES`, and its tools as sent (`tools`, by default its own). */
export function promptMaterialHash(root: string, key: keyof typeof PROMPT_SOURCES, tools: readonly unknown[] = PROMPT_TOOLS[key]): string {
  const hash = createHash('sha256');
  for (const path of PROMPT_SOURCES[key]) {
    const source = readFileSync(join(root, path), 'utf8');
    hash.update(JSON.stringify([path, WHOLE_SOURCES.includes(path) ? [source] : promptText(path, source)]));
  }
  if (tools.length > 0) hash.update(JSON.stringify(tools));
  return hash.digest('hex').slice(0, 16);
}
