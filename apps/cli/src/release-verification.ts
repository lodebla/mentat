import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase, getModelConfiguration, listActiveModelConfigurations, type DatabaseConnection, type ModelConfigurationRecord } from '@mentat/db';
import { MentatApiError, MentatClient, newCommandId } from '../../../packages/sdk/src/index';

/** Whether the roadmap generator of the run is a real model or a provider controlled by a test. */
export type ModelClass = 'real' | 'controlled';

export type VerificationStage = 'run' | 'configuration' | 'account' | 'build' | 'import' | 'generation' | 'validation' | 'references';

/** The model configuration of the generator role: identifiers and public metadata only, never credentials or endpoints. */
export interface GeneratorModel {
  readonly role: 'roadmap_generator';
  readonly modelConfigId: string;
  readonly provider: string;
  readonly api: string;
  readonly accessMode: string;
  readonly model: string;
  readonly reasoningEffort: string | null;
  readonly verificationStatus: string;
}

/**
 * The outcome of «Mentat spiega Mentat» for one release. `releaseVerified` is true only for a valid roadmap
 * produced by a real model: a controlled provider proves the procedure, not the release.
 * A failure carries a stage and a short code, never provider messages or diagnostics.
 */
export interface ReleaseVerificationResult {
  readonly schemaVersion: 1;
  readonly release: { readonly commit: string; readonly version: string | null };
  readonly modelClass: ModelClass;
  readonly model: GeneratorModel | null;
  readonly outcome: 'valid_roadmap' | 'failed';
  readonly releaseVerified: boolean;
  readonly failure: { readonly stage: VerificationStage; readonly code: string } | null;
  readonly roadmap: { readonly concepts: number; readonly targets: number; readonly codeReferences: number; readonly warnings: number } | null;
  readonly verifiedAt: string;
}

export interface ReleaseVerificationOptions {
  readonly commit: string;
  readonly modelClass: ModelClass;
  /** The generator configured when the run starts: without one the run fails at once. It is not what the outcome reports. */
  readonly model: GeneratorModel | null;
  /** The model the generation work actually used, read from the work itself; null when it cannot be identified. */
  readonly generatorOf: (workId: string) => Promise<GeneratorModel | null>;
  readonly importTimeoutMilliseconds: number;
  readonly generationTimeoutMilliseconds: number;
  readonly pollMilliseconds?: number;
  readonly now?: () => Date;
}

/** The learning goal the release run confirms before generating the roadmap. */
export const releasePerformanceStatement = 'Spiegare come Mentat importa un repository, genera la roadmap e verifica i riferimenti al codice.';

class StageFailure extends Error {
  constructor(readonly stage: VerificationStage, readonly code: string) {
    super(`${stage}: ${code}`);
  }
}

async function until<T>(read: () => Promise<T | undefined>, timeoutMilliseconds: number, pollMilliseconds: number, stage: VerificationStage): Promise<T> {
  const deadline = Date.now() + timeoutMilliseconds;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new StageFailure(stage, 'timeout');
    await delay(pollMilliseconds);
  }
}

async function inStage<T>(stage: VerificationStage, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof StageFailure) throw error;
    throw new StageFailure(stage, error instanceof MentatApiError ? error.code : 'request_failed');
  }
}

/**
 * Runs the public path on a fresh «Impara Mentat» project of the signed-in test account: import at the release commit,
 * roadmap generation with the configured model, validation, and approval, which re-verifies every published reference
 * against the project's copy. Nothing of an earlier run is reused: the project, the import and the roadmap are new.
 */
