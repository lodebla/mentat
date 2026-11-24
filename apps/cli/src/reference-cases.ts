import {
  addPreparedReferenceCase,
  createDatabase,
  declareReviewerPromptAuthor,
  getActiveAdministratorAccountId,
  labelReferenceCaseInQueue,
  listReferenceCandidates,
  publishReferenceSet,
  sampleReferenceCases,
  type ReferenceAccess,
} from '@mentat/db';
import { instanceClock } from '../../../packages/instance/src/clock';
import { deploymentMode, telemetryDestination, telemetryInformationVersion } from '../../../packages/instance/src/telemetry';

/**
 * `mentat reference-cases`: the controlled process of the Reviewer's reference set (§9; I15). It is the operator's CLI, not a labeling
 * dashboard or an API. In self-hosted mode the administrator owns the instance and sees the texts of their own cases; another learner's
 * texts are never shown here and leave only through the Content level, under that learner's current consent.
 */
const USAGE = 'Uso: mentat reference-cases candidates | sample --size <n> --seed <seme> | add-prepared --input-json <json> | set-prompt-author --person <nome> | label --input-json <json> | publish';

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error('Indica un JSON valido con --input-json.');
  }
}

export async function runReferenceCasesCommand(args: readonly string[]): Promise<void> {
  const [subcommand, ...options] = args;
  const option = (name: string): string | undefined => {
    const index = options.indexOf(name);
    return index >= 0 ? options[index + 1] : undefined;
  };
  const mode = deploymentMode();
  const database = createDatabase();
  try {
    const { pool } = database;
    const now = instanceClock().now();
    const access: ReferenceAccess = {
      operatorAccountId: mode === 'self-hosted' ? await getActiveAdministratorAccountId(pool) : null,
      content: { now, destination: telemetryDestination(), informationVersion: telemetryInformationVersion(), deploymentMode: mode },
    };
    let result: unknown;
    if (subcommand === 'candidates' && options.length === 0) {
      result = await listReferenceCandidates(pool, access);
    } else if (subcommand === 'sample' && options.length === 4 && option('--size') && option('--seed')) {
      result = await sampleReferenceCases(pool, { ...access, size: Number(option('--size')), seed: option('--seed')! });
    } else if (subcommand === 'add-prepared' && options.length === 2 && options[0] === '--input-json' && options[1]) {
      result = await addPreparedReferenceCase(pool, { case: parseJson(options[1]), now });
    } else if (subcommand === 'set-prompt-author' && options.length === 2 && options[0] === '--person' && options[1]) {
      result = await declareReviewerPromptAuthor(pool, { person: options[1], now });
    } else if (subcommand === 'label' && options.length === 2 && options[0] === '--input-json' && options[1]) {
      result = await labelReferenceCaseInQueue(pool, { ...access, label: parseJson(options[1]) });
    } else if (subcommand === 'publish' && options.length === 0) {
      result = await publishReferenceSet(pool, access);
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
