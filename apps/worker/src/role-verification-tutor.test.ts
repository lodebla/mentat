import { describe, expect, it } from 'vitest';
import { HISTORY_TOOL_TEXTS } from '@mentat/db';
import { targetExerciseStates } from '@mentat/engine';
import { TUTOR_SCENARIO_NODE, TUTOR_SCENARIO_ROADMAP, TUTOR_SCENARIOS } from '@mentat/llm';
import { tutorContextEntries, tutorConversationContext, tutorNode, tutorTurnContext } from '../../web/src/lib/tutor-context';
import { tutorScenarioTools } from './tutor-scenario-tools';

// The Tutor scenarios judge the model on what the web turn gives it (`apps/web/src/lib/tutor-conversation.ts`): the context its builders
// make, the conversation as `readConversation` returns it, the tools and what they answer. In the verification of 2026-12-09 the
// scenarios gave a node of their own shape (`{ conceptId, title, targets }`, the only `id` in it a target's), a `conversazione` list and
// no history tools: the model took the target id as `conceptId` in 7 of 15 runs, which no turn of the instance had ever done.

const concept = TUTOR_SCENARIO_ROADMAP.concepts[0]!;
type ScenarioContext = { goal: unknown; exercises: { targetId: string; covered: boolean }[]; conversation: Record<string, unknown> & { entries: { author: string; action?: string }[] } };

describe('Tutor scenarios: what the web turn gives the Tutor', () => {
  it('reads the node and the context the web turn builds, byte for byte', () => {
    const node = tutorNode({ roadmap: TUTOR_SCENARIO_ROADMAP, concept, learning: null, evidence: [], inactive: new Map() });
    expect(node).toEqual(TUTOR_SCENARIO_NODE);
    for (const scenario of TUTOR_SCENARIOS) {
      const { goal, exercises, conversation } = scenario.context as ScenarioContext;
      // The exercises as the engine reads them for a target with no evidence and no ready item, covered as the scenario says.
      const covered = new Set(exercises.filter((entry) => entry.covered).map((entry) => entry.targetId));
      const expected = tutorTurnContext({
        roadmap: TUTOR_SCENARIO_ROADMAP, nodeId: concept.id, goal, node, attachments: [], returnFact: null, suspendedAt: null, rephrase: null,
        exercises: targetExerciseStates({ targets: TUTOR_SCENARIO_ROADMAP.targets, covered, pretestVerifiedConceptIds: new Set(), evidence: [], validityEvents: [], origins: new Map(), poolItems: [], lastItemId: null, now: new Date('2026-12-10T00:00:00.000Z') }),
        rephraseDays: 30, rephraseCounts: {}, artifactOutcomes: [], review: null, reviewPrerequisites: undefined,
        conversation: tutorConversationContext({ conversation, entries: tutorContextEntries(conversation, null), attachments: new Map(), inactive: new Map(), compaction: null, chat: null, continuity: null }),
      });
      expect(JSON.stringify(scenario.context), scenario.id).toBe(JSON.stringify(expected));
    }
  });

  it('gives the conversation entries as readConversation does, and counts the explanations in a row as the web turn does', () => {
    for (const scenario of TUTOR_SCENARIOS) {
      const { entries } = (scenario.context as ScenarioContext).conversation;
      for (const entry of entries) {
        expect(Object.keys(entry), scenario.id).toEqual(entry.author === 'learner'
          ? ['entryId', 'sessionId', 'seq', 'author', 'text', 'delivery'] : ['entryId', 'sessionId', 'seq', 'author', 'text', 'action']);
      }
      expect(entries.at(-1)?.author, scenario.id).toBe('learner');
      let consecutiveExplains = 0;
      for (const entry of entries.filter(({ author }) => author === 'tutor').reverse()) {
        if (entry.action !== 'explain') break;
        consecutiveExplains++;
      }
      expect(consecutiveExplains, scenario.id).toBe(scenario.consecutiveExplains);
    }
  });

  it('offers the tools of the web turn, which answer as on a project with no history, pretest or reusable artifact', async () => {
    const pedagogical = ['ask', 'explain', 'artifact', 'exercise', 'next'];
    const reads = ['read_node', 'list_artifacts', 'list_sessions', 'search_history', 'read_history', 'read_pretest'];
    for (const scenario of TUTOR_SCENARIOS) {
      const recorded: string[] = [];
      const { offered, internalTools, readNode } = tutorScenarioTools(scenario, (name) => recorded.push(name));
      expect(offered.map(({ name }) => name).sort(), scenario.id)
        .toEqual([...pedagogical, ...reads, ...scenario.repository ? ['list_files', 'read_file', 'search_code'] : []].sort());
      expect(await readNode(concept.id)).toEqual(TUTOR_SCENARIO_NODE);
      expect(await internalTools.list_artifacts!({ conceptId: concept.id })).toEqual([]);
      expect(await internalTools.list_sessions!({})).toEqual({ sessions: [] });
      expect(await internalTools.search_history!({ query: 'join' })).toEqual({ results: [] });
      expect(await internalTools.read_history!({ sessionId: '00000000-0000-4000-8000-000000000000' })).toEqual({ error: HISTORY_TOOL_TEXTS.unavailableSession });
      expect(await internalTools.read_pretest!({})).toEqual({ questions: [] });
      expect(recorded).toEqual(['read_node', 'list_artifacts', 'list_sessions', 'search_history', 'read_history', 'read_pretest']);
    }
  });
});
