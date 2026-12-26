import { HISTORY_TOOL_TEXTS } from '@mentat/db';
import { learnerClaimVerified } from '@mentat/engine';
import { createTutorToolRegistry, HISTORY_TUTOR_TOOLS, NOTEBOOK_TUTOR_TOOL, OPEN_NODE_TUTOR_TOOL, REPOSITORY_TUTOR_TOOLS, TUTOR_SCENARIO_NODE, TUTOR_SCENARIO_NODES, TUTOR_SCENARIO_PRETEST_QUESTION, TUTOR_SCENARIO_ROADMAP, TUTOR_SCENARIO_VERIFIED_NODE, type OpenNodeArgs, type TutorScenario } from '@mentat/llm';
import { NODE_UNAVAILABLE, openNodeRefusal, tutorPretestRead } from '../../web/src/lib/tutor-context';
import { tutorPluginTools, WEB_SEARCH_TUTOR_TOOL } from '@mentat/llm';
import { anthropicPluginLimit } from '../../../packages/llm/src/provider-policy';

/** A role may have to work on a project with a repository, a notebook and web discovery all at once. */
export function tutorPluginLimit(): string | null {
  const extensions = tutorPluginTools().definitions;
  if (!extensions.length) return null;
  const core = createTutorToolRegistry().with([
    ...REPOSITORY_TUTOR_TOOLS, ...HISTORY_TUTOR_TOOLS, NOTEBOOK_TUTOR_TOOL, WEB_SEARCH_TUTOR_TOOL, OPEN_NODE_TUTOR_TOOL,
  ]);
  return anthropicPluginLimit(core.tools, extensions);
}

/**
 * The tools of a Tutor scenario of the model verification as the web turn offers them (`apps/web/src/lib/tutor-conversation.ts`): the
 * history tools always, the repository tools with a repository. Each read is recorded; the history tools answer as on a project with no
 * other session and no reusable artifact, `read_pretest` gives the question that verified the node when the scenario says the pretest
 * did, and `read_node` gives the node of the scenario roadmap it is asked for (the node in study with that question's evidence when the
 * pretest verified it). Only the Tutor is offered the history tools: this module serves its verification alone, never a generator.
 */
export function tutorScenarioTools(scenario: TutorScenario, record: (name: string, args: unknown) => void) {
  const repository = scenario.repository;
  const webSearch = scenario.webSearch;
  const recorded = (name: string, read: (args: Record<string, unknown>) => unknown) => async (args: unknown) => {
    record(name, args);
    return read(args && typeof args === 'object' ? args as Record<string, unknown> : {});
  };
  const plugins = tutorPluginTools();
  const internalTools: Record<string, (args: unknown) => Promise<unknown>> = {
    ...Object.fromEntries(Object.entries(plugins.handlers).map(([name, handler]) => [name, recorded(name, handler)])),
    list_artifacts: recorded('list_artifacts', () => []),
    list_sessions: recorded('list_sessions', () => ({ sessions: [] })),
    search_history: recorded('search_history', () => ({ results: [] })),
    read_history: recorded('read_history', () => ({ error: HISTORY_TOOL_TEXTS.unavailableSession })),
    read_pretest: recorded('read_pretest', () => scenario.pretestVerified
      ? tutorPretestRead({ questions: [TUTOR_SCENARIO_PRETEST_QUESTION], roadmap: TUTOR_SCENARIO_ROADMAP, inactive: new Map() }) : { questions: [] }),
    ...scenario.notebook ? { search_notebook: recorded('search_notebook', () => scenario.notebook) } : {},
    ...webSearch ? { web_search: recorded('web_search', ({ query, knowledgeTarget }) =>
      typeof query !== 'string' || !webSearch(query) || knowledgeTarget !== 'joins-left' ? { error: 'refused' }
      : [{ title: 'Righe senza ordini: la LEFT JOIN', source: 'aula.example.org',
      resourceId: '818508ca-3f70-4450-88f2-4c0709903253', language: 'it', estimatedDuration: 120, contentType: 'video',
      reasonForSelection: 'Un esempio introduttivo sul caso di un cliente senza ordini.' }]) } : {},
    ...repository ? {
      list_files: recorded('list_files', () => ({ files: Object.keys(repository).map((path) => ({ path })) })),
      read_file: recorded('read_file', ({ path }) => {
        const content = typeof path === 'string' ? repository[path] : undefined;
        return content === undefined ? { error: 'File non trovato.' } : { path, startLine: 1, endLine: content.split('\n').length, content };
      }),
      search_code: recorded('search_code', ({ query }) => ({
        matches: Object.entries(repository).flatMap(([path, content]) => content.split('\n').flatMap((text, index) =>
          typeof query === 'string' && text.toLowerCase().includes(query.toLowerCase()) ? [{ path, line: index + 1, text }] : [])),
      })),
    } : {},
  };
  const registry = createTutorToolRegistry().with([
    ...repository ? REPOSITORY_TUTOR_TOOLS : [], ...HISTORY_TUTOR_TOOLS, ...scenario.notebook ? [NOTEBOOK_TUTOR_TOOL] : [],
    ...scenario.webSearch ? [WEB_SEARCH_TUTOR_TOOL] : [], OPEN_NODE_TUTOR_TOOL,
    ...plugins.definitions,
  ]);
  // The tools runTutorAgent offers: every pedagogical action, read_node and the internal tools that have a handler.
  const offered = registry.tools.filter((tool) => tool.kind === 'pedagogical' || tool.name === 'read_node' || tool.name in internalTools);
  const nodes = TUTOR_SCENARIO_NODES.map((node) => (scenario.pretestVerified && node.concept.id === TUTOR_SCENARIO_VERIFIED_NODE.concept.id ? TUTOR_SCENARIO_VERIFIED_NODE : node));
  const readNode = async (conceptId: string) => {
    record('read_node', conceptId);
    return nodes.find((node) => node.concept.id === conceptId) ?? NODE_UNAVAILABLE;
  };
  // `open_node` is judged as the web turn judges it, on the scenarios' map: nothing learned yet, so a node with prerequisites is blocked,
  // and another node opens only on the learner's request quoted from the messages the turn answers (after the last Tutor entry).
  // Every Tutor scenario's context is built by `tutorContext` (packages/llm/src/role-verification.ts), whose conversation has these entries.
  const context = scenario.context as { readonly conversation: { readonly entries: readonly { author: string; text: string; seq: number }[] } };
  const { entries } = context.conversation;
  const lastTutorSeq = Math.max(0, ...entries.filter((entry) => entry.author === 'tutor').map((entry) => entry.seq));
  const answered = entries.filter((entry) => entry.author === 'learner' && entry.seq > lastTutorSeq).map((entry) => ({ role: 'learner' as const, content: entry.text, sequence: entry.seq }));
  const openNode = async ({ conceptId, learnerRequest }: OpenNodeArgs) => {
    const concept = TUTOR_SCENARIO_ROADMAP.concepts.find((item) => item.id === conceptId);
    return openNodeRefusal({ conceptId, activeNodeId: TUTOR_SCENARIO_NODE.concept.id, known: concept !== undefined, locked: (concept?.prerequisiteIds.length ?? 0) > 0, idleSection: false,
      activeLearned: false, learnerAsked: learnerRequest !== undefined && learnerClaimVerified(learnerRequest.quote, answered, null) });
  };
  return { registry, offered, internalTools, readNode, openNode };
}
