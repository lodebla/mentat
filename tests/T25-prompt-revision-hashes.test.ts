import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REVIEWER_PROMPT_VERSION, REVIEWER_VERDICT_TOOL, ROLE_PROMPT_REVISIONS, TUTOR_RULES_REVISION } from '../packages/llm/src/index';
import { PROMPT_SOURCES, PROMPT_TOOLS, promptMaterialHash } from './fixtures/prompt-material';

// T25: a change to what a role's model reads asks a new revision, so that the role is verified again and `mentat models gate` asks it
// before the merge. It does not judge the prompts, it only ties each recorded revision to the hash of what its model reads.
// Each revision with the hash of what its model reads; a new revision adds a row, a recorded row never changes. Once only, in the closing
// review of T25 (F2), the hashes of the current revisions were recorded again: the hash also took in the tools as sent and the chart rules,
// with no change to what the models read. Before the merge of T25 the Tutor hash was recorded once more: I21 moved the feedback string of
// the Tutor loop into a variable (packages/llm/src/tutor-agent.ts), which changes the order of the strings and not what the model reads.
// B-TESTMODE recorded the Reviewer hash again: `reviewerPromptVersion` (packages/llm/src/reviewer-tool.ts) reads its test switch through
// packages/instance/src/test-mode.ts, which drops the literal '1' of MENTAT_TEST_MODE from that file and not what the model reads.
// SQL2 made the Tutor hash change (82763bb4): a row type of apps/worker/src/performance-proposals.ts gained the literal 'retry_after_ms',
// a TypeScript type and not what the model reads. The hash was recorded again.
// FPRINT added the builder of the Tutor's turn context (apps/web/src/lib/tutor-context.ts) and the fixed texts the database readers and tools
// put into what the Tutor reads (packages/db/src/model-read-texts.ts, packages/engine/src/context-summary.ts) to the Tutor's material:
// tutor-prompt-v2.
const RECORDED: Readonly<Record<keyof typeof PROMPT_SOURCES, Readonly<Record<string, string>>>> = {
  tutor: { 'tutor-prompt-v1': 'be6fc16793405759', 'tutor-prompt-v2': '7d1fb1c0cb4da76a' },
  solver: { 'solver-prompt-v1': '8d983f9bfcbab7ea' },
  exercise_generator: { 'exercise-generator-prompt-v1': 'a9a054987185f27e' },
  roadmap_generator: { 'roadmap-generator-prompt-v1': '3fac837dceab34b9' },
  artifact_generator: { 'artifact-generator-prompt-v1': '35e2e054de54f85a' },
  continuity_summary: { 'continuity-summary-prompt-v1': 'c2c6c65c186cc37e' },
  reviewer: { 'reviewer-prompt-v2': '8da11b1ea6458065' },
  tutor_rules: { 'tutor-rules-v1': 'c1ad52fc3b353fae' },
};

const CURRENT: Readonly<Record<keyof typeof PROMPT_SOURCES, { readonly revision: string; readonly where: string }>> = {
  ...Object.fromEntries(Object.entries(ROLE_PROMPT_REVISIONS).map(([role, revision]) => [role, { revision, where: `ROLE_PROMPT_REVISIONS.${role} in packages/llm/src/prompt-revisions.ts` }])) as Record<keyof typeof ROLE_PROMPT_REVISIONS, { revision: string; where: string }>,
  reviewer: { revision: REVIEWER_PROMPT_VERSION, where: 'REVIEWER_PROMPT_VERSION in packages/llm/src/reviewer-tool.ts' },
  tutor_rules: { revision: TUTOR_RULES_REVISION, where: 'TUTOR_RULES_REVISION in packages/llm/src/prompt-revisions.ts' },
};

describe('T25 revisions of prompts and rules', () => {
  it.each(Object.keys(PROMPT_SOURCES) as (keyof typeof PROMPT_SOURCES)[])('%s: what its model reads matches its revision', (key) => {
    const { revision, where } = CURRENT[key];
    const hash = promptMaterialHash(fileURLToPath(new URL('..', import.meta.url)), key);
    const recorded = RECORDED[key][revision];
    const files = `${PROMPT_SOURCES[key].join(', ')} and the tools of PROMPT_TOOLS in tests/fixtures/prompt-material.ts`;
    expect(recorded, `New revision ${revision} of ${key}: record it in RECORDED of tests/T25-prompt-revision-hashes.test.ts as '${revision}': '${hash}'.`).toBeDefined();
    expect(hash, `What the ${key} model reads changed (${files}) but its revision is still ${revision}: bump ${where}, then add the new revision `
      + `with its hash '${hash}' to RECORDED of tests/T25-prompt-revision-hashes.test.ts (never change a recorded hash), and attach the `
      + 'report of `mentat models gate` to the pull request.').toBe(recorded);
  });

  it('sees a change to a schema a tool imports from another package', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    // The Reviewer's verdict schema lives in the engine, not in the Reviewer's prompt file.
    const parameters = structuredClone(REVIEWER_VERDICT_TOOL.parameters) as { properties: { criteria: Record<string, unknown> } };
    parameters.properties.criteria.description = 'Un criterio per voce.';
    expect(PROMPT_TOOLS.reviewer).toContain(REVIEWER_VERDICT_TOOL);
    expect(promptMaterialHash(root, 'reviewer', [{ ...REVIEWER_VERDICT_TOOL, parameters }])).not.toBe(promptMaterialHash(root, 'reviewer'));
  });

  // FPRINT: the builder of the Tutor's turn context counts whole (a key is an identifier, not a text, and it changes what the Tutor reads);
  // the fixed texts of the database readers count by their texts.
  it.each([
    { what: 'the builder of the Tutor context', path: 'apps/web/src/lib/tutor-context.ts', from: 'ripresa: { sospesaIl', to: 'ripresa_nodo: { sospesaIl' },
    { what: 'a chart note of the conversation', path: 'packages/db/src/model-read-texts.ts', from: 'Il grafico non si è potuto mostrare.', to: 'Il grafico non è stato mostrato.' },
  ])('sees a change to $what in the Tutor fingerprint and in no other', ({ path: changedPath, from, to }) => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const keys = Object.keys(PROMPT_SOURCES) as (keyof typeof PROMPT_SOURCES)[];
    expect(PROMPT_SOURCES.tutor).toContain(changedPath);
    const copy = mkdtempSync(join(tmpdir(), 'fprint-'));
    try {
      for (const path of new Set(keys.flatMap((key) => PROMPT_SOURCES[key]))) {
        mkdirSync(dirname(join(copy, path)), { recursive: true });
        copyFileSync(join(root, path), join(copy, path));
      }
      const hashes = (at: string) => Object.fromEntries(keys.map((key) => [key, promptMaterialHash(at, key)]));
      const before = hashes(root);
      expect(hashes(copy)).toEqual(before);
      const source = readFileSync(join(copy, changedPath), 'utf8');
      const changed = source.replace(from, to);
      expect(changed).not.toBe(source);
      writeFileSync(join(copy, changedPath), changed);
      const { tutor, ...others } = hashes(copy);
      expect(tutor).not.toBe(before.tutor);
      expect(others).toEqual(Object.fromEntries(keys.filter((key) => key !== 'tutor').map((key) => [key, before[key]])));
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
