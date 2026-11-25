import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REVIEWER_PROMPT_VERSION, ROLE_PROMPT_REVISIONS, TUTOR_RULES_REVISION } from '../packages/llm/src/index';
import { PROMPT_SOURCES, promptMaterialHash } from './fixtures/prompt-material';

// T25: a change to what a role's model reads asks a new revision, so that the role is verified again and `mentat models gate` asks it
// before the merge. It does not judge the prompts, it only ties each recorded revision to the hash of what its model reads.
// Each revision with the hash of what its model reads; a new revision adds a row, a recorded row never changes.
const RECORDED: Readonly<Record<keyof typeof PROMPT_SOURCES, Readonly<Record<string, string>>>> = {
  tutor: { 'tutor-prompt-v1': '79fe4c0a74eb2ae1' },
  solver: { 'solver-prompt-v1': '01183bd1ddd8afe3' },
  exercise_generator: { 'exercise-generator-prompt-v1': 'af6e86d84fe11f10' },
  roadmap_generator: { 'roadmap-generator-prompt-v1': '23620213995a9a96' },
  artifact_generator: { 'artifact-generator-prompt-v1': '3f0edeabb7f790be' },
  continuity_summary: { 'continuity-summary-prompt-v1': '757cc3c445c476fa' },
  reviewer: { 'reviewer-prompt-v2': 'd51cca01c04214e1' },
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
    const files = PROMPT_SOURCES[key].join(', ');
    expect(recorded, `New revision ${revision} of ${key}: record it in RECORDED of tests/T25-prompt-revision-hashes.test.ts as '${revision}': '${hash}'.`).toBeDefined();
    expect(hash, `What the ${key} model reads changed (${files}) but its revision is still ${revision}: bump ${where}, then add the new revision `
      + `with its hash '${hash}' to RECORDED of tests/T25-prompt-revision-hashes.test.ts (never change a recorded hash), and attach the `
      + 'report of `mentat models gate` to the pull request.').toBe(recorded);
  });
});
