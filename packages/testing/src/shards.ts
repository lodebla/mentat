export function weightedShards(files: string[], count: number, timings: Record<string, number>): string[][] {
  if (!Number.isInteger(count) || count < 1 || files.length < count) throw new Error('Invalid shard count');
  if (new Set(files).size !== files.length) throw new Error('Duplicate test file');

  const known = Object.values(timings).sort((a, b) => a - b);
  if (known.some(ms => !Number.isFinite(ms) || ms <= 0)) throw new Error('Invalid test duration');
  const middle = Math.floor(known.length / 2);
  const fallback = known.length === 0 ? 1 : (known[middle]! + known[known.length - 1 - middle]!) / 2;
  const weight = (file: string) => timings[file] ?? fallback;

  // Start with a path sort so equal durations never depend on discovery order.
  const groups = Array.from({ length: count }, () => ({ load: 0, files: [] as string[] }));
  for (const file of [...files].sort().sort((a, b) => weight(b) - weight(a))) {
    const target = groups.reduce((a, b) => a.load <= b.load ? a : b);
    target.files.push(file);
    target.load += weight(file);
  }
  return groups.map(group => group.files);
}
