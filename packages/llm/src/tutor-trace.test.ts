import type { AssistantMessage } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import { teachBackTurn } from './teach-back';
import { workedExampleTurn } from './worked-example';
import { contrastTurn } from './contrast';
import { challengeTurn } from './challenge';
import { simplifyTurn } from './simplify';
import { NOTEBOOK_TUTOR_TOOL, WEB_SEARCH_TUTOR_TOOL } from './tutor-agent';
import { CORE_TUTOR_TOOLS, HISTORY_TUTOR_TOOLS, REPOSITORY_TUTOR_TOOLS } from './tutor-tools';
import { structuralArguments, TRACE_FIELDS, tutorTraceSteps } from './tutor-trace';

/** The names of the string fields reachable in a JSON schema (through objects, arrays and unions). */
function stringFields(schema: unknown, key: string | null, into: Set<string>): Set<string> {
  if (!schema || typeof schema !== 'object') return into;
  const node = schema as { type?: unknown; properties?: Record<string, unknown>; items?: unknown; anyOf?: unknown[]; oneOf?: unknown[]; allOf?: unknown[] };
  if (node.type === 'string' && key) into.add(key);
  for (const [name, entry] of Object.entries(node.properties ?? {})) stringFields(entry, name, into);
  stringFields(node.items, key, into);
  for (const entry of [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]) stringFields(entry, key, into);
  return into;
}

