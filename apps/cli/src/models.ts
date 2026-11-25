import { randomUUID } from 'node:crypto';
import { PgBoss } from 'pg-boss';
import { Value } from '@sinclair/typebox/value';
import {
  createModelVerification,
  findActiveModelVerification,
  getActiveAdministratorAccountId,
  getModelConfiguration,
  getModelVerification,
  listActiveModelConfigurations,
  listModelVerificationRuns,
  listReferenceResults,
  listProviderAttempts,
  modelVerificationQueue,
  saveModelConfiguration,
  enqueueModelVerification,
} from '@mentat/db';
import { ModelConfigurationRequestSchema, type ModelConfigurationRequest, type ModelVerificationReceipt, type ProviderRole } from '@mentat/contract';
import { configurationVerificationView, createImmutableModelConfiguration, declaredVerificationConsumption, modelVerificationSnapshot } from '@mentat/llm';
import { instanceClock } from '../../../packages/instance/src/clock';
import { CredentialVault } from '@mentat/secrets/vault';
import { createDatabase } from '@mentat/db';

function now(): Date {
  return instanceClock().now();
}

function assertConfiguration(input: unknown): asserts input is ModelConfigurationRequest {
  if (!Value.Check(ModelConfigurationRequestSchema, input)) throw new Error('Provide valid model configuration JSON without plaintext credentials.');
  const configuration = input as ModelConfigurationRequest;
  if (configuration.provider !== 'openai-compatible' && configuration.endpointCredentialId) throw new Error('Only OpenAI-compatible models may link an endpoint credential.');
  if (configuration.accessMode === 'local' && (configuration.provider !== 'openai-compatible' || configuration.apiKeyCredentialId)) {
    throw new Error('Local configurations require an OpenAI-compatible endpoint and no API key credential.');
  }
  if (configuration.accessMode === 'api_key' && !configuration.apiKeyCredentialId) throw new Error('API-key configurations require a credential ID.');
}

function assertCredentialLink(
  credentials: readonly { credentialId: string; kind: string; provider: string }[],
  credentialId: string | null,
  kind: 'provider_api_key' | 'provider_endpoint',
  provider: string,
): void {
  if (!credentialId) return;
  const credential = credentials.find((item) => item.credentialId === credentialId);
  if (!credential || credential.kind !== kind || credential.provider !== provider) {
    throw new Error(`Credential ${credentialId} is unavailable or does not match ${provider}.`);
  }
}

async function withDatabase<T>(run: (pool: ReturnType<typeof createDatabase>['pool'], vault: CredentialVault) => Promise<T>): Promise<T> {
  const database = createDatabase();
  const vault = new CredentialVault(database.pool);
  try {
    await vault.initialize();
    return await run(database.pool, vault);
  } finally {
    await database.pool.end();
  }
}

async function listModels(): Promise<void> {
  await withDatabase(async (pool) => {
    const configurations = await listActiveModelConfigurations(pool);
    console.log(JSON.stringify(configurations.map((configuration) => ({
      role: configuration.role,
      modelConfigId: configuration.modelConfigId,
      provider: configuration.provider,
      api: configuration.api,
      accessMode: configuration.accessMode,
      model: configuration.model,
      parameters: configuration.parameters,
      verificationStatus: configuration.verificationStatus,
      ...configurationVerificationView(configuration.role as ProviderRole, configuration.verificationStatus, configuration.verificationOutcome),
      createdAt: configuration.createdAt.toISOString(),
    }))));
  });
}

async function configureModel(json: string): Promise<void> {
  const input: unknown = JSON.parse(json);
  assertConfiguration(input);
  await withDatabase(async (pool, vault) => {
    const credentials = await vault.listInstanceCredentials();
    assertCredentialLink(credentials, input.endpointCredentialId, 'provider_endpoint', input.provider);
    assertCredentialLink(credentials, input.apiKeyCredentialId, 'provider_api_key', input.provider);
    const configuration = createImmutableModelConfiguration(input);
    const savedAt = now();
    await saveModelConfiguration(pool, configuration, null, savedAt);
    console.log(JSON.stringify({ modelConfigId: configuration.modelConfigId, role: configuration.role, status: 'experimental', createdAt: savedAt.toISOString() }));
  });
}

