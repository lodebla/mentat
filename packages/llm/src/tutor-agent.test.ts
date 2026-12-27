import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createImmutableModelConfiguration } from './model-configurations';
import { createPiModelSession } from './provider-session';
import { runTutorAgent } from './tutor-agent';

// The Tutor's actions name their node by `conceptId` and an exercise its target by `knowledgeTarget`: ids, never a target's id as the
// node or a target's statement as the target. In the verification of 2026-12-09 the model gave the target id `joins-left` as
// `conceptId` and the target statement as `knowledgeTarget`; «Usa il nodo attivo.» did not tell it which id, so it repeated the error.

const configure = (parameters: { reasoningEffort?: 'medium' } = {}) => createImmutableModelConfiguration({
  role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'controlled-provider',
  endpointCredentialId: '123e4567-e89b-42d3-a456-426614174001', apiKeyCredentialId: null, parameters,
});
const script: { name: string; args: object }[] = [];
const requests: Record<string, unknown>[] = [];
const provider = createServer((request, response) => {
  void (async () => {
    let body = '';
    for await (const chunk of request) body += Buffer.from(chunk).toString('utf8');
    requests.push(JSON.parse(body) as Record<string, unknown>);
    const call = script.shift()!;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'controlled-provider',
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"controlled-provider","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  })();
});
let endpoint = '';

beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  endpoint = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
});
afterAll(async () => {
  provider.closeAllConnections();
  const closed = once(provider, 'close');
  provider.close();
  await closed;
});

const ask = (conceptId: string) => ({ name: 'ask', args: { conceptId, intent: 'Far provare', response: { kind: 'free_text' }, presentation: { message: 'Che cosa succede a Bruno?' } } });

function run(parameters: { reasoningEffort?: 'medium' } = {}) {
  return runTutorAgent({
    session: createPiModelSession({ configuration: configure(parameters), endpoint }),
    context: { node: { concept: { id: 'joins' }, targets: [{ id: 'joins-left', conceptId: 'joins' }] } },
    conceptId: 'joins', readNode: async () => null, silenceTimeoutMs: 5_000,
  });
}

describe('Tutor agent: feedback on a graded exercise', () => {
  const comment = { name: 'explain', args: { conceptId: 'joins', intent: 'Orientare', presentation: { message: 'Riparti dalla tabella a sinistra.' } } };
  it.each([
    ask('joins'),
    { name: 'exercise', args: { ...comment.args, knowledgeTarget: 'joins-left' } },
    { name: 'explain', args: { ...comment.args, question: 'Vuoi fare una prova?' } },
    { name: 'explain', args: { ...comment.args, conceptId: 'other' } },
  ])('keeps the feedback slot after an incompatible $name action', async (first) => {
    const drafts: string[] = [];
    script.push(first, comment);
    const action = await runTutorAgent({
      session: createPiModelSession({ configuration: configure(), endpoint }),
      context: { evento: { tipo: 'esito_esercizio', guida: { kind: 'start' } } }, guidedExercise: { outsideCount: 0 },
      conceptId: 'joins', otherConceptIds: ['other'], readNode: async () => null, silenceTimeoutMs: 5_000,
      onProvisional: async (text) => { drafts.push(text); },
    });
    expect(action).toEqual({ action: 'explain', args: comment.args });
    expect(drafts).toEqual([]);
  });

  const reasons = ['Un NULL indica un dato mancante, non uno zero.', 'La chiave identifica la riga, non ne fissa l’ordine.'];
  it.each([
    ask('joins'), comment,
    ...[
      { outsideCorrections: [reasons[0]] }, { outsideCorrections: ['   ', reasons[1]] },
      { outsideCorrections: [reasons[0], ` ${reasons[0]} `] },
      { outsideCorrections: reasons, presentation: { message: 'Guarda qui:\n```sql\nSELECT 1' } },
      { outsideCorrections: ['```sql\nSELECT 1', reasons[1]] },
      { outsideCorrections: reasons, targetIds: ['joins-left'] }, { outsideCorrections: reasons, question: 'Riproviamo?' },
      { outsideCorrections: reasons, previousAnswer: 'correct' }, { outsideCorrections: reasons, conceptId: 'other' },
    ].map((extra) => ({ name: 'explain', args: { ...comment.args, ...extra } })),
  ])('only publishes a complete separate correction on the same node after rejecting $name', async (first) => {
    const accepted = { ...comment.args, outsideCorrections: reasons };
    const drafts: string[] = [];
    script.push(first, { name: 'explain', args: accepted });
    const result = await runTutorAgent({
      session: createPiModelSession({ configuration: configure(), endpoint }), conceptId: 'joins', otherConceptIds: ['other'],
      context: { evento: { tipo: 'esito_esercizio', fuoriCriterio: 2 } }, guidedExercise: { outsideCount: 2 },
      readNode: async () => null, silenceTimeoutMs: 5_000, onProvisional: async (text) => { drafts.push(text); },
    });
    expect(result).toEqual({ action: 'explain', args: accepted });
    expect(drafts).toEqual([]);
  });

  it('rejects unsolicited corrections in the ordinary chat', async () => {
    script.push({ name: 'explain', args: { ...comment.args, outsideCorrections: reasons } }, comment);
    expect(await run()).toEqual({ action: 'explain', args: comment.args });
  });
});
describe('Tutor agent: reasoning effort of the role', () => {
  it('sends the effort configured for the Tutor, and none when the role has no effort', async () => {
    requests.length = 0;
    script.push(ask('joins'), ask('joins'));
    await run({ reasoningEffort: 'medium' });
    await run();
    expect(requests[0]).toMatchObject({ reasoning_effort: 'medium' });
    expect(requests[1]).not.toHaveProperty('reasoning_effort');
  });
});

describe('Tutor agent: ids of the node and of the target', () => {
  it('tells the Tutor which conceptId to use when it names something else, and accepts the corrected action', async () => {
    requests.length = 0;
    script.push(ask('joins-left'), ask('joins'));
    const action = await run();
    expect(action).toMatchObject({ action: 'ask', args: { conceptId: 'joins' } });
    expect(requests).toHaveLength(2);
    // What goes back to the model after the refusal names the refused id and the active node's, and says a target's id is not a node.
    const correction = JSON.stringify(requests[1]!.messages);
    expect(correction).toContain('conceptId «joins-left» non è ammesso');
    expect(correction).toContain('usa l’id del nodo attivo, «joins», mai l’id di un target');
  });

  it('asks in its prompt for the node id as conceptId, the target id as knowledgeTarget, and to read a file the learner names', async () => {
    requests.length = 0;
    script.push(ask('joins'));
    await run();
    const system = JSON.stringify((requests[0]!.messages as { role: string }[]).filter(({ role }) => role === 'system' || role === 'developer'));
    expect(system).toContain('conceptId è l’id di un nodo (node.concept.id per il nodo attivo), mai l’id di un target');
    expect(system).toContain('knowledgeTarget è l’id di uno dei target del nodo (node.targets[].id), mai il suo enunciato');
    expect(system).toContain('il learner nomina un file o del codice del progetto, leggilo con read_file prima di rispondere');
  });
});
