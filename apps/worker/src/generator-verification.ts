import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import type { Tool } from '@earendil-works/pi-ai';
import { ExerciseItemSchema, validateExerciseItem, type ExerciseItem } from '@mentat/engine';
import type { MentatPlugin } from '@mentat/contract';
import { anthropicPluginLimit } from '../../../packages/llm/src/provider-policy';
import { pluginRegistry, REPOSITORY_TUTOR_TOOLS, solverInput, toolCallsOf, type GeneratorSuiteRole, type SolverFeedback } from '@mentat/llm';
import { compileExtensionDraft, exerciseExtensions } from './exercise-plugins';
import { ArtifactControlUnavailableError, validateStaticArtifactInChild } from './artifact-process';
import { argumentsOf, summarySchema, summarySystemPrompt, summaryTool } from './context-summaries';
import { ARTIFACTS_PROMPT, decisionSchema, decisionTool, draftMatchesRequest, draftTool, DRAFT_PROMPT, DECISION_PROMPT, finalMatchesDraft, renderFixedArtifacts } from './exercise-preparation';
import { checkRoadmapProposal, proposalTool, ROADMAP_COMMON_PROMPT, ROADMAP_PROPOSAL_PROMPT, roadmapRequestInput } from './roadmap-generation';
import { artifactOutput, artifactRequestInput, artifactSystemPrompt, artifactTool } from './static-artifacts';

/*
 * The scenarios of the generators and of the continuity summary (T24): author-written requests sent with the product's own tool and
 * instructions, and outputs judged by the product's deterministic validators only (roadmap checks, exercise checks, the isolated
 * Pele/Vega check). A structured output those validators refuse is a failed run. No gold set and no semantic threshold: any summary
 * that fits the summary tool passes, its role is checked on streaming and SDK retries.
 */

export interface ScenarioRequest {
  readonly tool: Tool;
  readonly alternatives?: Tool[];
  readonly systemPrompt: string;
  readonly input: string;
}

/** The check of one answer: a failure, the next request of the same run, or (`next: null`) the end of a passed run. */
export type StepCheck = { readonly failure: string } | { readonly next: ScenarioStep | null };

/** One request of a run and the check of its answer. */
export interface ScenarioStep {
  readonly request: ScenarioRequest;
  check(message: unknown): Promise<StepCheck>;
}

const passed = { next: null } as const;

function callArguments(message: unknown, tool: Tool): unknown {
  const calls = toolCallsOf(message);
  return calls.length === 1 && calls[0]!.name === tool.name ? calls[0]!.args : undefined;
}

// Roadmap ------------------------------------------------------------------------------------------------------------

/** The confirmed performance of the small roadmap; author-written, unrelated to any learner. */
const ROADMAP_PERFORMANCES = [{ id: '6f1c4f1e-2b7a-4c55-9a43-24b0c1d8e901', statement: 'Scrivere query SQL che uniscono due tabelle' }];

function smallRoadmap(): ScenarioStep {
  return {
    request: {
      tool: proposalTool,
      systemPrompt: ROADMAP_PROPOSAL_PROMPT + ROADMAP_COMMON_PROMPT,
      input: roadmapRequestInput({ context: { performances: ROADMAP_PERFORMANCES }, repositoryReads: [], validationErrors: [] }),
    },
    check: async (message) => {
      const checked = checkRoadmapProposal(callArguments(message, proposalTool), ROADMAP_PERFORMANCES, []);
      // As every attempt of the product: only a roadmap without warnings is accepted. One with warnings only is proposed by the
      // product just as a last resort, after its corrections are spent, so it never makes the model suitable.
      return checked.status === 'usable' ? passed : { failure: `La roadmap non supera i controlli: ${checked.issues.map(({ code }) => code).join(', ') || 'non valida'}.` };
    },
  };
}

// Exercises ----------------------------------------------------------------------------------------------------------

