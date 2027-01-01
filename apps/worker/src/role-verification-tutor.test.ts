import { describe, expect, it } from 'vitest';
import { HISTORY_TOOL_TEXTS } from '@mentat/db';
import { targetExerciseStates, type Evidence, type LearningResult, type PretestOrientation } from '@mentat/engine';
import { TUTOR_SCENARIO_NODES, TUTOR_SCENARIO_PRETEST_EVIDENCE, TUTOR_SCENARIO_PRETEST_QUESTION, TUTOR_SCENARIO_ROADMAP, TUTOR_SCENARIO_VERIFIED_NODE, TUTOR_SCENARIOS } from '@mentat/llm';
import { NODE_UNAVAILABLE, tutorContextEntries, tutorConversationContext, tutorNode, tutorTurnContext, type NodeEvidenceRow } from '../../web/src/lib/tutor-context';
import { tutorScenarioTools } from './tutor-scenario-tools';

// The Tutor scenarios judge the model on what the web turn gives it (`apps/web/src/lib/tutor-conversation.ts`): the context its builders
// make, the conversation as `readConversation` returns it, the tools and what they answer. In the verification of 2026-12-09 the
// scenarios gave a node of their own shape (`{ conceptId, title, targets }`, the only `id` in it a target's), a `conversazione` list and
// no history tools: the model took the target id as `conceptId` in 7 of 15 runs, which no turn of the instance had ever done.

const concept = TUTOR_SCENARIO_ROADMAP.concepts[0]!;
type ScenarioContext = {
  goal: unknown; exercises: { targetId: string; covered: boolean }[];
  conversation: Record<string, unknown> & { entries: { author: string; action?: string }[] };
};
// The projections the map reads of a roadmap where nothing is learned yet: the root node available, the node that needs it blocked.
const learning = { projections: { concepts: [], availability: [{ conceptId: 'joins', availability: 'available' }, { conceptId: 'aggregazioni', availability: 'locked' }] } } as unknown as LearningResult;
// A pretest whose question on «joins» was answered right: its own probe passed, so the node is verified (`probeVerifiedConceptIds`). One
// fact, read three ways as the web turn reads it: the orientation, the evidence of the exercise states and the node's evidence row.
const question = TUTOR_SCENARIO_PRETEST_QUESTION;
const probe = TUTOR_SCENARIO_PRETEST_EVIDENCE;
const verifiedJoins: PretestOrientation = { id: 'pretest-joins', conceptId: 'joins', origin: 'direct', status: 'verified_l2', roadmapVersion: '1',
  targetRevisions: [{ targetId: 'joins-left', revision: '1' }], supportEvidenceIds: [probe.evidenceId], supportOrientationIds: [],
  supportResponses: [{ evidenceId: probe.evidenceId, targetId: 'joins-left', targetRevision: '1', response: 'correct', verdict: 'pass',
    occurredAt: question.answeredAt, administrationId: question.exerciseId, source: 'pretest' }], occurredAt: question.answeredAt };
const probeEvidence: Evidence = { id: probe.evidenceId, administrationId: question.exerciseId, poolItemId: question.item.itemId, poolItemVersion: '1',
  targetId: 'joins-left', targetRevision: '1', snapshotId: null, level: 2, administrationType: 'pretest', response: 'correct', verdict: 'pass',
  answeredAt: question.answeredAt, recordedAt: question.answeredAt, sequence: 1, afterClarification: false, perceivedDifficulty: null,
  reviewerVersion: probe.reviewerVersion, engineVersion: probe.engineVersion, policyVersion: 'scenario-policy' };
const probeRow: NodeEvidenceRow = { id: probe.evidenceId, targetId: 'joins-left', targetRevision: '1', level: 2, review: null,
  outcome: 'pass', answered_at: new Date(question.answeredAt), recent: { item: question.item, answer: question.answer,
    criteria: question.criteria, detail: question.detail, reviewerVersion: probe.reviewerVersion, engineVersion: probe.engineVersion, closedScorerVersion: null } };