export async function verifyRelease(client: MentatClient, options: ReleaseVerificationOptions): Promise<ReleaseVerificationResult> {
  const now = options.now ?? (() => new Date());
  const pollMilliseconds = options.pollMilliseconds ?? 1000;
  let version: string | null = null;
  let model = options.model;
  const base = (): Pick<ReleaseVerificationResult, 'schemaVersion' | 'modelClass' | 'model'> => ({ schemaVersion: 1, modelClass: options.modelClass, model });
  try {
    if (options.model === null) throw new StageFailure('configuration', 'generator_model_missing');
    const status = await inStage('build', () => client.getLearnMentatStatus());
    version = status.version;
    if (status.commit !== options.commit) throw new StageFailure('build', status.commit === null ? 'build_without_commit' : 'commit_mismatch');

    const { projectId } = await inStage('import', () => client.createLearnMentatProject({ commandId: newCommandId() }));
    const imported = await until(async () => {
      const project = await inStage('import', () => client.getProject(projectId));
      const state = project.repositoryImport?.status;
      return state === undefined || state === 'importing' ? undefined : project;
    }, options.importTimeoutMilliseconds, pollMilliseconds, 'import');
    if (imported.repositoryImport?.status !== 'completed') throw new StageFailure('import', imported.repositoryImport?.errorCode ?? imported.repositoryImport?.status ?? 'unknown');
    if (imported.repositorySource?.snapshot.commit !== options.commit) throw new StageFailure('import', 'commit_mismatch');

    const generation = await inStage('generation', async () => {
      await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [
        { id: newCommandId(), statement: releasePerformanceStatement },
      ] });
      return client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    });
    const generated = await until(async () => {
      const roadmap = (await inStage('generation', () => client.getProject(projectId))).roadmap;
      return roadmap === undefined || roadmap.status === 'pending' ? undefined : roadmap;
    }, options.generationTimeoutMilliseconds, pollMilliseconds, 'generation');
    // The generator is chosen when the work starts, so the outcome names the model recorded by that work, not the configuration read earlier.
    model = generation.workId ? await options.generatorOf(generation.workId).catch(() => null) : null;
    if (generated.status !== 'proposed' || !generated.proposal) throw new StageFailure('generation', 'roadmap_failed');
    if (model === null) throw new StageFailure('generation', 'model_unidentified');
    if (generated.issues.some((issue) => issue.severity === 'blocking')) throw new StageFailure('validation', 'blocking_issues');

    const codeReferences = generated.proposal.concepts.reduce((total, concept) => total + (concept.codeRefs?.length ?? 0), 0);
    if (codeReferences === 0) throw new StageFailure('references', 'no_references');
    try {
      await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: generated.version });
    } catch (error) {
      throw new StageFailure('references', error instanceof MentatApiError && error.status === 409 ? 'reference_missing' : 'request_failed');
    }
    return {
      ...base(),
      release: { commit: options.commit, version },
      outcome: 'valid_roadmap',
      releaseVerified: options.modelClass === 'real',
      failure: null,
      roadmap: { concepts: generated.proposal.concepts.length, targets: generated.proposal.targets.length, codeReferences, warnings: generated.issues.length },
      verifiedAt: now().toISOString(),
    };
  } catch (error) {
    const failure = error instanceof StageFailure ? error : new StageFailure('run', 'unexpected_error');
    return {
      ...base(),
      release: { commit: options.commit, version },
      outcome: 'failed',
      releaseVerified: false,
      failure: { stage: failure.stage, code: failure.code },
      roadmap: null,
      verifiedAt: now().toISOString(),
    };
  }
}

interface CommandOptions {
  readonly baseUrl: string;
  readonly email: string;
  readonly commit: string;
  readonly modelClass: ModelClass;
  readonly output: string | null;
  readonly importTimeoutMilliseconds: number;
  readonly generationTimeoutMilliseconds: number;
}

/** Exported for its test: an empty `MENTAT_PUBLIC_URL` counts as unset, as everywhere else it is read. */
export function parseCommand(args: readonly string[], environment: Readonly<Record<string, string | undefined>> = process.env): CommandOptions {
  const values = new Map<string, string>();
  let passwordFromStdin = false;
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === '--password-stdin') { passwordFromStdin = true; continue; }
    if (option !== '--base-url' && option !== '--email' && option !== '--commit' && option !== '--model' && option !== '--output' && option !== '--import-timeout-seconds' && option !== '--generation-timeout-seconds') {
      throw new Error(`Unknown option: ${option}`);
    }
    const value = args[index + 1];
    if (value === undefined || value === '' || values.has(option)) throw new Error(`Provide one value for ${option}.`);
    values.set(option, value);
    index += 1;
  }
  const commit = values.get('--commit');
  if (!commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error('Provide the full release commit with --commit.');
  const email = values.get('--email');
  if (!email || !passwordFromStdin) throw new Error('Provide --email and --password-stdin for the authorized test account.');
  const modelClass = values.get('--model');
  if (modelClass !== 'real' && modelClass !== 'controlled') throw new Error('State whether the generator is a real model or a controlled provider: --model real|controlled.');
  const seconds = (name: string, fallback: number): number => {
    const value = values.get(name);
    if (value === undefined) return fallback * 1000;
    if (!/^[1-9]\d{0,5}$/.test(value)) throw new Error(`Provide a positive number of seconds for ${name}.`);
    return Number(value) * 1000;
  };
  return {
    baseUrl: values.get('--base-url') ?? (environment.MENTAT_PUBLIC_URL?.trim() || 'http://127.0.0.1:3000'),
    email, commit, modelClass,
    output: values.get('--output') ?? null,
    importTimeoutMilliseconds: seconds('--import-timeout-seconds', 600),
    generationTimeoutMilliseconds: seconds('--generation-timeout-seconds', 1800),
  };
}