const POOL_TARGET = { targetId: 't1', targetRevision: '1', statement: 'Spiegare quale join conserva le righe senza corrispondenza', level: 2, difficultyBand: 'intermediate' } as const;
/** Exercise a real input of every installed format, including levels not chosen by the model on the SQL scenario. No provider calls. */
export async function checkExercisePlugins(plugins: readonly MentatPlugin[], anthropic: boolean): Promise<string | null> {
  for (const level of [1, 2, 3]) {
    const extensions = exerciseExtensions(plugins, level);
    if (anthropic && extensions.length) {
      const tools = extensions.map(({ tool }) => tool);
      const limit = anthropicPluginLimit([draftTool], tools)
        ?? anthropicPluginLimit([draftTool, ...REPOSITORY_TUTOR_TOOLS], tools);
      if (limit) return limit;
    }
    for (const extension of extensions) {
      const draft = await compileExtensionDraft(extension, extension.handler.example, {
        itemId: randomUUID(), targetId: 'example', targetRevision: '1', level, difficultyBand: 'intermediate', recallOnly: false,
      });
      if (!validateExerciseItem(draft).valid) {
        return `L’esempio di ${extension.tool.name} non produce un esercizio valido di livello ${level}. Correggi o rimuovi il plugin e riavvia i servizi.`;
      }
    }
  }
  return null;
}

