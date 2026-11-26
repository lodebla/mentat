import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { RoadmapPatchOutputSchema } from '../../packages/contract/src/index';
import { CORE_TUTOR_TOOLS, HISTORY_TUTOR_TOOLS, REPOSITORY_TUTOR_TOOLS, REVIEWER_VERDICT_TOOL, SOLVER_FEEDBACK_TOOL } from '../../packages/llm/src/index';
import { summaryTool } from '../../apps/worker/src/context-summaries';
import { decisionTool, draftTool } from '../../apps/worker/src/exercise-preparation';
import { refreshRepositoryReferencesTool } from '../../apps/worker/src/repository-roadmap-refresh';
import { proposalTool } from '../../apps/worker/src/roadmap-generation';
import { ARTIFACT_TOOL } from '../../apps/worker/src/static-artifacts';

/**
 * T25: the files of what each role's model reads (prompts, tool names, descriptions and schemas, correction messages), as listed in
 * `packages/llm/src/prompt-revisions.ts`, and of the Tutor loop rules.
 */
export const PROMPT_SOURCES = {
  tutor: ['packages/llm/src/tutor-agent.ts', 'packages/llm/src/tutor-tools.ts', 'packages/llm/src/clarification-agent.ts', 'apps/worker/src/performance-proposals.ts'],
  solver: ['packages/llm/src/solver-tool.ts'],
  exercise_generator: ['apps/worker/src/exercise-preparation.ts', 'packages/llm/src/tutor-tools.ts'],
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
 * tool of the roadmap is its imported schema. Limit: the Tutor's turn context built in `apps/web/src/lib/tutor-conversation.ts` (keys such
 * as `evento`, `ripresa`, `richiesta_riformulazione`) is code interleaved with SQL and errors, not isolable texts: it is not covered.
 */
export const PROMPT_TOOLS: Readonly<Record<keyof typeof PROMPT_SOURCES, readonly unknown[]>> = {
  tutor: [...CORE_TUTOR_TOOLS, ...REPOSITORY_TUTOR_TOOLS, ...HISTORY_TUTOR_TOOLS],
  solver: [SOLVER_FEEDBACK_TOOL],
  exercise_generator: [draftTool, decisionTool, ...REPOSITORY_TUTOR_TOOLS],
  roadmap_generator: [proposalTool, RoadmapPatchOutputSchema, refreshRepositoryReferencesTool, ...REPOSITORY_TUTOR_TOOLS],
  artifact_generator: [ARTIFACT_TOOL],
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
 * The hash of what the model of `key` reads: the texts of its files and its tools as sent (`tools`, by default its own). The rules of the
 * Tutor loop are code, so their whole file counts.
 */
export function promptMaterialHash(root: string, key: keyof typeof PROMPT_SOURCES, tools: readonly unknown[] = PROMPT_TOOLS[key]): string {
  const hash = createHash('sha256');
  for (const path of PROMPT_SOURCES[key]) {
    const source = readFileSync(join(root, path), 'utf8');
    hash.update(JSON.stringify([path, key === 'tutor_rules' ? [source] : promptText(path, source)]));
  }
  if (tools.length > 0) hash.update(JSON.stringify(tools));
  return hash.digest('hex').slice(0, 16);
}
