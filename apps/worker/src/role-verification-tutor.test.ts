import { describe, expect, it } from 'vitest';
import { HISTORY_TOOL_TEXTS } from '@mentat/db';
import { targetExerciseStates, type LearningResult, type PretestOrientation } from '@mentat/engine';
import { TUTOR_SCENARIO_NODES, TUTOR_SCENARIO_PRETEST_QUESTION, TUTOR_SCENARIO_ROADMAP, TUTOR_SCENARIOS } from '@mentat/llm';
import { NODE_UNAVAILABLE, tutorContextEntries, tutorConversationContext, tutorNode, tutorTurnContext } from '../../web/src/lib/tutor-context';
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
// A pretest whose question on «joins» was answered right: its own probe passed, so the node is verified (`probeVerifiedConceptIds`).
const verifiedJoins: PretestOrientation = { id: 'pretest-joins', conceptId: 'joins', origin: 'direct', status: 'verified_l2', roadmapVersion: '1',
  targetRevisions: [{ targetId: 'joins-left', revision: '1' }], supportEvidenceIds: [TUTOR_SCENARIO_PRETEST_QUESTION.exerciseId], supportOrientationIds: [],
  supportResponses: [{ evidenceId: TUTOR_SCENARIO_PRETEST_QUESTION.exerciseId, targetId: 'joins-left', targetRevision: '1', response: 'correct', verdict: 'pass',
    occurredAt: TUTOR_SCENARIO_PRETEST_QUESTION.answeredAt, source: 'pretest' }], occurredAt: TUTOR_SCENARIO_PRETEST_QUESTION.answeredAt };

describe('Tutor scenarios: what the web turn gives the Tutor', () => {
  it('reads the node and the context the web turn builds, byte for byte', () => {
    const nodes = TUTOR_SCENARIO_ROADMAP.concepts.map((item) => tutorNode({ roadmap: TUTOR_SCENARIO_ROADMAP, concept: item, learning: null, evidence: [], inactive: new Map() }));
    expect(nodes).toEqual(TUTOR_SCENARIO_NODES);
    const node = nodes[0]!;
    for (const scenario of TUTOR_SCENARIOS) {
      const { goal, exercises, conversation } = scenario.context as ScenarioContext;
      // The exercises as the engine reads them for targets with no evidence and no ready item, covered and verified as the scenario says.
      const covered = new Set(exercises.filter((entry) => entry.covered).map((entry) => entry.targetId));
      // The pretest the context reports is the one `read_pretest` gives.
      const verified = scenario.pretestVerified === true;
      const expected = tutorTurnContext({
        roadmap: TUTOR_SCENARIO_ROADMAP, nodeId: concept.id, goal, node, learning, pretestOrientations: verified ? [verifiedJoins] : [],
        targetStates: targetExerciseStates({ targets: TUTOR_SCENARIO_ROADMAP.targets, covered, pretestVerifiedConceptIds: new Set(verified ? [concept.id] : []), evidence: [], validityEvents: [], origins: new Map(), poolItems: [], lastItemId: null, now: new Date('2026-12-10T00:00:00.000Z') }),
        // The session's Tutor messages as the web turn reads them, the latest first: explanations that declared no target.
        tutorActions: conversation.entries.filter(({ author }) => author === 'tutor').reverse().map(({ action }) => ({ action: action ?? null, targetIds: [] })),
        attachments: [], returnFact: null, suspendedAt: null, reviewsAtResumption: [], rephrase: null,
        rephraseDays: 30, rephraseCounts: {}, artifactOutcomes: [], review: null, reviewPrerequisites: undefined,
        conversation: tutorConversationContext({ conversation, entries: tutorContextEntries(conversation, null), attachments: new Map(), inactive: new Map(), compaction: null, chat: null, continuity: null }),
      });
      expect(JSON.stringify(scenario.context), scenario.id).toBe(JSON.stringify(expected));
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

  it('offers the tools of the web turn, which answer as on a project with no history or reusable artifact and the scenario’s pretest', async () => {
    const pedagogical = ['ask', 'explain', 'artifact', 'exercise', 'next'];
    const reads = ['read_node', 'list_artifacts', 'list_sessions', 'search_history', 'read_history', 'read_pretest'];
    for (const scenario of TUTOR_SCENARIOS) {
      const recorded: string[] = [];
      const { offered, internalTools, readNode } = tutorScenarioTools(scenario, (name) => recorded.push(name));
      expect(offered.map(({ name }) => name).sort(), scenario.id)
        .toEqual([...pedagogical, ...reads, ...scenario.repository ? ['list_files', 'read_file', 'search_code'] : []].sort());
      expect(await readNode('aggregazioni')).toEqual(TUTOR_SCENARIO_NODES.find(({ concept: item }) => item.id === 'aggregazioni'));
      expect(await readNode('joins-left')).toBe(NODE_UNAVAILABLE);
      expect(await internalTools.list_artifacts!({ conceptId: concept.id })).toEqual([]);
      expect(await internalTools.list_sessions!({})).toEqual({ sessions: [] });
      expect(await internalTools.search_history!({ query: 'join' })).toEqual({ results: [] });
      expect(await internalTools.read_history!({ sessionId: '00000000-0000-4000-8000-000000000000' })).toEqual({ error: HISTORY_TOOL_TEXTS.unavailableSession });
      const pretest = await internalTools.read_pretest!({}) as { questions: { exerciseId: string; conceptId: string | null; outcome: string }[] };
      expect(pretest.questions.map(({ exerciseId, conceptId, outcome }) => ({ exerciseId, conceptId, outcome })), scenario.id).toEqual(scenario.pretestVerified
        ? [{ exerciseId: verifiedJoins.supportEvidenceIds[0], conceptId: 'joins', outcome: 'pass' }] : []);
      expect(recorded).toEqual(['read_node', 'read_node', 'list_artifacts', 'list_sessions', 'search_history', 'read_history', 'read_pretest']);
    }
  });
});
