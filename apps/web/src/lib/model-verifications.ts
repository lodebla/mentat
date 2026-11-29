import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import {
  ModelConfigurationRequestSchema,
  ModelVerificationRequestSchema,
  type ModelConfigurationList,
  type ModelConfigurationReceipt,
  type ModelConfigurationRequest,
  type ModelVerificationReceipt,
} from '@mentat/contract';
import {
  createModelVerification,
  findActiveModelVerification,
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
import { configurationVerificationView, createImmutableModelConfiguration, declaredVerificationConsumption, modelVerificationSnapshot } from '@mentat/llm';
import type { WebRuntime } from './runtime';

interface InstanceCredentialMetadata {
  readonly credentialId: string;
  readonly kind: 'provider_api_key' | 'provider_endpoint' | string;
  readonly provider: string;
}

export class ModelRequestError extends Error {
  constructor(
    readonly code: 'invalid_request' | 'credential_missing' | 'configuration_missing' | 'verification_active' | 'verification_missing' | 'project_missing',
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function assertCompatibleConfiguration(input: ModelConfigurationRequest): void {
  if (input.provider === 'openai-compatible' && !input.endpointCredentialId) {
    throw new ModelRequestError('invalid_request', 'An OpenAI-compatible endpoint credential is required.', 400);
  }
  if (input.provider !== 'openai-compatible' && input.endpointCredentialId) {
    throw new ModelRequestError('invalid_request', 'Only OpenAI-compatible configurations may link an endpoint credential.', 400);
  }
  if (input.accessMode === 'local' && (input.provider !== 'openai-compatible' || input.apiKeyCredentialId)) {
    throw new ModelRequestError('invalid_request', 'Local endpoints require an OpenAI-compatible endpoint and no API key credential.', 400);
  }
  if (input.accessMode === 'api_key' && !input.apiKeyCredentialId) {
    throw new ModelRequestError('invalid_request', 'An API key credential is required.', 400);
  }
  if (input.accessMode === 'local' && input.apiKeyCredentialId) {
    throw new ModelRequestError('invalid_request', 'Local endpoints cannot link an API key credential.', 400);
  }
}

function validateCredentialLink(
  credentials: readonly InstanceCredentialMetadata[],
  credentialId: string | null,
  kind: 'provider_api_key' | 'provider_endpoint',
  provider: string,
): void {
  if (!credentialId) return;
  const credential = credentials.find((candidate) => candidate.credentialId === credentialId);
  if (!credential || credential.kind !== kind || credential.provider !== provider) {
    throw new ModelRequestError('credential_missing', 'The linked provider credential is unavailable or has a different provider.', 409);
  }
}

export async function saveProviderModelConfiguration(
  runtime: WebRuntime,
  input: unknown,
  accountId: string,
): Promise<ModelConfigurationReceipt> {
  if (!Value.Check(ModelConfigurationRequestSchema, input)) {
    throw new ModelRequestError('invalid_request', 'Provide a valid model configuration without plaintext credentials.', 400);
  }
  const request = input as ModelConfigurationRequest;
  assertCompatibleConfiguration(request);
  const credentials = await runtime.vault.listInstanceCredentials();
  validateCredentialLink(credentials, request.endpointCredentialId, 'provider_endpoint', request.provider);
  validateCredentialLink(credentials, request.apiKeyCredentialId, 'provider_api_key', request.provider);

  const configuration = createImmutableModelConfiguration(request);
  const createdAt = runtime.clock.now();
  await saveModelConfiguration(runtime.database.pool, configuration, accountId, createdAt);
  return {
    modelConfigId: configuration.modelConfigId,
    role: configuration.role,
    status: 'experimental',
    createdAt: createdAt.toISOString(),
  };
}

export async function listProviderModelConfigurations(runtime: WebRuntime): Promise<ModelConfigurationList> {
  return (await listActiveModelConfigurations(runtime.database.pool)).map((configuration) => ({
    role: configuration.role as ModelConfigurationList[number]['role'],
    modelConfigId: configuration.modelConfigId,
    provider: configuration.provider as ModelConfigurationList[number]['provider'],
    api: configuration.api as ModelConfigurationList[number]['api'],
    accessMode: configuration.accessMode,
    model: configuration.model,
    parameters: configuration.parameters as ModelConfigurationList[number]['parameters'],
    verificationStatus: configuration.verificationStatus as ModelConfigurationList[number]['verificationStatus'],
    ...configurationVerificationView(configuration.role as ModelConfigurationList[number]['role'], configuration.verificationStatus, configuration.verificationOutcome),
    createdAt: configuration.createdAt.toISOString(),
  }));
}

export async function approveProviderModelVerification(
  runtime: WebRuntime,
  input: unknown,
  accountId: string,
): Promise<ModelVerificationReceipt> {
  if (!Value.Check(ModelVerificationRequestSchema, input)) {
    throw new ModelRequestError('invalid_request', 'Approval must explicitly name a role and approved=true.', 400);
  }
  const request = input as { readonly role: string; readonly approved: true; readonly modelConfigId?: string; readonly projectId?: string };
  const configuration = await getModelConfiguration(runtime.database.pool, request.role, request.modelConfigId);
  if (!configuration) throw new ModelRequestError('configuration_missing', 'No model configuration is linked to that role.', 404);
  if (await findActiveModelVerification(runtime.database.pool, request.role)) {
    throw new ModelRequestError('verification_active', 'A verification for this role is already queued or running.', 409);
  }

  let projectAfterSeq: number | null = null;
  if (request.projectId) {
    const project = await runtime.database.pool.query<{ after_seq: number }>(
      `SELECT COALESCE(max(e.seq), 0)::int AS after_seq
       FROM projects p LEFT JOIN project_events e ON e.project_id = p.id
       WHERE p.id = $1 AND p.account_id = $2
       GROUP BY p.id`,
      [request.projectId, accountId],
    );
    if (!project.rows[0]) throw new ModelRequestError('project_missing', 'Project not found.', 404);
    projectAfterSeq = project.rows[0].after_seq;
  }

  const now = runtime.clock.now();
  const verificationId = randomUUID();
  const workId = randomUUID();
  const cycleId = randomUUID();
  let referenceCases: number | null;
  try {
    ({ referenceCases } = await createModelVerification(runtime.database.pool, {
      verificationId,
      workId,
      cycleId,
      requestedByAccountId: accountId,
      projectId: request.projectId ?? null,
      projectAfterSeq,
      configuration,
      approvedAt: now,
      acceptedAt: now,
    }));
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
      throw new ModelRequestError('verification_active', 'A verification for this role is already queued or running.', 409);
    }
    if (error && typeof error === 'object' && 'code' in error && error.code === '23503' && request.projectId) {
      throw new ModelRequestError('project_missing', 'Project not found.', 404);
    }
    throw error;
  }
  try {
    await runtime.boss.createQueue(modelVerificationQueue);
    await enqueueModelVerification(runtime.database.pool, verificationId, now, (client) =>
      runtime.boss.send(modelVerificationQueue, { verificationId }, {
        id: randomUUID(), retryLimit: 0, priority: -1,
        db: { executeSql: (text, values) => client.query(text, values) },
      }));
  } catch (error) {
    console.error('Provider verification accepted for durable dispatch:', error);
  }
  return {
    status: 'accepted',
    verificationId,
    workId,
    role: request.role as ModelVerificationReceipt['role'],
    modelConfigId: configuration.modelConfigId,
    ...(request.projectId ? { projectId: request.projectId } : {}),
    acceptedAt: now.toISOString(),
    declaredConsumption: declaredVerificationConsumption(request.role as ModelVerificationReceipt['role'], referenceCases),
  };
}

export async function getProviderModelVerification(runtime: WebRuntime, verificationId: string) {
  const verification = await getModelVerification(runtime.database.pool, verificationId);
  if (!verification) throw new ModelRequestError('verification_missing', 'Model verification was not found.', 404);
  const attempts = await listProviderAttempts(runtime.database.pool, verificationId);
  return modelVerificationSnapshot(verification, attempts, await listModelVerificationRuns(runtime.database.pool, verificationId),
    await listReferenceResults(runtime.database.pool, verificationId));
}
