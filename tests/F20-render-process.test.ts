import { expect, it } from 'vitest';
import { validateStaticArtifactInChild } from '../apps/worker/src/artifact-process';
import { artifactSystemPrompt } from '../apps/worker/src/static-artifacts';

it('renders in isolation and restarts after invalid diagrams', async () => {
  const result = await validateStaticArtifactInChild('flowchart LR\n A-->B', 'diagram');
  expect(result.svg).toContain('<svg');
  await expect(validateStaticArtifactInChild('flowchart LR\n A-->', 'diagram')).rejects.toThrow();
  expect((await validateStaticArtifactInChild('flowchart LR\n X-->Y', 'diagram')).svg).toContain('<svg');
}, 30_000);

it('checks fixed charts without code generation in the child', async () => {
  const source = JSON.stringify({ data: { values: [{ x: 'A', y: 2 }, { x: 'B', y: 4 }] }, mark: 'bar', encoding: { x: { field: 'x', type: 'nominal' }, y: { field: 'y', type: 'quantitative' } } });
  const result = await validateStaticArtifactInChild(source, 'chart');
  expect(result.svg).toContain('<svg');
  expect(result.states).toBe(1);
});

// Pele never wraps a label and lays parallel transitions side by side: at the 360 px column the drawing may be at most 720 px wide.
// The state diagram a verification run wrote (model_verification_runs 9b2bb840, artifact_generator) drew 721 px with 40-character labels.
const replicaStates = (labels: readonly string[]) => ['stateDiagram-v2', '    state "Allineata" as Allineata', '    state "In ritardo" as InRitardo', '    state "Ferma" as Ferma',
  ...[['Allineata', 'InRitardo'], ['InRitardo', 'Allineata'], ['Allineata', 'Ferma'], ['InRitardo', 'Ferma'], ['Ferma', 'InRitardo'], ['Ferma', 'Allineata']].map(([from, to], index) => `    ${from} --> ${to}: ${labels[index]}`)].join('\n');

it('tells the diagram generator the width the check enforces and the label length that keeps a diagram within it', async () => {
  const prompt = artifactSystemPrompt('diagram');
  expect(prompt).toContain('360 px');
  expect(prompt).toContain('720 px');
  expect(prompt).toContain('25 characters');
  await expect(validateStaticArtifactInChild(replicaStates(['Si accumulano aggiornamenti da applicare', 'Tutti gli aggiornamenti vengono applicati', 'La replica si arresta', 'La replica si arresta', 'Ripresa con aggiornamenti da applicare', 'Ripresa senza aggiornamenti da applicare']), 'diagram')).rejects.toThrow('too_wide');
  const short = ['Aggiornamenti in coda', 'Aggiornamenti applicati', 'Arresto della replica', 'Arresto della replica', 'Ripresa con arretrato', 'Ripresa senza arretrato'];
  expect(Math.max(...short.map((label) => label.length))).toBeLessThanOrEqual(25);
  expect((await validateStaticArtifactInChild(replicaStates(short), 'diagram')).svg).toContain('<svg');
  // The worst case the advice allows: every one of the six transitions labelled with 25 characters.
  expect((await validateStaticArtifactInChild(replicaStates(Array.from({ length: 6 }, () => 'x'.repeat(25))), 'diagram')).svg).toContain('<svg');
}, 30_000);
