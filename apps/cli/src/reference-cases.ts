import {
  addPreparedReferenceCase,
  createDatabase,
  declareReviewerPromptAuthor,
  getActiveAdministratorAccountId,
  labelReferenceCaseInQueue,
  listReferenceCandidates,
  publishReferenceSet,
  sampleReferenceCases,
} from '@mentat/db';
import { instanceClock } from '../../../packages/instance/src/clock';

/**
 * `mentat reference-cases`: the controlled process of the Reviewer's reference set (§9; I15). It is the operator's CLI, not a labeling
 * dashboard or an API. In self-hosted mode the administrator owns the instance and sees the texts of their own cases; another learner's
 * texts are never shown here and leave only through the Content level.
 */
const USAGE = 'Usage: mentat reference-cases candidates | sample --size <n> --seed <seed> | add-prepared --input-json <json> | set-prompt-author --person <id> | label --input-json <json> | publish';

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error('Provide valid JSON with --input-json.');
  }
}

export async function runReferenceCasesCommand(args: readonly string[]): Promise<void> {
  const [subcommand, ...options] = args;
  const option = (name: string): string | undefined => {
    const index = options.indexOf(name);
    return index >= 0 ? options[index + 1] : undefined;
  };
  const database = createDatabase();
  try {
    const { pool } = database;
    const now = instanceClock().now();
    const mode = process.env.MENTAT_DEPLOYMENT_MODE ?? 'self-hosted';
    const operatorAccountId = mode === 'self-hosted' ? await getActiveAdministratorAccountId(pool) : null;
    let result: unknown;
    if (subcommand === 'candidates' && options.length === 0) {
      result = await listReferenceCandidates(pool, { operatorAccountId, now });
    } else if (subcommand === 'sample' && options.length === 4 && option('--size') && option('--seed')) {
      result = await sampleReferenceCases(pool, { operatorAccountId, size: Number(option('--size')), seed: option('--seed')!, now });
    } else if (subcommand === 'add-prepared' && options.length === 2 && options[0] === '--input-json' && options[1]) {
      result = await addPreparedReferenceCase(pool, { case: parseJson(options[1]), now });
    } else if (subcommand === 'set-prompt-author' && options.length === 2 && options[0] === '--person' && options[1]) {
      result = await declareReviewerPromptAuthor(pool, { person: options[1], now });
    } else if (subcommand === 'label' && options.length === 2 && options[0] === '--input-json' && options[1]) {
      result = await labelReferenceCaseInQueue(pool, { label: parseJson(options[1]), operatorAccountId, now });
    } else if (subcommand === 'publish' && options.length === 0) {
      result = await publishReferenceSet(pool, { operatorAccountId, now });
    } else {
      console.error(USAGE);
      process.exitCode = 2;
      return;
    }
    console.log(JSON.stringify(result));
  } finally {
    await database.pool.end();
  }
}