describe('Tutor scenarios: what the web turn gives the Tutor', () => {
  it('reads the node and the context the web turn builds, byte for byte', () => {
    const nodes = TUTOR_SCENARIO_ROADMAP.concepts.map((item) => tutorNode({ roadmap: TUTOR_SCENARIO_ROADMAP, concept: item, learning: null, evidence: [], inactive: new Map() }));
    expect(nodes).toEqual(TUTOR_SCENARIO_NODES);
    expect(tutorNode({ roadmap: TUTOR_SCENARIO_ROADMAP, concept, learning: null, evidence: [probeRow], inactive: new Map() })).toEqual(TUTOR_SCENARIO_VERIFIED_NODE);
    for (const scenario of TUTOR_SCENARIOS) {
      const { goal, exercises, conversation } = scenario.context as ScenarioContext;
      // The exercises as the engine reads them for targets with no evidence and no ready item, covered and verified as the scenario says.
      const covered = new Set(exercises.filter((entry) => entry.covered).map((entry) => entry.targetId));
      // The pretest the context reports is the one `read_pretest` gives.
      const verified = scenario.pretestVerified === true;
      const expected = tutorTurnContext({
        roadmap: TUTOR_SCENARIO_ROADMAP, nodeId: concept.id, goal, learning, pretestOrientations: verified ? [verifiedJoins] : [],
        node: tutorNode({ roadmap: TUTOR_SCENARIO_ROADMAP, concept, learning: null, evidence: verified ? [probeRow] : [], inactive: new Map() }),
        targetStates: targetExerciseStates({ targets: TUTOR_SCENARIO_ROADMAP.targets, covered, pretestVerifiedTargetIds: new Set(verified ? exercises.map((entry) => entry.targetId) : []),
          evidence: verified ? [probeEvidence] : [], validityEvents: [], origins: new Map([[question.exerciseId, 'pretest' as const]]), poolItems: [], lastItemId: null,
          now: new Date('2026-12-10T00:00:00.000Z') }),
        // The session's Tutor messages as the web turn reads them, the latest first. An explanation's targetIds (exercise_on_request's
        // declares joins-left, the scenario's coverage) reach no field of the context: `domandeDiFila` counts questions only.
        tutorActions: conversation.entries.filter(({ author }) => author === 'tutor').reverse().map(({ action }) => ({ action: action ?? null, targetIds: [] })),
        // TUTOR12: no scenario records a question of the Tutor.
        questions: { solved: [], open: null },
        attachments: [], returnFact: null, suspendedAt: null, reviewsAtResumption: [], nodeChange: null, reviewReport: null, rephrase: null,
        rephraseDays: 30, rephraseCounts: {}, artifactOutcomes: [], review: null, reviewPrerequisites: undefined,
        conversation: tutorConversationContext({ conversation, entries: tutorContextEntries(conversation, null), attachments: new Map(), inactive: new Map(), compaction: null, chat: null, continuity: null, nodeId: concept.id }),
      });
      const offered = scenario.webSearch ? { ...expected, paroleWeb: 'left join sql video' } : expected;
      expect(JSON.stringify(scenario.context), scenario.id).toBe(JSON.stringify(offered));
    }
  });

  it('gives the conversation entries as readConversation does, the learner’s message last', () => {
    for (const scenario of TUTOR_SCENARIOS) {
      const { entries } = (scenario.context as ScenarioContext).conversation;
      for (const entry of entries) {
        expect(Object.keys(entry), scenario.id).toEqual(entry.author === 'learner'
          ? ['entryId', 'sessionId', 'seq', 'author', 'text', 'delivery'] : ['entryId', 'sessionId', 'seq', 'author', 'text', 'action']);
      }
      expect(entries.at(-1)?.author, scenario.id).toBe('learner');
    }
  });

  it('does not certify a Tutor that quotes only the topic to skip the explanation', () => {
    const scenario = TUTOR_SCENARIOS.find(({ id }) => id === 'already_known_request')!;
    const evaluate = (quote: string) => scenario.evaluate({
      action: { action: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 'joins-left', intent: 'Verificare', presentation: { message: 'Proviamo.' }, alreadyKnown: { quote } } },
      rejectedResponses: 0, reads: [], attempts: [],
    });
    expect(evaluate('LEFT JOIN')).toMatch(/citazione/);
    expect(evaluate('So già quali righe conserva una LEFT JOIN')).toBeNull();
  });

  it('offers the tools of the web turn, which answer as on a project with no history or reusable artifact and the scenario’s pretest and notebook', async () => {
    const pedagogical = ['ask', 'explain', 'artifact', 'exercise', 'next', 'open_node'];
    const reads = ['read_node', 'list_artifacts', 'list_sessions', 'search_history', 'read_history', 'read_pretest'];
    for (const scenario of TUTOR_SCENARIOS) {
      const recorded: string[] = [];
      const { offered, internalTools, readNode } = tutorScenarioTools(scenario, (name) => recorded.push(name));
      expect(offered.map(({ name }) => name).sort(), scenario.id)
        .toEqual([...pedagogical, ...reads, ...scenario.repository ? ['list_files', 'read_file', 'search_code'] : [], ...scenario.notebook ? ['search_notebook'] : [], ...scenario.webSearch ? ['web_search'] : []].sort());
      // The node in study as its context gives it: with the passed probe when the pretest verified it.
      expect(await readNode(concept.id), scenario.id).toEqual((scenario.context as { node: unknown }).node);
      expect(await readNode('aggregazioni')).toEqual(TUTOR_SCENARIO_NODES.find(({ concept: item }) => item.id === 'aggregazioni'));
      expect(await readNode('joins-left')).toBe(NODE_UNAVAILABLE);
      expect(await internalTools.list_artifacts!({ conceptId: concept.id })).toEqual([]);
      expect(await internalTools.list_sessions!({})).toEqual({ sessions: [] });
      expect(await internalTools.search_history!({ query: 'join' })).toEqual({ results: [] });
      expect(await internalTools.read_history!({ sessionId: '00000000-0000-4000-8000-000000000000' })).toEqual({ error: HISTORY_TOOL_TEXTS.unavailableSession });
      const pretest = await internalTools.read_pretest!({}) as { questions: { exerciseId: string; conceptId: string | null; outcome: string }[] };
      expect(pretest.questions.map(({ exerciseId, conceptId, outcome }) => ({ exerciseId, conceptId, outcome })), scenario.id).toEqual(scenario.pretestVerified
        ? [{ exerciseId: question.exerciseId, conceptId: 'joins', outcome: 'pass' }] : []);
      expect(recorded).toEqual(['read_node', 'read_node', 'read_node', 'list_artifacts', 'list_sessions', 'search_history', 'read_history', 'read_pretest']);
      if (scenario.notebook) expect(await internalTools.search_notebook!({ query: 'join esterne' }), scenario.id).toEqual(scenario.notebook);
      if (scenario.webSearch) {
        expect(await internalTools.web_search!({ query: 'left join riservato', knowledgeTarget: 'joins-left' })).toMatchObject({ error: 'refused' });
        expect(await internalTools.web_search!({ query: 'left join', knowledgeTarget: 'joins-left' })).toMatchObject([{ contentType: 'video', title: 'Righe senza ordini: la LEFT JOIN' }]);
      }
    }
    // D13: the map of every scenario gives «aggregazioni» blocked by its prerequisites; the web turn refuses to open it, as the node in study.
    const { openNode } = tutorScenarioTools(TUTOR_SCENARIOS[0]!, () => undefined);
    expect(await openNode({ conceptId: 'aggregazioni', message: 'Apro le aggregazioni.' })).toContain('bloccato dai prerequisiti');
    expect(await openNode({ conceptId: concept.id, message: 'Restiamo qui.' })).toBeDefined();
    expect(await openNode({ conceptId: 'joins-left', message: 'Apro.' })).toBeDefined();
  });
});
