export interface MapConcept {
  readonly id: string;
  readonly prerequisiteIds: readonly string[];
}

/** A visual projection only: neither the input graph nor its prerequisites are changed. */
export function layoutRoadmapMap(concepts: readonly MapConcept[]) {
  const ordered = [...concepts].sort((a, b) => a.id.localeCompare(b.id));
  const byId = new Map(ordered.map((node) => [node.id, node]));
  const levels = new Map<string, number>();
  const visiting = new Set<string>();
  function level(id: string): number {
    const known = levels.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const parents = byId.get(id)?.prerequisiteIds.filter((parent) => byId.has(parent)) ?? [];
    const value = parents.length ? 1 + Math.max(...parents.map(level)) : 0;
    visiting.delete(id);
    levels.set(id, value);
    return value;
  }
  const rows = new Map<number, number>();
  const nodes = ordered.map(({ id }) => {
    const depth = level(id);
    const row = rows.get(depth) ?? 0;
    rows.set(depth, row + 1);
    return { id, level: depth, row };
  }).sort((a, b) => a.level - b.level || a.row - b.row);
  const edges = ordered.flatMap((node) => [...node.prerequisiteIds].sort().filter((id) => byId.has(id)).map((from) => {
    const pending = node.prerequisiteIds.filter((id) => id !== from);
    const visited = new Set<string>();
    let hidden = false;
    while (pending.length) {
      const current = pending.pop()!;
      if (current === from) { hidden = true; break; }
      if (visited.has(current)) continue;
      visited.add(current);
      pending.push(...(byId.get(current)?.prerequisiteIds ?? []));
    }
    return { from, to: node.id, hidden };
  })).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return { nodes, edges };
}