const message = (content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'toolUse'): AssistantMessage => ({
  role: 'assistant', content, api: 'openai-completions', provider: 'openai-compatible', model: 'tutor', stopReason, timestamp: 0,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

describe('I21: the turn trace is structural', () => {
  it('classifies every string field of every Tutor tool schema', () => {
    const fields = new Set<string>();
    const teachBack = teachBackTurn({ conceptId: 'n', title: 'Una regola', text: 'Una previsione' });
    for (const tool of teachBack.registry.tools) stringFields(tool.parameters, null, fields);
    for (const tool of workedExampleTurn({ conceptId: 'n', source: 'Una regola', request: 'Un esempio' }).registry.tools) stringFields(tool.parameters, null, fields);
    for (const tool of contrastTurn({ conceptId: 'n', source: 'Una regola', request: 'Un confronto' }).registry.tools) stringFields(tool.parameters, null, fields);
    for (const tool of challengeTurn({ conceptId: 'n', source: 'Una regola', request: 'Una sfida' }, []).registry.tools) stringFields(tool.parameters, null, fields);
    for (const tool of simplifyTurn({ conceptId: 'n', source: 'Una regola', request: 'Più semplice' }).registry.tools) stringFields(tool.parameters, null, fields);
    for (const tool of [...CORE_TUTOR_TOOLS, ...REPOSITORY_TUTOR_TOOLS, ...HISTORY_TUTOR_TOOLS, NOTEBOOK_TUTOR_TOOL, WEB_SEARCH_TUTOR_TOOL]) stringFields(tool.parameters, null, fields);
    expect([...fields].filter((field) => !(field in TRACE_FIELDS))).toEqual([]);
  });

  it('does not log exercise files, learner hints, test names or JavaScript', () => {
    const trace = JSON.stringify(structuralArguments({ type: 'coding', objective: 'private-goal', entry: 'private.js',
      files: [{ path: 'example.js', content: 'private-body' }], stages: [{ task: 'private-task', hint: 'private-hint', tests: [{ name: 'private-title', source: 'private-test' }] }] }));
    expect(trace).not.toContain('private');
    expect(trace).toContain('coding');
  });

  it('keeps ids, paths and sizes, never the texts of answers, solutions, code or the learner', () => {
    const answer = 'La chiave esterna collega ordine e cliente';
    const code = 'SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id';
    const steps = tutorTraceSteps({
      known: [],
      prompt: 'schema',
      refusal: { reason: 'invalid_code_reference', corrected: true },
      message: message([
        { type: 'text', text: `Hai scritto: ${answer}` },
        { type: 'toolCall', id: 'c1', name: 'explain', arguments: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: `${code}\n${answer}` } } },
        { type: 'toolCall', id: 'c2', name: 'exercise', arguments: { conceptId: 'joins', knowledgeTarget: 't1', learnerRequest: { kind: 'challenge', quote: answer }, presentation: { message: 'Prova' } } },
        { type: 'toolCall', id: 'c3', name: 'read_file', arguments: { path: 'src/query.sql', from: '1', to: '30' } },
      ]),
    });
    const saved = JSON.stringify(steps);
    expect(saved).not.toContain(answer);
    expect(saved).not.toContain('JOIN customers');
    expect(saved).toContain('src/query.sql');
    expect(saved).toContain('joins');
    expect(steps.map(({ kind }) => kind)).toEqual(['prompt', 'tool_call', 'tool_call', 'tool_call', 'rejected_arguments', 'correction', 'raw_output']);
    expect(JSON.parse(steps.at(-1)!.text!)).toEqual({ length: expect.any(Number) });
  });

  it('redacts even malformed plugin arguments and fields named like the trusted host metadata', () => {
    for (const name of ['tool_demo__explain', 'artifact_removed__ref', 'exercise_bad__nested']) {
      const args = { path: 'estratto riservato', input: { conceptId: 'frase privata', type: 'valore personale', count: 7812 } };
      const steps = tutorTraceSteps({ known: [], refusal: { reason: 'invalid_arguments', corrected: false },
        message: message([{ type: 'toolCall', id: 'expired', name, arguments: args }]) });
      const call = steps.find(({ kind }) => kind === 'tool_call')!;
      expect(call.tool).toBe(name);
      expect(JSON.parse(call.text!)).toEqual({ redacted: 'plugin', length: JSON.stringify(args).length });
      expect(JSON.stringify(steps)).not.toMatch(/estratto riservato|frase privata|valore personale|7812/);
    }
  });

  it('does not repeat an unknown tool name, its arguments or a provider error quoting earlier plugin data', () => {
    const request = message([{ type: 'toolCall', id: 'm', name: 'tool_misure__testo privato', arguments: { path: 'input privato' } }]);
    const refusal = tutorTraceSteps({ known: [], message: request, refusal: { reason: 'unknown_tool', corrected: true } });
    const failure = tutorTraceSteps({ known: [], message: { ...message([], 'error'), errorMessage: 'risultato privato' } });
    expect(JSON.stringify([...refusal, ...failure])).not.toContain('privato');
    expect(refusal).toContainEqual(expect.objectContaining({ kind: 'code_block', reason: 'unknown_tool' }));
    expect(failure).toContainEqual(expect.objectContaining({ kind: 'raw_output', reason: 'error' }));
  });

  it('treats arguments that are not an object at the root (encoded twice) as text', () => {
    const encodedTwice = JSON.stringify({ conceptId: 'joins', presentation: { message: 'La chiave esterna collega ordine e cliente' } });
    const steps = tutorTraceSteps({ known: [], refusal: { reason: 'invalid_arguments', corrected: false }, message: message([{ type: 'toolCall', id: 'c1', name: 'explain', arguments: encodedTwice as never }]) });
    expect(JSON.stringify(steps)).not.toContain('chiave esterna');
    expect(JSON.parse(steps.find(({ kind }) => kind === 'tool_call')!.text!)).toEqual({ redacted: 'text', length: expect.any(Number) });
  });

  it('keeps a verdict only as one of its two values and redacts any other text written in its place (TUTOR12)', () => {
    const reply = 'Bruno compare lo stesso, con NULL nelle colonne degli ordini';
    const steps = tutorTraceSteps({ known: [], refusal: { reason: 'invalid_arguments', corrected: true }, message: message([
      { type: 'toolCall', id: 'c1', name: 'explain', arguments: { conceptId: 'joins', intent: 'Commentare', presentation: { message: 'Giusto.' }, previousAnswer: reply } },
      { type: 'toolCall', id: 'c2', name: 'exercise', arguments: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Prova.' }, previousAnswer: 'correct' } },
    ]) });
    const [refused, kept] = steps.filter(({ kind }) => kind === 'tool_call').map(({ text }) => JSON.parse(text!) as { previousAnswer: unknown });
    expect(JSON.stringify(steps)).not.toContain('Bruno compare');
    expect(refused!.previousAnswer).toEqual({ redacted: 'learner', length: expect.any(Number) });
    expect(kept!.previousAnswer).toBe('correct');
  });

  it('keeps only a known Spiega move, even when a rejected value looks like a structural field', () => {
    const text = 'Ho usato le ore di lavoro come pesi.';
    const calls = ['solido', 'vago', 'mancante', 'falso', text, { path: text }, [text], 'constructor'];
    const steps = tutorTraceSteps({ known: [], refusal: { reason: 'invalid_arguments', corrected: true },
      message: message(calls.map((kind, i) => ({
        type: 'toolCall', id: String(i), name: 'explain', arguments: { presentation: { kind, quote: text, message: text } },
      }))),
    });
    expect(JSON.stringify(steps)).not.toContain(text);
    const saved = steps.filter((step) => step.kind === 'tool_call').map((step) => JSON.parse(step.text!).presentation.kind);
    expect(saved).toEqual(['solido', 'vago', 'mancante', 'falso',
      ...calls.slice(4).map((value) => ({ redacted: 'learner', length: JSON.stringify(value).length }))]);
  });

  it('hides Allievo cases, quantities and quoted observations even on a refused call', () => {
    const calculation = { kind: 'calcolo', quote: 'Regola privata', example: 'Caso privato', left: 51347, operation: '+', right: 71729,
      relation: 'massimo', unit: 'unità private', comparison: { value: 80003, reference: 'dato privato' } };
    const malformed = { example: { path: 'privato' }, comparison: { from: 81129 }, consequence: { kind: 'privato' },
      result: 74521, unexpected: [84521, { reading: 94521 }] };
    const nested = { kind: 'regola', result: { from: 74521 }, from: 84521, unexpected: [{ path: 'privato', to: 94521 }] };
    const file = { message: 'Tentativo', codeRefs: [{ path: 'privato', from: 84521 }] };
    for (const presentation of [calculation, malformed, nested, file, { artifacts: [{ type: 'privato' }] }, [nested]]) {
      const saved = JSON.stringify(structuralArguments({ conceptId: 'attese', intent: 'allievo', presentation }));
      expect(saved).toContain('attese');
      expect(saved).not.toMatch(/privat|51347|71729|80003|81129|74521|84521|94521/);
    }
  });

  it('keeps file references in an ordinary presentation but not in an invented Teach Back field', () => {
    const codeRefs = [{ path: 'src/programma.ts', from: 74123, to: 74124 }];
    const study = structuralArguments({ intent: 'spiegare', presentation: { message: 'Testo privato', codeRefs } });
    expect(study).toMatchObject({ presentation: { codeRefs } });
    for (const presentation of [{ kind: 'dato', codeRefs }, { result: { from: 74123 } }, { message: 'Prova', field: codeRefs }]) {
      expect(JSON.stringify(structuralArguments({ presentation }))).not.toMatch(/programma|74123|74124/);
    }
  });

  it('redacts the whole error check, including a rejected kind containing the learner’s words', () => {
    const answer = 'Il cliente senza ordini scompare';
    const steps = tutorTraceSteps({ known: [], refusal: { reason: 'invalid_arguments', corrected: true }, message: message([
      { type: 'toolCall', id: 'c1', name: 'explain', arguments: { outsideCorrections: [{ kind: answer }], errorCheck: { kind: answer, criterionId: answer, basis: answer, step: answer } } },
    ]) });
    expect(JSON.stringify(steps)).not.toContain(answer);
    expect(JSON.parse(steps.find(({ kind }) => kind === 'tool_call')!.text!).errorCheck).toEqual({ redacted: 'learner', length: expect.any(Number) });
    expect(JSON.parse(steps.find(({ kind }) => kind === 'tool_call')!.text!).outsideCorrections).toEqual({ redacted: 'learner', length: expect.any(Number) });
  });

  it('redacts the provider error and keeps no prose of the model', () => {
    const steps = tutorTraceSteps({ known: ['sk-known-secret-value'], message: { ...message([{ type: 'text', text: 'prosa del modello' }], 'error'), errorMessage: 'bad key sk-known-secret-value' } });
    const saved = JSON.stringify(steps);
    expect(saved).not.toContain('sk-known-secret-value');
    expect(saved).not.toContain('prosa del modello');
  });
});
