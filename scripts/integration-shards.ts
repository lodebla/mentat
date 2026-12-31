import { writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { BaseSequencer, type Reporter, type TestSpecification } from 'vitest/node';
import { weightedShards } from '../packages/testing/src/shards.js';
import timings from './integration-ms.json' with { type: 'json' };

export function integrationShards() {
  let expected: string[] = [];
  class IntegrationSequencer extends BaseSequencer {
    override async shard(specs: TestSpecification[]) {
      const { root, shard } = this.ctx.config;
      if (!shard) throw new Error('Missing shard');
      const paths = specs.map(spec => relative(root, spec.moduleId).split(sep).join('/'));
      const groups = weightedShards(paths, shard.count, timings);
      expected = groups[shard.index - 1] ?? [];
      if (!expected.length) throw new Error('Empty integration shard');
      const byPath = new Map(paths.map((path, i) => [path, specs[i]!]));
      return expected.map(path => byPath.get(path)!);
    }

    override async sort(specs: TestSpecification[]) {
      // Keep long files first, instead of reordering by file size or local cache.
      return specs;
    }
  }

  const reporter: Reporter = {
    onTestRunEnd(modules) {
      const results = modules.map(m => ({
        file: m.relativeModuleId, durationMs: m.diagnostic().duration, state: m.state(),
      }));
      writeFileSync('integration-results.json', JSON.stringify(results, null, 2));
      const actual = results.map(result => result.file).sort();
      if (!expected.length || JSON.stringify(actual) !== JSON.stringify(expected.sort())) {
        throw new Error('Executed integration files differ from the shard plan');
      }
    },
  };
  return { sequence: { sequencer: IntegrationSequencer }, reporters: ['default' as const, reporter] };
}
