import { expect, it } from 'vitest';
import { validateStaticArtifactInChild } from '../apps/worker/src/artifact-process';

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
