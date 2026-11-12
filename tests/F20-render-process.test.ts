import { expect, it } from 'vitest';
import { renderDiagramInChild } from '../apps/worker/src/artifact-process';

it('renders in isolation and restarts after invalid diagrams', async () => {
  const svg = await renderDiagramInChild('flowchart LR\n A-->B');
  expect(svg).toContain('<svg');
  await expect(renderDiagramInChild('flowchart LR\n A-->')).rejects.toThrow();
  expect(await renderDiagramInChild('flowchart LR\n X-->Y')).toContain('<svg');
}, 30_000);