async function verifyModel(role?: string, modelConfigId?: string): Promise<void> {
  await withDatabase(async (pool) => {
    const configurations = role
      ? [await getModelConfiguration(pool, role, modelConfigId)].filter((configuration) => configuration !== null)
      : await listActiveModelConfigurations(pool);
    if (configurations.length === 0) throw new Error(role ? 'No model configuration is linked to that role.' : 'No model configurations are linked to any role.');

    const requesterAccountId = configurations.some((configuration) => configuration.accessMode === 'subscription')
      ? await getActiveAdministratorAccountId(pool)
      : null;
    if (configurations.some((configuration) => configuration.accessMode === 'subscription') && !requesterAccountId) {
      throw new Error('An active administrator account is required to verify a ChatGPT subscription configuration.');
    }
    for (const configuration of configurations) {
      if (await findActiveModelVerification(pool, configuration.role)) {
        throw new Error(`A verification for ${configuration.role} is already queued or running.`);
      }
    }

    const acceptedAt = now();
    const receipts: ModelVerificationReceipt[] = [];
    for (const configuration of configurations) {
      const verificationId = randomUUID();
      const workId = randomUUID();
      let referenceCases: number | null;
      try {
        ({ referenceCases } = await createModelVerification(pool, {
          verificationId,
          workId,
          cycleId: randomUUID(),
          requestedByAccountId: requesterAccountId,
          projectId: null,
          projectAfterSeq: null,
          configuration,
          approvedAt: acceptedAt,
          acceptedAt,
        }));
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
          throw new Error(`A verification for ${configuration.role} is already queued or running.`);
        }
        throw error;
      }
      receipts.push({
        status: 'accepted',
        verificationId,
        workId,
        role: configuration.role as ModelVerificationReceipt['role'],
        modelConfigId: configuration.modelConfigId,
        acceptedAt: acceptedAt.toISOString(),
        declaredConsumption: declaredVerificationConsumption(configuration.role as ProviderRole, referenceCases),
      });
    }

    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is required.');
    const boss = new PgBoss({ connectionString });
    try {
      await boss.start();
      await boss.createQueue(modelVerificationQueue);
      for (const receipt of receipts) {
        await enqueueModelVerification(pool, receipt.verificationId, acceptedAt, (client) =>
          boss.send(modelVerificationQueue, { verificationId: receipt.verificationId }, {
            id: randomUUID(), retryLimit: 0, priority: -1,
            db: { executeSql: (text, values) => client.query(text, values) },
          }));
      }
    } finally {
      await boss.stop({ graceful: true, timeout: 10_000 });
    }
    console.log(JSON.stringify(role ? receipts[0] : receipts));
  });
}

async function showStatus(verificationId: string): Promise<void> {
  await withDatabase(async (pool) => {
    const verification = await getModelVerification(pool, verificationId);
    if (!verification) throw new Error('Model verification was not found.');
    console.log(JSON.stringify(modelVerificationSnapshot(verification, await listProviderAttempts(pool, verificationId), await listModelVerificationRuns(pool, verificationId),
      await listReferenceResults(pool, verificationId))));
  });
}

export async function runModelsCommand(args: readonly string[]): Promise<void> {
  const [subcommand, ...options] = args;
  if (subcommand === 'list' && options.length === 0) return listModels();
  if (subcommand === 'configure' && options.length === 2 && options[0] === '--request-json' && options[1]) return configureModel(options[1]);
  if (subcommand === 'verify' && options.length === 0) return verifyModel();
  if (subcommand === 'verify' && options.length === 1 && options[0]) return verifyModel(options[0]);
  if (subcommand === 'verify' && options.length === 3 && options[0] && options[1] === '--model-config-id' && options[2]) {
    return verifyModel(options[0], options[2]);
  }
  if (subcommand === 'status' && options.length === 2 && options[0] === '--id' && options[1]) return showStatus(options[1]);
  throw new Error('Usage: mentat models list | configure --request-json <json> | verify [role] [--model-config-id <id>] | status --id <verification-id>');
}

