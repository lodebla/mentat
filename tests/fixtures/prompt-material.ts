import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

/**
 * T25: the files of what each role's model reads (prompts, tool names, descriptions and schemas, correction messages), as listed in
 * `packages/llm/src/prompt-revisions.ts`, and of the Tutor loop rules.
 */
export const PROMPT_SOURCES = {
  tutor: ['packages/llm/src/tutor-agent.ts', 'packages/llm/src/tutor-tools.ts', 'packages/llm/src/clarification-agent.ts', 'apps/worker/src/performance-proposals.ts'],
  solver: ['packages/llm/src/solver-tool.ts'],
  exercise_generator: ['apps/worker/src/exercise-preparation.ts', 'packages/llm/src/tutor-tools.ts'],
  roadmap_generator: ['apps/worker/src/roadmap-generation.ts', 'apps/worker/src/repository-roadmap-refresh.ts', 'packages/llm/src/tutor-tools.ts'],
  artifact_generator: ['apps/worker/src/static-artifacts.ts', 'apps/worker/src/artifact-data-refresh.ts'],
  continuity_summary: ['apps/worker/src/context-summaries.ts'],
  reviewer: ['packages/llm/src/reviewer-tool.ts'],
  tutor_rules: ['packages/engine/src/tutor-turn.ts'],
} as const;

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

/** The hash of what the model of `key` reads; the rules of the Tutor loop are code, so their whole file counts. */
export function promptMaterialHash(root: string, key: keyof typeof PROMPT_SOURCES): string {
  const hash = createHash('sha256');
  for (const path of PROMPT_SOURCES[key]) {
    const source = readFileSync(join(root, path), 'utf8');
    hash.update(JSON.stringify([path, key === 'tutor_rules' ? [source] : promptText(path, source)]));
  }
  return hash.digest('hex').slice(0, 16);
}