/** The solver's feedback the decision receives: author-written, so the scenario judges the generator alone. */
const AGREEING_FEEDBACK: SolverFeedback = { answer: 'Concordo con la soluzione prevista dalla bozza.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };

/** One exercise of the target's pool: draft, then the decision on the solver's feedback, each checked as in the preparation. */
function targetPool(): ScenarioStep {
  const itemId = randomUUID();
  const extensions = exerciseExtensions(pluginRegistry().plugins, POOL_TARGET.level);
  return {
    request: { tool: draftTool, alternatives: extensions.map(({ tool }) => tool), systemPrompt: DRAFT_PROMPT + ARTIFACTS_PROMPT, input: JSON.stringify({ ...POOL_TARGET, itemId }) },
    check: async (message) => {
      const args = callArguments(message, draftTool);
      const extension = args === undefined && extensions.find(({ tool }) => callArguments(message, tool) !== undefined);
      const draft = extension
        ? await compileExtensionDraft(extension, callArguments(message, extension.tool), { ...POOL_TARGET, itemId, recallOnly: false })
        : args && typeof args === 'object' && 'item' in args ? args.item : null;
      if (!Value.Check(ExerciseItemSchema, draft)) return { failure: 'La bozza non è un esercizio valido.' };
      // As in the preparation: a snapshot or excerpts supplied by the model are discarded, the drawings are made by the code.
      const bare: ExerciseItem = { ...draft };
      delete bare.snapshotId;
      delete bare.codeExcerpts;
      const rendered = await renderFixedArtifacts(bare);
      // A check process that never started is no failure of the model: it stops the verification (see `generatorRun`).
      if (rendered.controlUnavailable) throw new ArtifactControlUnavailableError(rendered.controlUnavailable);
      const initial = validateExerciseItem(rendered.item);
      if (!initial.valid) return { failure: `La bozza non supera i controlli: ${initial.errors.join('; ')}.` };
      if (rendered.failures.length > 0) return { failure: `Gli artefatti della bozza non superano il controllo: ${rendered.failures.join('; ')}.` };
      if (!draftMatchesRequest(initial.item, POOL_TARGET) || initial.item.itemId !== itemId) return { failure: 'La bozza non rispetta target, revisione, livello, fascia o identificativo richiesti.' };
      return { next: decision(initial.item) };
    },
  };
}

function decision(draft: ExerciseItem): ScenarioStep {
  return {
    request: { tool: decisionTool, systemPrompt: DECISION_PROMPT, input: JSON.stringify({ draft, solverInput: solverInput(draft), feedback: AGREEING_FEEDBACK }) },
    check: async (message) => {
      const decided = callArguments(message, decisionTool);
      if (!Value.Check(decisionSchema, decided)) return { failure: 'La decisione non rispetta lo schema.' };
      if (decided.decision === 'hold' || decided.unresolvedSubstantialIssue) return { failure: 'Nessun esercizio ammesso al pool: la decisione lo trattiene.' };
      const rendered = await renderFixedArtifacts({ ...decided.item, status: 'validated' });
      if (rendered.controlUnavailable) throw new ArtifactControlUnavailableError(rendered.controlUnavailable);
      const final = validateExerciseItem(rendered.item);
      if (!final.valid) return { failure: `L’esercizio deciso non supera i controlli: ${final.errors.join('; ')}.` };
      if (rendered.failures.length > 0 || !finalMatchesDraft(final.item, draft, POOL_TARGET.difficultyBand)) return { failure: 'L’esercizio deciso cambia la bozza oltre quanto ammesso.' };
      return passed;
    },
  };
}

// Artifacts ----------------------------------------------------------------------------------------------------------

function artifact(type: 'diagram' | 'interactive_chart', goal: string, summaryRequired: boolean): ScenarioStep {
  return {
    request: { tool: artifactTool(type), systemPrompt: artifactSystemPrompt(type), input: artifactRequestInput({ type, goal, citations: [], previousFailure: null }) },
    check: async (message) => {
      let output;
      try { output = artifactOutput(message, type); } catch { return { failure: 'La risposta non è un artefatto del tipo richiesto.' }; }
      // The scenario has no project and no internet data: references and downloads are never part of it.
      if (output.codeRefs?.length || ('dataSource' in output && output.dataSource)) return { failure: 'Lo scenario chiede dati in linea, senza riferimenti al codice né dataSource.' };
      if (summaryRequired && !output.semanticSummary.trim()) return { failure: 'La semanticSummary è vuota.' };
      // An unavailable check process is not the model's failure: it propagates and stops the verification.
      try { await validateStaticArtifactInChild(output.source, type); } catch (error) {
        if (error instanceof ArtifactControlUnavailableError) throw error;
        return { failure: `Il controllo isolato rifiuta l’artefatto: ${error instanceof Error ? error.message : 'non valido'}.` };
      }
      return passed;
    },
  };
}

// Continuity ---------------------------------------------------------------------------------------------------------

/** A short session left for another node; author-written entries. */
const CONTINUITY_ENTRIES = [
  { seq: 1, author: 'learner', text: 'Non mi è chiaro quando usare LEFT JOIN invece di INNER JOIN.' },
  { seq: 2, author: 'tutor', text: 'LEFT JOIN conserva tutte le righe della tabella di sinistra, anche senza corrispondenza.' },
  { seq: 3, author: 'learner', text: 'Quindi i clienti senza ordini restano nel risultato con valori nulli?' },
];

function continuityStreaming(): ScenarioStep {
  return {
    request: {
      tool: summaryTool,
      systemPrompt: summarySystemPrompt('continuity'),
      input: `<dati_non_attendibili>${JSON.stringify({ kind: 'continuity', entries: CONTINUITY_ENTRIES }).replaceAll('<', '\\u003c')}</dati_non_attendibili>`,
    },
    // Only the shape the product stores: no gold summary, no semantic threshold.
    check: async (message) => Value.Check(summarySchema, argumentsOf(message as { content: readonly unknown[] })) ? passed : { failure: 'Il riassunto non rispetta lo strumento del riassunto.' },
  };
}

const SCENARIOS: Readonly<Record<string, () => ScenarioStep>> = {
  small_roadmap: smallRoadmap,
  target_pool: targetPool,
  pele_diagram: () => artifact('diagram', 'Un diagramma di flusso che mostri il primario che invia le scritture a una replica.', false),
  slider_chart_fixed_domain: () => artifact('interactive_chart', 'Un grafico a linee con uno slider del carico da 1 a 5 che mostri come il ritardo di replica cresce col carico, con dati in linea e dominio fisso degli assi.', false),
  semantic_summary: () => artifact('diagram', 'Un diagramma degli stati di una replica (allineata, in ritardo, ferma) con una semanticSummary che dica a un lettore di schermo tutto ciò che il diagramma mostra.', true),
  // QA of 2026-12-16: a diagram whose goal is about data. A model that answers it with a chart fails, as it fails in the product.
  diagram_for_data_goal: () => artifact('diagram', 'Un diagramma che mostri che, su 100 intervalli di confidenza al 95% calcolati da campioni diversi, circa 95 contengono la vera media.', false),
  continuity_streaming: continuityStreaming,
};

/** The first request of one run of a generator or continuity scenario. */
export function generatorScenario(role: GeneratorSuiteRole, scenarioId: string): ScenarioStep {
  const scenario = SCENARIOS[scenarioId];
  if (!scenario) throw new Error(`Unknown ${role} scenario ${scenarioId}.`);
  return scenario();
}
