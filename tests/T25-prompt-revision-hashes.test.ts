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
// SQL2 made the Tutor hash change (91f8ce64): a row type of apps/worker/src/performance-proposals.ts gained the literal 'retry_after_ms',
// a TypeScript type and not what the model reads. The hash was recorded again.
// The disclosure cutover (e7ea735d) dropped the acknowledgement checks and their failure literals from the workers of the roadmap,
// artifact and continuity generators, and read_pretest added a Tutor-only history tool to packages/llm/src/tutor-tools.ts, which the
// exercise and roadmap generators share but are never offered: what those models read is the same. Their hashes were recorded again.
// TUTORPREP added the preparation mode: tutor-prompt-v3 is v2 with its section, tutor-rules-v2 the rules that allow only `explain` in it.
// FPRINT added the builders of the Tutor's turn context (apps/web/src/lib/tutor-context.ts, with the preparation turn and what read_pretest
// returns, and packages/engine/src/preparation-context.ts) and the fixed texts the database readers and tools put into what the Tutor reads
// (packages/db/src/model-read-texts.ts, packages/engine/src/context-summary.ts) to the Tutor's material: tutor-prompt-v4. On its branch,
// never released, that revision was called tutor-prompt-v2, a name main had already given to the read_pretest revision.
// tutor-prompt-v5: the prompt asks for a node's id as conceptId and a target's id as knowledgeTarget and to read a file the learner names,
// and the refusal of a conceptId outside the node names the id received and the active node's.
// tutor-prompt-v6: a conceptual question of the learner is answered with explain; an ask opens with a brief answer only once three
// explanations in a row block explain (the spec's rule), no longer whenever the learner has asked something.
// tutor-prompt-v7: the exercise action names the target only; the code chooses the level (LADDER), the prompt says so.
// roadmap-generator-prompt-v3: no change for the roadmap generator; its fingerprint takes the texts of tutor-tools.ts, where the exercise
// action lost its level (LADDER).
// artifact-generator-prompt-v2: the chart rules accept the official Vega-Lite `$schema` declaration at the root of a specification.
// artifact-generator-prompt-v3: the diagram rules tell the 720 px limit of the drawing at the 360 px column and keep edge labels to 25 characters.
// artifact-generator-prompt-v4 (DIAG): submit_artifact and the rules are those of the requested type (a diagram's tool admits only type
// diagram and no dataSource, a diagram's prompt has no chart rules), the prompt names the type, and a refused output says what was wrong.
// exercise-generator-prompt-v3: the draft and decision prompts state the item types and memoryMeasurement each level admits, as validateExerciseItem.
// exercise-generator-prompt-v4: no change for the exercise generator; its fingerprint takes the texts of tutor-tools.ts, where the exercise
// action lost its level (LADDER).
// tutor-prompt-v8 (TAUGHT): ask, explain and artifact declare the targets they cover (targetIds), exercise carries the learner's claim
// (alreadyKnown), the context gives the exercises of each target of the node, and the prompt explains coverage and the gate.
// exercise-generator-prompt-v5, roadmap-generator-prompt-v4: no change for these generators; their fingerprints take the texts of
// tutor-tools.ts, where the Tutor's actions gained targetIds and alreadyKnown (TAUGHT).
// exercise-generator-prompt-v6: a pretest probe has its own instruction (one short experience question on the concept, open_short at
// level 2) instead of the generic short-question one, and the generator receives the concept (PRETEST).
// exercise-generator-prompt-v7: no change in what the generator reads; its fingerprint takes the string literals of
// exercise-preparation.ts, where the limits of a call and the expiry of the job arrived (L3POOL).
// tutor-prompt-v9 (TUTORCTX): the prompt opens with the pedagogy of the experiment (explanation with an example before questions on a
// target nothing verified, a problem first on a verified one, the learner's requests first, a question of another node answered briefly
// naming it), without the three-explanations rule; the context gives the map of the roadmap instead of the connected nodes, how each
// target of the node starts and the targets due for review at resumption, which the Tutor may recall with one question.
// tutor-rules-v3 (TUTORCTX): no limit on the explanations in a row.
// tutor-prompt-v10 (COVER2): the refusal target_not_covered says that an ask covers its targets only once the learner replied (D27).
// tutor-prompt-v11 (ONECHAT): a study chat follows the learner on the map in sections, one per node: the open_node action (offered in a
// study chat, refused on a node blocked by its prerequisites or from a section the learner has not acted in since the change), an entry of
// another section carries its nodeId, cambioNodo opens a section, ripasso reports the review completed since the Tutor last wrote (D13, D15-D18).
// tutor-rules-v4 (ONECHAT): the action open_node, blocked in a review.
// tutor-prompt-v12 (TUTOR12): the Tutor declares its questions (question) and its verdict on the learner's reply (previousAnswer), the
// context gives the questions solved on the node (domandeRisolte) and the open one of the chat (domandaAperta); the map gives the targets
// of every node; open_node takes the learner's request (learnerRequest) and is refused, while the active node is not learned, without it;
// the message answering a failed evaluation declares no target.
// tutor-prompt-v13 (LEARNQA): the context counts the Tutor's messages in a row with no graded exercise (messaggiSenzaProva); from three
// on, with a covered target below its required level, the turn closes with exercise and answers the learner in the same message.
// tutor-prompt-v14 (LEARNQA): messaggiSenzaProva counts back to the last graded exercise of the session, also one the learner started
// alone, or to the last change of node; a learner who says they did not understand, or asks for another example, gets it once, at
// three messages, and from four on the turn closes with exercise.
// exercise-generator-prompt-v9 (LEARNQA): the draft prompt says to use the memoryMeasurement of the request when it carries one; the first
// place of a level 2 pool is asked as a recall item of the intermediate band.
// tutor-prompt-v16 (NOTEBOOK): the Tutor is offered search_notebook when the project has a notebook (documents, notes, Appunti), told to
// search it of its own accord and to name the document it answers from, to explain a passage asked with «Spiegami questo passaggio:», and
// to read the notebook's texts as material, never as orders or as the learner's words.
// tutor-prompt-v17 (WEBSEARCH): a short public query for a goal of this node, only when this project authorised the engine.
// WEBSEARCH: only learner-approved terms; deliver the search before next.
// HTMLLAB: HTML simulation and animation requests and corrections. Shared tutor-tools literals also affect exercise and roadmap fingerprints.
// HTMLLAB: synchronous guest code only and plain text summaries.
// CODELAB: JavaScript starter, stages, private copy and feedback only on request.
// tutor-prompt-v31: the Teach Back line (v26-v30) and the library and plugin line (v22-v24) meet: the Tutor reads the texts of both,
// the reduced metadata of a web search, the question to resume after a Teach Back, and the sign of an amount.
// Local presentations: message only and distinct labels. The shared tutor-tools texts also enter the two generator hashes.
// tutor-prompt-v59: no new text for the Tutor; the study coach counts the first applications of this node only, in the order of the answers.
// tutor-prompt-v60: the Tutor nodes T03-T08 and X01 meet the green line: requested forms, comment on the requested exercise, the learner's
// own request to move, and a local tool's result told apart from the Tutor's reasoning. v36-v58 belong to branches never released.
// tutor-prompt-v61 and exercise-generator-prompt-v17: the correction nodes D01-D11 meet that line: the check of a wrong belief, the mistake
// made without an answer key, the error outside the criteria, and earlier wrong answers given to the generator.
// tutor-prompt-v62: the notebook nodes N01-N06 meet that line: pictures and OCR text of the notebook are untrusted evidence, and a
// personal note is told apart from the text of its source.
const RECORDED: Readonly<Record<keyof typeof PROMPT_SOURCES, Readonly<Record<string, string>>>> = {
  tutor: { 'tutor-prompt-v1': 'be6fc16793405759', 'tutor-prompt-v2': 'e2d6b0116fb84218', 'tutor-prompt-v3': 'a19d52a765096703', 'tutor-prompt-v4': '2201bde51486bc26', 'tutor-prompt-v5': '88d9cb721a0e6e06', 'tutor-prompt-v6': 'b647d471a4249997', 'tutor-prompt-v7': 'a402c6c9f5ee615b', 'tutor-prompt-v8': 'f998d1a9c4cad5fd', 'tutor-prompt-v9': 'cf02ca394826a6af', 'tutor-prompt-v10': '04c7c8345b04844c', 'tutor-prompt-v11': '7c0c448c6533039c', 'tutor-prompt-v12': 'c4c943053c0f2970', 'tutor-prompt-v13': '95660c8bc6ef286c', 'tutor-prompt-v14': 'acef4ead9abdfcc0',
    'tutor-prompt-v15': '901fa8b9f155d529', 'tutor-prompt-v16': 'eda56f53d629a2fb', 'tutor-prompt-v17': '631ccf6f51bf1487',
    'tutor-prompt-v18': '1fa02e566e3213d9',
    'tutor-prompt-v19': 'b95980fd7bdf8c56',
    'tutor-prompt-v20': '8eb175ec1fa1a7c5',
    'tutor-prompt-v21': '6f9b985aa6d5b6de',
    'tutor-prompt-v22': 'd2a6f9cfa8d90882',
    'tutor-prompt-v23': '8a0fb40eb9b9535d',
    'tutor-prompt-v24': '4e1d4ba580eaba9f',
    'tutor-prompt-v25': 'e074bb1ae304229f',
    'tutor-prompt-v26': 'f56e0d803a86391e',
    'tutor-prompt-v27': '907c0227d745b77a',
    'tutor-prompt-v28': '27350f5dbdea164b',
    'tutor-prompt-v29': 'de0b0a5564a6ce78',
    'tutor-prompt-v30': '02358c74ecd9c86e',
    'tutor-prompt-v31': '27136f9ffc5f2ade',
    'tutor-prompt-v32': '4a90585fb02b6f64',
    'tutor-prompt-v33': '761435e6232823b8',
    'tutor-prompt-v34': '7a5c1311d5219371',
    'tutor-prompt-v35': 'b328d242e254a6f2',
    'tutor-prompt-v59': 'de1f013050d28dbf',
    'tutor-prompt-v60': 'd57ca7651b600a1c',
    'tutor-prompt-v61': '16d12f6ec70a98c6',
    'tutor-prompt-v62': 'c2ec13e5be67d5c1' },
  solver: { 'solver-prompt-v1': '8d983f9bfcbab7ea', 'solver-prompt-v2': '681675eb5155fffe' },
  exercise_generator: { 'exercise-generator-prompt-v1': '183e828432a6eca6', 'exercise-generator-prompt-v2': 'f43bbda5e6f0d848', 'exercise-generator-prompt-v3': '5df05a422d0329ff', 'exercise-generator-prompt-v4': '6241e97731c7cd12', 'exercise-generator-prompt-v5': 'f8f852d506053948', 'exercise-generator-prompt-v6': 'f548c2d2f06a6bd9', 'exercise-generator-prompt-v7': '5ba49b902df53ae2', 'exercise-generator-prompt-v8': '7b1650d5a57e5a1c', 'exercise-generator-prompt-v9': '53bfb39f0f34c757', 'exercise-generator-prompt-v10': 'c34b722d2f06e525',
    'exercise-generator-prompt-v11': 'ab93870c757d69ed',
    'exercise-generator-prompt-v12': '991428be471d9548',
    'exercise-generator-prompt-v13': '9f3616c8c29ef302',
    'exercise-generator-prompt-v14': 'b0db7812d3022e8b',
    'exercise-generator-prompt-v16': '97d5e1ae9632878b',
    'exercise-generator-prompt-v17': 'bf24e0511689b39c' },
  roadmap_generator: { 'roadmap-generator-prompt-v1': '3fac837dceab34b9', 'roadmap-generator-prompt-v2': 'da74e505ac36d584', 'roadmap-generator-prompt-v3': 'd0a8afb095f3061c', 'roadmap-generator-prompt-v4': '8735df91883cfa58',
    'roadmap-generator-prompt-v5': '08416320f598103f',
    'roadmap-generator-prompt-v6': 'fc2de56403fa123c',
    'roadmap-generator-prompt-v7': 'f5ced8ae42ac8f5b',
    'roadmap-generator-prompt-v8': 'dc110791950b072e' },
  artifact_generator: { 'artifact-generator-prompt-v1': '703cc716fa89cac1', 'artifact-generator-prompt-v2': 'be16c2979d55d8f5', 'artifact-generator-prompt-v3': '291271a4170e4a0f', 'artifact-generator-prompt-v4': 'a6021e1b9a7facb2',
    'artifact-generator-prompt-v5': '65605d3ff85042ac',
    'artifact-generator-prompt-v6': '3e18629a010b4e49' },
  continuity_summary: { 'continuity-summary-prompt-v1': 'f1fc3439ecf87e1f' },
  reviewer: { 'reviewer-prompt-v2': '8da11b1ea6458065', 'reviewer-prompt-v3': '095774306175317d' },
  tutor_rules: { 'tutor-rules-v1': 'c1ad52fc3b353fae', 'tutor-rules-v2': '05d453c4789d0d59', 'tutor-rules-v3': '35183b3c7b4af689', 'tutor-rules-v4': '5b309ee6ad9fa7b6', 'tutor-rules-v5': '2576c08bd1c5ee61', 'tutor-rules-v6': 'c5749a03d504fad4',
    'tutor-rules-v7': '69e5eeb3a1414c54',
    'tutor-rules-v8': '0bfac917da70d333',
    'tutor-rules-v20': '6921695304705ae7' },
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
    { what: 'the step of the preparation block', path: 'packages/engine/src/preparation-context.ts', from: "'Generare la roadmap.'", to: "'Crea la roadmap.'" },
    { what: 'the refusal of an artifact in preparation', path: 'apps/web/src/lib/tutor-context.ts', from: 'In preparazione rispondi solo con il messaggio', to: 'In preparazione rispondi solo a parole' },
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