function sessionClient(baseUrl: string): MentatClient {
  let cookie = '';
  return new MentatClient({ baseUrl, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

function publicModel(configuration: ModelConfigurationRecord, verificationStatus: string): GeneratorModel {
  return {
    role: 'roadmap_generator',
    modelConfigId: configuration.modelConfigId,
    provider: configuration.provider,
    api: configuration.api,
    accessMode: configuration.accessMode,
    model: configuration.model,
    reasoningEffort: typeof configuration.parameters.reasoningEffort === 'string' ? configuration.parameters.reasoningEffort : null,
    verificationStatus,
  };
}

/** The generator configured now, and the model a given generation work recorded when it started. */
interface GeneratorModels {
  readonly active: () => Promise<GeneratorModel | null>;
  readonly ofWork: (workId: string) => Promise<GeneratorModel | null>;
}

function generatorModels(database: DatabaseConnection): GeneratorModels {
  const activeConfigurations = async () => (await listActiveModelConfigurations(database.pool)).find(({ role }) => role === 'roadmap_generator');
  return {
    active: async () => {
      const configuration = await activeConfigurations();
      return configuration ? publicModel(configuration, configuration.verificationStatus) : null;
    },
    ofWork: async (workId) => {
      const run = await database.pool.query<{ model_config_id: string | null }>('SELECT model_config_id FROM roadmap_generation_runs WHERE work_id = $1', [workId]);
      const modelConfigId = run.rows[0]?.model_config_id;
      const configuration = modelConfigId ? await getModelConfiguration(database.pool, 'roadmap_generator', modelConfigId) : null;
      if (!configuration) return null;
      const current = await activeConfigurations();
      return publicModel(configuration, current?.modelConfigId === configuration.modelConfigId ? current.verificationStatus : 'unknown');
    },
  };
}

async function readStdin(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) text += String(chunk);
  return text.replace(/\r?\n$/, '');
}

/**
 * `mentat verify-release`: the release step. It signs in as the authorized test account (password on stdin), runs the public path
 * and prints the outcome as JSON, also to `--output`. A failed run replaces any earlier result for that file, so an old success
 * is never mistaken for the verification of this commit. Exit status 0 only for a valid roadmap.
 */
export async function runVerifyReleaseCommand(args: readonly string[]): Promise<void> {
  const options = parseCommand(args);
  const incomplete: ReleaseVerificationResult = {
    schemaVersion: 1, release: { commit: options.commit, version: null }, modelClass: options.modelClass, model: null,
    outcome: 'failed', releaseVerified: false, failure: { stage: 'run', code: 'interrupted' }, roadmap: null, verifiedAt: new Date().toISOString(),
  };
  // The old result is replaced before anything can wait or fail: a process stopped while the operator types the password leaves this marker.
  if (options.output) writeFileSync(options.output, `${JSON.stringify(incomplete)}\n`);
  const password = await readStdin();
  const failed = (stage: VerificationStage, code: string): ReleaseVerificationResult => ({ ...incomplete, failure: { stage, code } });
  const client = sessionClient(options.baseUrl);
  let result: ReleaseVerificationResult;
  let database: DatabaseConnection | null = null;
  try {
    const session = await client.login({ identifier: options.email, password });
    if (!session.isTestAccount) {
      result = failed('account', 'not_test_account');
    } else {
      let models: GeneratorModels | null = null;
      let model: GeneratorModel | null = null;
      try {
        database = createDatabase();
        models = generatorModels(database);
        model = await models.active();
      } catch {
        model = null;
      }
      const ofWork = models?.ofWork;
      result = await verifyRelease(client, { ...options, model, generatorOf: ofWork ?? (() => Promise.resolve(null)) });
    }
  } catch (error) {
    result = failed('account', error instanceof MentatApiError ? error.code : 'request_failed');
  } finally {
    await database?.pool.end();
  }
  const text = `${JSON.stringify(result)}\n`;
  if (options.output) writeFileSync(options.output, text);
  process.stdout.write(text);
  if (result.outcome !== 'valid_roadmap') process.exitCode = 1;
}
