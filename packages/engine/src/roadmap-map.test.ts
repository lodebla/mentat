import { describe, expect, it } from 'vitest';
import { layoutRoadmapMap } from './roadmap-map';

describe('roadmap map', () => {
  it('lays out prerequisites in deterministic levels and marks only redundant edges hidden', () => {
    const nodes = [
      { id: 'c', prerequisiteIds: ['a', 'b'] },
      { id: 'a', prerequisiteIds: [] },
      { id: 'b', prerequisiteIds: ['a'] },
    ];
    expect(layoutRoadmapMap(nodes)).toEqual({
      nodes: [{ id: 'a', level: 0, row: 0 }, { id: 'b', level: 1, row: 0 }, { id: 'c', level: 2, row: 0 }],
      edges: [{ from: 'a', to: 'b', hidden: false }, { from: 'a', to: 'c', hidden: true }, { from: 'b', to: 'c', hidden: false }],
    });
    expect(nodes[0]?.prerequisiteIds).toEqual(['a', 'b']);
  });
});
