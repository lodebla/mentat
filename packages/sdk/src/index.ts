import { Value } from '@sinclair/typebox/value';
import { Type, type Static, type TSchema } from '@sinclair/typebox';
import {
  NotebookSchema,
  NotebookDocumentSchema,
  NotebookLessonRequestSchema, NotebookLessonSchema, type NotebookLessonRequest, type NotebookLesson,
  UpdateNotebookRequestSchema,
  CodeExerciseSchema,
  SaveCodeWorkspaceRequestSchema,
  StudyCoachSchema, SetStudyCoachRequestSchema, WaitingPracticeRequestSchema, WaitingPracticeSchema,
  type StudyCoachView, type SetStudyCoachRequest, type WaitingPractice, type WaitingPracticeRequest,
  ArtifactLibraryViewSchema, ChangeArtifactLibraryRequestSchema, type ArtifactLibraryView, type ChangeArtifactLibraryRequest,
  MarketplaceSchema, PathSelectionSchema, PathCardSchema, PathCopySchema, PathReleaseSchema, PathMaterialsSchema, PathPreviewSchema,
  PublishPathRequestSchema, DecidePathRequestSchema, AdoptPathRequestSchema, FollowPathRequestSchema,
  type Marketplace, type PathSelection, type PathCard, type PathCopy, type PathRelease, type PathMaterials, type PathPreview,
  type PublishPathRequest, type DecidePathRequest, type AdoptPathRequest, type FollowPathRequest,
  type Notebook,
  type NotebookDocument,
  type UpdateNotebookRequest,
  type CodingPlan,
  type CodeWorkspace,
  type SaveCodeWorkspaceRequest,
  InstanceCapabilitiesSchema,
  AccountDeletionCancelledSchema,
  AccountDeletionReceiptSchema,
  type AccountDeletionReceipt,
  AccountDeletionStatusSchema,
  type AccountDeletionStatus,
  CancelAccountDeletionSchema,
  type CancelAccountDeletion,
  RequestAccountDeletionSchema,
  type RequestAccountDeletion,
  DataExportReceiptSchema,
  type DataExportReceipt,
  DataExportViewSchema,
  type DataExportView,
  AccountNotificationSchema,
  type AccountNotification,
  RequestDataExportSchema,
  type RequestDataExport,
  type InstanceCapabilities,
  AdminDiagnosticsSchema,
  type AdminDiagnostics,
  AccountTimeZoneSchema,
  type AccountTimeZone,
  SetAccountTimeZoneRequestSchema,
  type SetAccountTimeZoneRequest,
  ReminderPreferencesReceiptSchema,
  type ReminderPreferencesReceipt,
  ReminderPreferencesViewSchema,
  type ReminderPreferencesView,
  SetReminderPreferencesRequestSchema,
  type SetReminderPreferencesRequest,
  ReturnPlanViewSchema,
  type ReturnPlanView,
  SaveReturnPlanRequestSchema,
  type SaveReturnPlanRequest,
  DeclineReturnPlanRequestSchema,
  type DeclineReturnPlanRequest,
  ReturnPlanReceiptSchema,
  type ReturnPlanReceipt,
  PresentReturnPlanRequestSchema,
  type PresentReturnPlanRequest,
  ReturnPlanPresentationReceiptSchema,
  type ReturnPlanPresentationReceipt,
  PushConfigurationSchema,
  type PushConfiguration,
  PushSubscriptionReceiptSchema,
  type PushSubscriptionReceipt,
  SetPushSubscriptionRequestSchema,
  type SetPushSubscriptionRequest,
  StudyActivityViewSchema,
  type StudyActivityView,
  AcceptedReceiptSchema,
  ArchiveProjectRequestSchema,
  ClientOutdatedEventSchema,
  ClosedEventSchema,
  CommandErrorSchema,
  AccountSecuritySchema,
  CredentialMessageSchema,
  CredentialMetadataListSchema,
  CredentialMetadataSchema,
  CredentialVaultStatusSchema,
  OperationalStatusSchema,
  GitCredentialRequestSchema,
  InstanceCredentialRequestSchema,
  ChatGPTOAuthCallbackRequestSchema,
  ChatGPTOAuthLoginSnapshotSchema,
  ChatGPTOAuthLoginStartedSchema,
  RecoverSecretsRequestSchema,
  CreateProjectRequestSchema,
  ConfirmPerformancesRequestSchema,
  ProposePerformancesRequestSchema,
  GenerateRoadmapRequestSchema,
  RequestRoadmapPatchSchema,
  ConfirmRoadmapPatchSchema,
  PrepareExerciseRequestSchema,
  AdministerExerciseRequestSchema,
  ChoosePretestRequestSchema,
  StopPretestRequestSchema,
  RequestTestOutRequestSchema,
  ApproveRoadmapRequestSchema,
  SetSearchExclusionRequestSchema,
  SetWebSearchRequestSchema,
  ApplyRepositoryExclusionsRequestSchema,
  ImportRepositoryRequestSchema,
  UpdateRepositoryRequestSchema,
  FollowInstalledVersionRequestSchema,
  RefreshArtifactDataRequestSchema,
  ArtifactVersionSchema,
  CreateLearnMentatProjectRequestSchema,
  LearnMentatStatusSchema,
  LocalRepositoryListSchema,
  RepositoryFileSchema,
  RepositoryImportReportViewSchema,
  EventHistoryPageSchema,
  PageCursorSchema,
  PageSizeSchema,
  ProjectEventSchema,
  ProjectEventTypeValues,
  ProjectListSchema,
  ActivateSessionRequestSchema,
  NextNodeRequestSchema,
  EndSessionRequestSchema,
  SendPreparationMessageRequestSchema,
  SendTutorMessageRequestSchema,
  RephraseTutorEntryRequestSchema,
  RevealExampleRequestSchema,
  OpenTutorRequestSchema,
  RetryTutorRequestSchema,
  StopTutorRequestSchema,
  StopTutorReceiptSchema,
  RecordArtifactInteractionRequestSchema,
  RecordArtifactInteractionReceiptSchema,
  type RecordArtifactInteractionRequest,
  type RefreshArtifactDataRequest,
  type ArtifactVersion,
  type RecordArtifactInteractionReceipt,
  type StopTutorRequest,
  type StopTutorReceipt,
  ProjectSnapshotSchema,
  SaveTelemetryPreferencesRequestSchema,
  ProvisionalProjectEventSchema,
  ResyncEventSchema,
  SessionSchema,
  AdminAccountSchema,
  AdminAccountsSchema,
  TesterViewStateSchema,
  RoadmapProgressSchema,
  type RoadmapProgress,
  AuthMessageSchema,
  BootstrapResponseSchema,
  PublicAuthConfigurationSchema,
  ModelConfigurationListSchema,
  ModelCatalogSchema,
  PluginProviderListSchema,
  ModelConfigurationReceiptSchema,
  ModelVerificationReceiptSchema,
  ModelVerificationSnapshotSchema,
  TelemetryPreferencesSchema,
  type FollowInstalledVersionRequest,
  TelemetrySentViewSchema,
  RequestTelemetryDeletionRequestSchema,
  TelemetryDeletionReceiptSchema,
  type TelemetrySentView,
  type RequestTelemetryDeletionRequest,
  type TelemetryDeletionReceipt,
  type ImportRepositoryRequest,
  type UpdateRepositoryRequest,
  type CreateLearnMentatProjectRequest,
  type LearnMentatStatus,
  type RepositoryFile,
  type RepositoryImportReportView,
  PersonalProviderStatusSchema,
  ProviderSharingSchema,
  ProviderDisclosureListSchema,
  AcknowledgeProviderDisclosureRequestSchema,
  ProjectArchiveResponseSchema,
  ProjectArchiveImpactSchema,
  type CommandError,
  type ArchiveProjectRequest,
  type AdminAccountUpdateRequest,
  type PersonalProviderStatus,
  type ProviderSharing,
  type AccountSecurity,
  type ProviderDisclosure,
  type AcknowledgeProviderDisclosureRequest,
  type CredentialMetadata,
  type CredentialVaultStatus,
  type OperationalStatus,
  type GitCredentialRequest,
  type InstanceCredentialRequest,
  type ChatGPTOAuthCallbackRequest,
  type ChatGPTOAuthLoginSnapshot,
  type ChatGPTOAuthLoginStarted,
  type RecoverSecretsRequest,
  type ChangePasswordRequest,
  type AcceptedReceipt,
  type BootstrapRequest,
  type CreateProjectRequest,
  type ConfirmPerformancesRequest,
  type ProposePerformancesRequest,
  type GenerateRoadmapRequest,
  type RequestRoadmapPatch,
  type ConfirmRoadmapPatch,
  type PrepareExerciseRequest,
  type AdministerExerciseRequest,
  type ChoosePretestRequest,
  type StopPretestRequest,
  type RequestTestOutRequest,
  type ApproveRoadmapRequest,
  type SetSearchExclusionRequest,
  type SetWebSearchRequest,
  type ApplyRepositoryExclusionsRequest,
  type ActivateSessionRequest,
  type NextNodeRequest,
  type EndSessionRequest,
  type SendPreparationMessageRequest,
  type SendTutorMessageRequest,
  type OpenTutorRequest,
  type RetryTutorRequest,
  type RephraseTutorEntryRequest,
  type RevealExampleRequest,
  type LoginRequest,
  type ProjectEvent,
  type ProjectSnapshot,
  type ProjectSummary,
  type Session,
  type AdminAccount,
  type SetTesterViewStateRequest,
  type TesterEloCalibrationView,
  type TesterPoolDiagnosticsView,
  type TesterOperationsView,
  type TutorTrace,
  type ProviderSimulationReceipt,
  type ArmedProviderSimulations,
  type AdvanceTestClockRequest,
  type ResetTestProjectRequest,
  type TestClock,
  type TestSpend,
  type TestClockReceipt,
  type TestProjectResetReceipt,
  type SimulateProviderOutcomeRequest,
  type TesterReviewerCalibrationView,
  type TesterMemoryView,
  type TesterEloView,
  type TesterSelection,
  type TesterSelectionsView,
  type TesterPreparationsView,
  type TesterViewState,
  type AuthMessage,
  type BootstrapResponse,
  type CreateAccountRequest,
  type EmailAddressRequest,
  type EmailTokenRequest,
  type EventHistoryPage,
  type ClosedEvent,
  type ClientOutdatedEvent,
  type ProjectArchiveResponse,
  type ProjectArchiveImpact,
  type ManagedRegistrationRequest,
  type ModelConfigurationList,
  type ModelCatalog,
  type PluginProviderChoice,
  type ModelConfigurationReceipt,
  type ModelConfigurationRequest,
  type ModelVerificationReceipt,
  type ModelVerificationRequest,
  type ModelVerificationSnapshot,
  type PasswordResetRequest,
  type SaveTelemetryPreferencesRequest,
  type TelemetryPreferences,
  type PublicAuthConfiguration,
  type ProvisionalProjectEvent,
  type ResyncEvent,
} from '@mentat/contract';
import {
  AskExerciseClarificationRequestSchema,
  CloseExerciseDifficultyRequestSchema,
  CommandReceiptSchema,
  ContestEvaluationRequestSchema,
  RetryContestationReplyRequestSchema,
  CompletedReceiptSchema,
  ConversationSchema,
  ExerciseViewSchema,
  TesterEloCalibrationViewSchema,
  TesterPoolDiagnosticsViewSchema,
  TesterOperationsViewSchema,
  TutorTraceSchema,
  ProviderSimulationReceiptSchema,
  ArmedProviderSimulationsSchema,
  SimulateProviderOutcomeRequestSchema,
  AdvanceTestClockRequestSchema,
  ResetTestProjectRequestSchema,
  TestClockSchema,
  TestSpendSchema,
  TestClockReceiptSchema,
  TestProjectResetReceiptSchema,
  TesterReviewerCalibrationViewSchema,
  TesterMemoryViewSchema,
  TesterEloViewSchema,
  TesterSelectionSchema,
  TesterSelectionsViewSchema,
  TesterPreparationsViewSchema,
  ReserveReviewBudgetRequestSchema,
  LearnerCommandReceiptSchema,
  NextReviewRequestSchema,
  ReviewPlanViewSchema,
  ReviewOfferReceiptSchema,
  StartQuickReviewRequestSchema,
  ContinueReviewRequestSchema,
  SetReviewDurationRequestSchema,
  StartReviewRequestSchema,
  type LearnerCommandReceipt,
  type NextReviewRequest,
  type ReviewPlanView,
  type ReviewOfferReceipt,
  type StartQuickReviewRequest,
  type ContinueReviewRequest,
  type SetReviewDurationRequest,
  type StartReviewRequest,
  RetryExerciseEvaluationRequestSchema,
  ArchiveAttachmentRequestSchema,
  AttachmentArchiveImpactSchema,
  RetireExerciseItemRequestSchema,
  RestoreAttachmentRequestSchema,
  RetryItemReplacementRequestSchema,
  SubmitExerciseAnswerRequestSchema,
  type AskExerciseClarificationRequest,
  type CloseExerciseDifficultyRequest,
  type CommandReceipt,
  type CompletedReceipt,
  type ContestEvaluationRequest,
  type RetryContestationReplyRequest,
  type Conversation,
  type ExerciseView,
  type ReserveReviewBudgetRequest,
  type RetryExerciseEvaluationRequest,
  type ArchiveAttachmentRequest,
  type AttachmentArchiveImpact,
  type RetireExerciseItemRequest,
  type RestoreAttachmentRequest,
  type RetryItemReplacementRequest,
  type SubmitExerciseAnswerRequest,
  AdminTelemetryDeletionsSchema,
  OpeningPrerequisitesReadingSchema,
  PersonalDashboardViewSchema,
  PersonalProgressReadingSchema,
  ProgressComparisonSchema,
  ProjectCostsSchema,
  type AdminTelemetryDeletion,
  type OpeningPrerequisitesReading,
  type PersonalDashboardView,
  type PersonalProgressReading,
  type ProgressComparison,
  type ProjectCosts,
} from '@mentat/contract';
import { v7 as uuidv7 } from 'uuid';

const PerformanceReceiptSchema = Type.Union([CompletedReceiptSchema, AcceptedReceiptSchema]);

export class MentatApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details: CommandError | null,
  ) {
    super(message);
    this.name = 'MentatApiError';
  }
}

export interface MentatClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
}

export interface ProjectSubscriptionHandlers {
  readonly onFact: (event: ProjectEvent) => void;
  readonly onProvisional: (event: ProvisionalProjectEvent) => void;
  readonly onResync: (event: ResyncEvent) => void;
  readonly onClientOutdated: (event: ClientOutdatedEvent) => void;
  readonly onClosed: (event: ClosedEvent) => void;
  readonly onError?: (error: Event) => void;
}

/** `project_resync` of the account stream: that project's cursor is no longer valid; the other projects go on. */
export const ProjectResyncEventSchema = Type.Object(
  { projectId: Type.String({ minLength: 1 }), resync: ResyncEventSchema },
  { additionalProperties: false },
);

export interface ProjectsSubscriptionHandlers {
  readonly onFact: (event: ProjectEvent) => void;
  readonly onProvisional: (event: ProvisionalProjectEvent) => void;
  /** The project is no longer followed: read its snapshot and follow it again. */
  readonly onResync: (projectId: string, event: ResyncEvent) => void;
  /** The stream ended for every project. */
  readonly onClientOutdated: (event: ClientOutdatedEvent) => void;
  /** The stream ended for every project: the account is closing. A server shutdown is not reported here: the stream opens again by itself. */
  readonly onClosed: (event: ClosedEvent) => void;
  /**
   * The stream is reconnecting; `projectIds` are the projects it carries. The browser retries a dropped connection by itself; a server
   * shutdown, or a connection the browser gave up on, is opened again by the subscription from the last fact of each project.
   */
  readonly onError?: (projectIds: readonly string[], error: Event) => void;
}

/**
 * Projects one account stream follows at most. The URL and `Last-Event-ID` carry one cursor per project (about 55 bytes each), so the
 * cap keeps both under 4 KB, well inside the header limits of nginx (8 KB) and Node (16 KB). Declared degradation: beyond it the
 * projects followed earliest leave the stream, and their page updates them when it is reloaded (or the tab becomes visible again).
 */
export const maxFollowedProjects = 50;

/** The first wait before the account stream opens again (the server's `retry`), doubled after each refusal up to the last one. */
const firstStreamRetryMs = 3_000;
const lastStreamRetryMs = 30_000;

export interface ProjectsSubscription {
  /**
   * Follows the project from `after`; the stream reopens once for the calls made in the same task. A followed project is left as is.
   * With `maxFollowedProjects` already followed, the one followed earliest leaves the stream.
   */
  follow(projectId: string, after: number): void;
  /** Stops delivering the project; the stream drops it at its next reopening. */
  unfollow(projectId: string): void;
  following(projectId: string): boolean;
  close(): void;
}

/**
 * I20: one command sent by any client of this page and its receipt, for the tester's event log. Only identifiers and codes leave the
 * request: never its body, which may hold the learner's text.
 */
export type CommandExchange =
  | { readonly phase: 'sent'; readonly command: string; readonly commandId: string; readonly projectId: string | null }
  | {
    readonly phase: 'received'; readonly command: string; readonly commandId: string; readonly projectId: string | null;
    readonly status: number; readonly code: string | null; readonly workId: string | null; readonly seq: number | null;
  };

const commandObservers = new Set<(exchange: CommandExchange) => void>();

/** Observes the commands every `MentatClient` of this JavaScript realm sends; returns the function that stops observing. */
export function observeCommands(observer: (exchange: CommandExchange) => void): () => void {
  commandObservers.add(observer);
  return () => { commandObservers.delete(observer); };
}

const archiveObservers = new Set<(projectId: string) => void>();

/** A command by any client on this page established that its project is archived, even if the stream missed it. */
export function observeProjectArchiveConflicts(observer: (projectId: string) => void): () => void {
  archiveObservers.add(observer);
  return () => { archiveObservers.delete(observer); };
}

const COMMAND_PATH = /^\/api\/(?:projects\/([^/]+)\/)?commands\/([a-z_]+)$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** The command a request sends, if it is one with a command id: the id only is read from the body. */
function commandOf(path: string, init: RequestInit): { command: string; commandId: string; projectId: string | null } | null {
  if (commandObservers.size === 0 || init.method !== 'POST' || typeof init.body !== 'string') return null;
  const match = COMMAND_PATH.exec(path);
  if (!match) return null;
  let body: unknown;
  try {
    body = JSON.parse(init.body);
  } catch {
    return null;
  }
  const commandId = receiptField(body, 'commandId');
  if (typeof commandId !== 'string' || !UUID.test(commandId)) return null;
  const projectId = match[1] ? decodeURIComponent(match[1]) : null;
  return { command: match[2]!, commandId, projectId: projectId && UUID.test(projectId) ? projectId : null };
}

function receiptField(payload: unknown, field: string): unknown {
  return typeof payload === 'object' && payload !== null && field in payload ? (payload as Record<string, unknown>)[field] : undefined;
}

export class MentatClient {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(options: MentatClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
    this.fetcher = (options.fetch ?? globalThis.fetch).bind(globalThis);
  }

  async bootstrap(input: BootstrapRequest): Promise<BootstrapResponse> {
    return this.request('/api/auth/bootstrap', { method: 'POST', body: JSON.stringify(input) }, BootstrapResponseSchema);
  }

  async login(input: LoginRequest): Promise<Session> {
    return this.request('/api/auth/login', { method: 'POST', body: JSON.stringify(input) }, SessionSchema);
  }

  async getAuthConfiguration(): Promise<PublicAuthConfiguration> {
    return this.request('/api/auth/config', { method: 'GET' }, PublicAuthConfigurationSchema);
  }

  async register(input: ManagedRegistrationRequest): Promise<AuthMessage> {
    return this.request('/api/auth/register', { method: 'POST', body: JSON.stringify(input) }, AuthMessageSchema);
  }

  async createAccount(input: CreateAccountRequest): Promise<AdminAccount> {
    return this.request('/api/admin/accounts', { method: 'POST', body: JSON.stringify(input) }, AdminAccountSchema);
  }

  async listAccounts(): Promise<readonly AdminAccount[]> {
    return this.request('/api/admin/accounts', { method: 'GET' }, AdminAccountsSchema);
  }
  async getCapabilities(): Promise<InstanceCapabilities> {
    return this.request('/api/admin/capabilities', { method: 'GET' }, InstanceCapabilitiesSchema);
  }
  /** F25: the aggregated operational status of the instance (administrator only). */
  async getOperationalStatus(): Promise<OperationalStatus> {
    return this.request('/api/admin/status', { method: 'GET' }, OperationalStatusSchema);
  }


  async listModelConfigurations(): Promise<ModelConfigurationList> {
    return this.request('/api/models/configurations', { method: 'GET' }, ModelConfigurationListSchema);
  }

  /** The models offered per provider and access mode by the admin model picker (OpenAI-compatible endpoints have none). */
  async getModelCatalog(): Promise<ModelCatalog> {
    return this.request('/api/models/catalog', { method: 'GET' }, ModelCatalogSchema);
  }

  async getPluginProviders(): Promise<PluginProviderChoice[]> {
    return this.request('/api/models/plugin-providers', { method: 'GET' }, PluginProviderListSchema);
  }

  async configureModel(input: ModelConfigurationRequest): Promise<ModelConfigurationReceipt> {
    return this.request('/api/models/configurations', { method: 'POST', body: JSON.stringify(input) }, ModelConfigurationReceiptSchema);
  }

  async verifyModel(input: ModelVerificationRequest): Promise<ModelVerificationReceipt> {
    return this.request('/api/models/verify', { method: 'POST', body: JSON.stringify(input) }, ModelVerificationReceiptSchema);
  }

  async getModelVerification(verificationId: string): Promise<ModelVerificationSnapshot> {
    return this.request(
      `/api/models/verify/${encodeURIComponent(verificationId)}`,
      { method: 'GET' },
      ModelVerificationSnapshotSchema,
    );
  }

  async updateAccount(accountId: string, input: AdminAccountUpdateRequest): Promise<AdminAccount> {
    return this.request(`/api/admin/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }, AdminAccountSchema);
  }

  async getTesterView(): Promise<TesterViewState> {
    return this.request('/api/account/tester-view', { method: 'GET' }, TesterViewStateSchema);
  }

  async setTesterView(input: SetTesterViewStateRequest): Promise<TesterViewState> {
    return this.request('/api/account/tester-view', {
      method: 'PATCH',
      body: JSON.stringify(input),
    }, TesterViewStateSchema);
  }

  async getAccountSecurity(): Promise<AccountSecurity> {
    return this.request('/api/account/security', { method: 'GET' }, AccountSecuritySchema);
  }

  async changePassword(input: ChangePasswordRequest): Promise<AuthMessage> {
    return this.request('/api/account/password', { method: 'POST', body: JSON.stringify(input) }, AuthMessageSchema);
  }

  async revokeSession(sessionId: string): Promise<AuthMessage> {
    return this.request(`/api/account/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }, AuthMessageSchema);
  }

  async revokeAllSessions(): Promise<AuthMessage> {
    return this.request('/api/account/sessions', { method: 'DELETE' }, AuthMessageSchema);
  }

  async getInstanceCredentials(): Promise<readonly CredentialMetadata[]> {
    return this.request('/api/admin/credentials', { method: 'GET' }, CredentialMetadataListSchema);
  }

  async saveInstanceCredential(input: InstanceCredentialRequest): Promise<CredentialMetadata> {
    if (!Value.Check(InstanceCredentialRequestSchema, input)) throw new TypeError('Invalid instance credential.');
    return this.request('/api/admin/credentials', { method: 'PUT', body: JSON.stringify(input) }, CredentialMetadataSchema);
  }

  async removeInstanceCredential(credentialId: string): Promise<AuthMessage> {
    return this.request(`/api/admin/credentials/${encodeURIComponent(credentialId)}`, { method: 'DELETE' }, CredentialMessageSchema);
  }

  async getPersonalCredentials(): Promise<readonly CredentialMetadata[]> {
    return this.request('/api/account/credentials', { method: 'GET' }, CredentialMetadataListSchema);
  }

  async getPersonalProviderStatus(): Promise<PersonalProviderStatus> {
    return this.request('/api/account/provider-status', { method: 'GET' }, PersonalProviderStatusSchema);
  }

  /** SHARE: whether the administrator's personal provider link also serves the accounts that have not linked their own. */
  async getProviderSharing(): Promise<ProviderSharing> {
    return this.request('/api/admin/provider-sharing', { method: 'GET' }, ProviderSharingSchema);
  }

  async setProviderSharing(input: ProviderSharing): Promise<ProviderSharing> {
    return this.request('/api/admin/provider-sharing', { method: 'PUT', body: JSON.stringify(input) }, ProviderSharingSchema);
  }

  async getProviderDisclosures(): Promise<readonly ProviderDisclosure[]> {
    return this.request('/api/account/provider-disclosures', { method: 'GET' }, ProviderDisclosureListSchema);
  }

  async acknowledgeProviderDisclosure(input: AcknowledgeProviderDisclosureRequest): Promise<AuthMessage> {
    if (!Value.Check(AcknowledgeProviderDisclosureRequestSchema, input)) {
      throw new TypeError('Invalid provider information acknowledgement.');
    }
    return this.request('/api/account/provider-disclosures', {
      method: 'PUT',
      body: JSON.stringify(input),
    }, AuthMessageSchema);
  }

  async beginChatGPTOAuthLogin(): Promise<ChatGPTOAuthLoginStarted> {
    return this.request('/api/account/chatgpt-oauth', { method: 'POST' }, ChatGPTOAuthLoginStartedSchema);
  }

  async submitChatGPTOAuthCallback(loginId: string, callbackUrl: string): Promise<AuthMessage> {
    const input: ChatGPTOAuthCallbackRequest = { callbackUrl };
    if (!Value.Check(ChatGPTOAuthCallbackRequestSchema, input)) throw new TypeError('Invalid ChatGPT OAuth callback URL.');
    return this.request(
      `/api/account/chatgpt-oauth/${encodeURIComponent(loginId)}`,
      { method: 'POST', body: JSON.stringify(input) },
      CredentialMessageSchema,
    );
  }

  async getChatGPTOAuthLogin(loginId: string): Promise<ChatGPTOAuthLoginSnapshot> {
    return this.request(
      `/api/account/chatgpt-oauth/${encodeURIComponent(loginId)}`,
      { method: 'GET' },
      ChatGPTOAuthLoginSnapshotSchema,
    );
  }

  async cancelChatGPTOAuthLogin(loginId: string): Promise<AuthMessage> {
    return this.request(
      `/api/account/chatgpt-oauth/${encodeURIComponent(loginId)}`,
      { method: 'DELETE' },
      CredentialMessageSchema,
    );
  }

  async disconnectPersonalCredential(credentialId: string): Promise<AuthMessage> {
    return this.request(`/api/account/credentials/${encodeURIComponent(credentialId)}`, { method: 'DELETE' }, CredentialMessageSchema);
  }

  async getGitCredentials(): Promise<readonly CredentialMetadata[]> {
    return this.request('/api/account/git-credentials', { method: 'GET' }, CredentialMetadataListSchema);
  }

  async saveGitCredential(input: GitCredentialRequest): Promise<CredentialMetadata> {
    if (!Value.Check(GitCredentialRequestSchema, input)) throw new TypeError('Invalid Git credential.');
    return this.request('/api/account/git-credentials', { method: 'PUT', body: JSON.stringify(input) }, CredentialMetadataSchema);
  }

  async disconnectGitCredential(sourceId: string): Promise<AuthMessage> {
    return this.request(`/api/account/git-credentials/${encodeURIComponent(sourceId)}`, { method: 'DELETE' }, CredentialMessageSchema);
  }

  async getCredentialVaultStatus(): Promise<CredentialVaultStatus> {
    return this.request('/api/admin/secrets', { method: 'GET' }, CredentialVaultStatusSchema);
  }

  async rotateCredentialKey(): Promise<CredentialVaultStatus> {
    return this.request('/api/admin/secrets/rotate', { method: 'POST' }, CredentialVaultStatusSchema);
  }

  async recoverCredentialKey(input: RecoverSecretsRequest): Promise<CredentialVaultStatus> {
    if (!Value.Check(RecoverSecretsRequestSchema, input)) throw new TypeError('Invalid master-key recovery request.');
    return this.request('/api/admin/secrets/recover', { method: 'POST', body: JSON.stringify(input) }, CredentialVaultStatusSchema);
  }

  async requestEmailVerification(input: EmailAddressRequest): Promise<AuthMessage> {
    return this.request('/api/auth/verification-requests', { method: 'POST', body: JSON.stringify(input) }, AuthMessageSchema);
  }

  async verifyEmail(input: EmailTokenRequest): Promise<AuthMessage> {
    return this.request('/api/auth/verify-email', { method: 'POST', body: JSON.stringify(input) }, AuthMessageSchema);
  }

  async requestPasswordReset(input: EmailAddressRequest): Promise<AuthMessage> {
    return this.request('/api/auth/password-reset-requests', { method: 'POST', body: JSON.stringify(input) }, AuthMessageSchema);
  }

  async resetPassword(input: PasswordResetRequest): Promise<AuthMessage> {
    return this.request('/api/auth/password-resets', { method: 'POST', body: JSON.stringify(input) }, AuthMessageSchema);
  }

  async getSession(): Promise<Session> {
    return this.request('/api/auth/session', { method: 'GET' }, SessionSchema);
  }
  async getTelemetryPreferences(): Promise<TelemetryPreferences> {
    return this.request('/api/telemetry/preferences', { method: 'GET' }, TelemetryPreferencesSchema);
  }

  async saveTelemetryPreferences(input: SaveTelemetryPreferencesRequest): Promise<TelemetryPreferences> {
    if (!Value.Check(SaveTelemetryPreferencesRequestSchema, input)) {
      throw new TypeError('Invalid telemetry preference decision.');
    }
    return this.request(
      '/api/telemetry/preferences',
      { method: 'PUT', body: JSON.stringify(input) },
      TelemetryPreferencesSchema,
    );
  }

  /** I16 «Dati inviati»: what was sent, prepared or never sent, and the deletion requests with their actual state. */
  async getTelemetrySent(): Promise<TelemetrySentView> {
    return this.request('/api/telemetry/sent', { method: 'GET' }, TelemetrySentViewSchema);
  }

  /** I16: asks the removal of the telemetry copies of the account, once per commandId; the originals of the product stay. */
  async requestTelemetryDeletion(input: RequestTelemetryDeletionRequest): Promise<TelemetryDeletionReceipt> {
    if (!Value.Check(RequestTelemetryDeletionRequestSchema, input)) throw new TypeError('Invalid telemetry deletion command.');
    return this.request('/api/commands/request_telemetry_deletion', { method: 'POST', body: JSON.stringify(input) }, TelemetryDeletionReceiptSchema);
  }


  async createProject(input: CreateProjectRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(CreateProjectRequestSchema, input)) {
      throw new TypeError('Invalid create-project command.');
    }
    return this.request('/api/projects', { method: 'POST', body: JSON.stringify(input) }, AcceptedReceiptSchema);
  }

  /** Completed before roadmap approval; after it, the change is accepted as a roadmap patch proposal (`workId`). */
  async confirmPerformances(projectId: string, input: ConfirmPerformancesRequest): Promise<CompletedReceipt | AcceptedReceipt> {
    if (!Value.Check(ConfirmPerformancesRequestSchema, input)) throw new TypeError('Invalid performance selection.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/confirm_performances`,
      { method: 'POST', body: JSON.stringify(input) }, PerformanceReceiptSchema);
  }

  async proposePerformances(projectId: string, input: ProposePerformancesRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(ProposePerformancesRequestSchema, input)) throw new TypeError('Invalid diagnostic context.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/propose_performances`,
      { method: 'POST', body: JSON.stringify(input) }, AcceptedReceiptSchema);
  }

  async generateRoadmap(projectId: string, input: GenerateRoadmapRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(GenerateRoadmapRequestSchema, input)) throw new TypeError('Invalid roadmap generation command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/generate_roadmap`,
      { method: 'POST', body: JSON.stringify(input) }, AcceptedReceiptSchema);
  }

  /** How far the roadmap generation in progress has come: read by the page that waits for it. */
  async getRoadmapProgress(projectId: string): Promise<RoadmapProgress> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/roadmap-progress`, { method: 'GET' }, RoadmapProgressSchema);
  }

  async requestRoadmapPatch(projectId: string, input: RequestRoadmapPatch): Promise<AcceptedReceipt> {
    if (!Value.Check(RequestRoadmapPatchSchema, input)) throw new TypeError('Invalid roadmap patch request.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/request_roadmap_patch`,
      { method: 'POST', body: JSON.stringify(input) }, AcceptedReceiptSchema);
  }

  async confirmRoadmapPatch(projectId: string, input: ConfirmRoadmapPatch): Promise<CompletedReceipt> {
    if (!Value.Check(ConfirmRoadmapPatchSchema, input)) throw new TypeError('Invalid roadmap patch confirmation.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/confirm_roadmap_patch`,
      { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }

  async prepareExercise(projectId: string, input: PrepareExerciseRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(PrepareExerciseRequestSchema, input)) throw new TypeError('Invalid exercise preparation command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/prepare_exercise`,
      { method: 'POST', body: JSON.stringify(input) }, AcceptedReceiptSchema);
  }

  async administerExercise(projectId: string, input: AdministerExerciseRequest): Promise<CompletedReceipt | AcceptedReceipt> {
    if (!Value.Check(AdministerExerciseRequestSchema, input)) throw new TypeError('Invalid exercise administration command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/administer_exercise`,
      { method: 'POST', body: JSON.stringify(input) }, CommandReceiptSchema);
  }

  /** Initial pretest offer: start (also a new run from the menu), skip, or ask for the next question. */
  async choosePretest(projectId: string, input: ChoosePretestRequest): Promise<CompletedReceipt | AcceptedReceipt> {
    if (!Value.Check(ChoosePretestRequestSchema, input)) throw new TypeError('Invalid pretest choice command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/choose_pretest`,
      { method: 'POST', body: JSON.stringify(input) }, CommandReceiptSchema);
  }

  async stopPretest(projectId: string, input: StopPretestRequest): Promise<CompletedReceipt> {
    if (!Value.Check(StopPretestRequestSchema, input)) throw new TypeError('Invalid pretest stop command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/stop_pretest`,
      { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }

  /** Explicit test-out of one node, or its next trial with `next: true`; never opens a learning session. */
  async requestTestOut(projectId: string, input: RequestTestOutRequest): Promise<CompletedReceipt | AcceptedReceipt> {
    if (!Value.Check(RequestTestOutRequestSchema, input)) throw new TypeError('Invalid test-out command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/request_test_out`,
      { method: 'POST', body: JSON.stringify(input) }, CommandReceiptSchema);
  }

  async approveRoadmap(projectId: string, input: ApproveRoadmapRequest): Promise<CompletedReceipt> {
    if (!Value.Check(ApproveRoadmapRequestSchema, input)) throw new TypeError('Invalid roadmap approval command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/approve_roadmap`,
      { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }

  async setSearchExclusion(projectId: string, input: SetSearchExclusionRequest): Promise<CompletedReceipt> {
    if (!Value.Check(SetSearchExclusionRequestSchema, input)) throw new TypeError('Invalid search exclusion command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/set_search_exclusion`,
      { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }

  async setWebSearch(projectId: string, input: SetWebSearchRequest): Promise<CompletedReceipt> {
    if (!Value.Check(SetWebSearchRequestSchema, input)) throw new TypeError('Preferenza di ricerca web non valida.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/set_web_search`,
      { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }

  async listProjects(options: { readonly includeArchived?: boolean } = {}): Promise<readonly ProjectSummary[]> {
    const query = options.includeArchived ? '?includeArchived=true' : '';
    return this.request(`/api/projects${query}`, { method: 'GET' }, ProjectListSchema);
  }

  async getProject(
    projectId: string,
    options: { readonly includeArchived?: boolean } = {},
  ): Promise<ProjectSnapshot> {
    const query = options.includeArchived ? '?includeArchived=true' : '';
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}${query}`,
      { method: 'GET' },
      ProjectSnapshotSchema,
    );
  }

  async archiveProject(projectId: string, input: ArchiveProjectRequest): Promise<ProjectArchiveResponse> {
    if (!Value.Check(ArchiveProjectRequestSchema, input)) throw new TypeError('Invalid archive-project command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/archive`,
      { method: 'POST', body: JSON.stringify(input) },
      ProjectArchiveResponseSchema,
    );
  }
  /** The single informed confirmation shown before «Archivia». */
  async getProjectArchiveImpact(projectId: string): Promise<ProjectArchiveImpact> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/archive-impact`, { method: 'GET' }, ProjectArchiveImpactSchema);
  }
  /** I09: what the project's sessions consumed, per session and role, with the provenance of every call (owner only). */
  async getProjectCosts(projectId: string): Promise<ProjectCosts> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/costs`, { method: 'GET' }, ProjectCostsSchema);
  }
  /** I03: the learner's personal reading of the project, from `from` to `to` (by default from the project's creation to now). */
  async getProgressReading(projectId: string, period: { readonly from?: string; readonly to?: string } = {}): Promise<PersonalProgressReading> {
    const query = new URLSearchParams({ ...(period.from === undefined ? {} : { from: period.from }), ...(period.to === undefined ? {} : { to: period.to }) }).toString();
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/progress-reading${query ? `?${query}` : ''}`, { method: 'GET' }, PersonalProgressReadingSchema);
  }
  /** I24: two periods of the learner's readings side by side, of this project or of it and `secondProjectId`. */
  async getProgressComparison(projectId: string, periods: {
    readonly firstFrom: string; readonly firstTo: string; readonly secondFrom: string; readonly secondTo: string; readonly secondProjectId?: string;
  }): Promise<ProgressComparison> {
    const query = new URLSearchParams({
      firstFrom: periods.firstFrom, firstTo: periods.firstTo, secondFrom: periods.secondFrom, secondTo: periods.secondTo,
      ...(periods.secondProjectId === undefined ? {} : { secondProjectId: periods.secondProjectId }),
    });
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/progress-comparison?${query.toString()}`, { method: 'GET' }, ProgressComparisonSchema);
  }
  async listLocalRepositories(): Promise<{ repositories: string[] }> {
    return this.request('/api/repositories/local', { method: 'GET' }, LocalRepositoryListSchema);
  }
  async importRepository(projectId: string, input: ImportRepositoryRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(ImportRepositoryRequestSchema, input)) throw new TypeError('Invalid repository-import command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/import_repository`,
      { method: 'POST', body: JSON.stringify(input) },
      AcceptedReceiptSchema,
    );
  }
  /** G17 «Aggiorna»: accepted at once; the worker records «Già aggiornato», the new copy or the missing reference in `repositoryUpdate`. */
  async updateRepository(projectId: string, input: UpdateRepositoryRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(UpdateRepositoryRequestSchema, input)) throw new TypeError('Invalid repository-update command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/update_repository`,
      { method: 'POST', body: JSON.stringify(input) },
      AcceptedReceiptSchema,
    );
  }
  /** G20 «Riprova» and «Segui la versione installata»: «Impara Mentat» aligns to the installed build and follows it from then on. */
  async followInstalledVersion(projectId: string, input: FollowInstalledVersionRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(FollowInstalledVersionRequestSchema, input)) throw new TypeError('Invalid follow-installed-version command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/follow_installed_version`,
      { method: 'POST', body: JSON.stringify(input) },
      AcceptedReceiptSchema,
    );
  }

  async applyRepositoryExclusions(projectId: string, input: ApplyRepositoryExclusionsRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(ApplyRepositoryExclusionsRequestSchema, input)) throw new TypeError('Percorsi da escludere non validi.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/set_search_exclusion`,
      { method: 'POST', body: JSON.stringify(input) }, AcceptedReceiptSchema);
  }
  async getLearnMentatStatus(): Promise<LearnMentatStatus> {
    return this.request('/api/learn-mentat', { method: 'GET' }, LearnMentatStatusSchema);
  }
  async createLearnMentatProject(input: CreateLearnMentatProjectRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(CreateLearnMentatProjectRequestSchema, input)) throw new TypeError('Invalid «Impara Mentat» command.');
    return this.request('/api/learn-mentat/projects', { method: 'POST', body: JSON.stringify(input) }, AcceptedReceiptSchema);
  }
  async cancelRepositoryImport(projectId: string, input: ArchiveProjectRequest): Promise<CompletedReceipt> {
    if (!Value.Check(ArchiveProjectRequestSchema, input)) throw new TypeError('Invalid cancellation command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/cancel_repository_import`,
      { method: 'POST', body: JSON.stringify(input) },
      CompletedReceiptSchema,
    );
  }


  async getRepositoryImportReport(projectId: string, reason?: string, snapshotId?: string): Promise<RepositoryImportReportView> {
    const parameters = new URLSearchParams();
    if (reason !== undefined) parameters.set('reason', reason);
    if (snapshotId !== undefined) parameters.set('snapshotId', snapshotId);
    const query = parameters.size ? `?${parameters}` : '';
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/repository/report${query}`,
      { method: 'GET' },
      RepositoryImportReportViewSchema,
    );
  }

  async readRepositoryFile(projectId: string, path: string): Promise<RepositoryFile> {
    const query = `?path=${encodeURIComponent(path)}`;
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/repository/files${query}`,
      { method: 'GET' },
      RepositoryFileSchema,
    );
  }

  async activateSession(projectId: string, input: ActivateSessionRequest): Promise<CompletedReceipt> {
    if (!Value.Check(ActivateSessionRequestSchema, input)) throw new TypeError('Invalid activate-session command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/activate_session`,
      { method: 'POST', body: JSON.stringify(input) },
      CompletedReceiptSchema,
    );
  }
  async nextNode(projectId: string, input: NextNodeRequest): Promise<CompletedReceipt> {
    if (!Value.Check(NextNodeRequestSchema, input)) throw new TypeError('Invalid next-node command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/next_node`,
      { method: 'POST', body: JSON.stringify(input) },
      CompletedReceiptSchema,
    );
  }
  /** «Termina sessione» (T19): a 409 `exercise_answer_required` names the exercise to answer or to close with «Non lo so». */
  async endSession(projectId: string, input: EndSessionRequest): Promise<CompletedReceipt> {
    if (!Value.Check(EndSessionRequestSchema, input)) throw new TypeError('Invalid end-session command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/end_session`,
      { method: 'POST', body: JSON.stringify(input) },
      CompletedReceiptSchema,
    );
  }
  async getCodeWorkspace(projectId: string, scope: { sessionId: string; artifactId: string }): Promise<{ plan: CodingPlan; workspace: CodeWorkspace }> {
    const query = new URLSearchParams({ sessionId: scope.sessionId, artifactId: scope.artifactId });
    const { plan, draft, version } = await this.request(`/api/projects/${encodeURIComponent(projectId)}/coding?${query}`, { method: 'GET' }, CodeExerciseSchema);
    return { plan, workspace: { ...(draft ?? { entry: plan.entry, files: plan.files, stage: 0 }), version } };
  }
  async saveCodeWorkspace(projectId: string, input: SaveCodeWorkspaceRequest): Promise<CompletedReceipt> {
    if (!Value.Check(SaveCodeWorkspaceRequestSchema, input)) throw new TypeError('Controlla i file e la tappa dell’esercizio.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/save_code_workspace`,
      { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }
  async getArtifactLibrary(projectId: string): Promise<ArtifactLibraryView> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/artifact-library`, { method: 'GET' }, ArtifactLibraryViewSchema);
  }
  async changeArtifactLibrary(projectId: string, input: ChangeArtifactLibraryRequest): Promise<CompletedReceipt> {
    if (!Value.Check(ChangeArtifactLibraryRequestSchema, input)) throw new TypeError('Controlla i dati del materiale e la conferma di riuso.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/change_artifact_library`, { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }
  async getMarketplace(): Promise<Marketplace> {
    return this.request('/api/marketplace', { method: 'GET' }, MarketplaceSchema);
  }
  async getPathRelease(releaseId: string): Promise<PathRelease> {
    return this.request(`/api/marketplace?releaseId=${encodeURIComponent(releaseId)}`, { method: 'GET' }, PathReleaseSchema);
  }
  async getPathMaterials(projectId: string): Promise<PathMaterials> {
    return this.request(`/api/marketplace?projectId=${encodeURIComponent(projectId)}`, { method: 'GET' }, PathMaterialsSchema);
  }
  async previewPath(input: PathSelection): Promise<PathPreview> {
    if (!Value.Check(PathSelectionSchema, input)) throw new TypeError('Controlla i materiali selezionati.');
    return this.request('/api/marketplace/preview', { method: 'POST', body: JSON.stringify(input) }, PathPreviewSchema);
  }
  async publishPath(input: PublishPathRequest): Promise<PathCard> {
    if (!Value.Check(PublishPathRequestSchema, input)) throw new TypeError('Conferma i diritti e la copia personale dell’edizione.');
    return this.request('/api/marketplace/publish', { method: 'POST', body: JSON.stringify(input) }, PathCardSchema);
  }
  async decidePath(input: DecidePathRequest): Promise<PathCard> {
    if (!Value.Check(DecidePathRequestSchema, input)) throw new TypeError('Controlla la decisione sull’edizione.');
    return this.request('/api/marketplace/decide', { method: 'POST', body: JSON.stringify(input) }, PathCardSchema);
  }
  async adoptPath(input: AdoptPathRequest): Promise<CompletedReceipt> {
    if (!Value.Check(AdoptPathRequestSchema, input)) throw new TypeError('Controlla titolo e versione del percorso.');
    return this.request('/api/marketplace/adopt', { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }
  async followPath(input: FollowPathRequest): Promise<PathCopy> {
    if (!Value.Check(FollowPathRequestSchema, input)) throw new TypeError('Controlla il progetto da seguire.');
    return this.request('/api/marketplace/follow', { method: 'POST', body: JSON.stringify(input) }, PathCopySchema);
  }
  async getStudyCoach(projectId: string): Promise<StudyCoachView> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/study-coach`, { method: 'GET' }, StudyCoachSchema);
  }
  async setStudyCoach(projectId: string, input: SetStudyCoachRequest): Promise<CompletedReceipt> {
    if (!Value.Check(SetStudyCoachRequestSchema, input)) throw new TypeError('Controlla le preferenze di studio.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/set_study_coach`, { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }
  async getWaitingPractice(projectId: string, scope: { sessionId: string; turnId?: string }): Promise<WaitingPractice> {
    const query = new URLSearchParams({ sessionId: scope.sessionId });
    if (scope.turnId) query.set('turnId', scope.turnId);
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/waiting-practice?${query}`, { method: 'GET' }, WaitingPracticeSchema);
  }
  async waitingPractice(projectId: string, input: WaitingPracticeRequest): Promise<CompletedReceipt> {
    if (!Value.Check(WaitingPracticeRequestSchema, input)) throw new TypeError('Controlla la domanda di allenamento.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/waiting_practice`, { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }
  async getNotebook(projectId: string): Promise<Notebook> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/notebook`, { method: 'GET' }, NotebookSchema);
  }
  async getNotebookDocument(projectId: string, sourceId: string): Promise<NotebookDocument> {
    const query = new URLSearchParams({ sourceId });
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/notebook?${query}`, { method: 'GET' }, NotebookDocumentSchema);
  }
  async generateNotebookLesson(projectId: string, input: NotebookLessonRequest, signal?: AbortSignal): Promise<NotebookLesson> {
    if (!Value.Check(NotebookLessonRequestSchema, input)) throw new TypeError('Controlla i brani selezionati.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/notebook/lesson`,
      { method: 'POST', body: JSON.stringify(input), signal: signal ?? null }, NotebookLessonSchema);
  }
  async updateNotebook(projectId: string, input: UpdateNotebookRequest): Promise<CompletedReceipt> {
    if (!Value.Check(UpdateNotebookRequestSchema, input)) throw new TypeError('Controlla il formato e la dimensione del contenuto.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/update_notebook`,
      { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }
  async sendTutorMessage(projectId: string, input: SendTutorMessageRequest): Promise<CompletedReceipt> {
    if (!Value.Check(SendTutorMessageRequestSchema, input)) throw new TypeError('Invalid tutor message command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/send_tutor_message`,
      { method: 'POST', body: JSON.stringify(input) },
      CompletedReceiptSchema,
    );
  }
  /** TUTORPREP: a message to the Tutor while the project is in preparation; the first one opens the preparation conversation. */
  async sendPreparationMessage(projectId: string, input: SendPreparationMessageRequest): Promise<CompletedReceipt> {
    if (!Value.Check(SendPreparationMessageRequestSchema, input)) throw new TypeError('Invalid preparation message command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/send_preparation_message`,
      { method: 'POST', body: JSON.stringify(input) },
      CompletedReceiptSchema,
    );
  }
  /** Exact bytes of an original attachment, as exportable data, while it has not been deleted. */
  async getAttachmentContent(projectId: string, attachmentId: string): Promise<Uint8Array> {
    const response = await this.fetcher(`${this.baseUrl}/api/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}/content`, { credentials: 'include' });
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      const errorPayload = Value.Check(CommandErrorSchema, payload) ? payload : null;
      throw new MentatApiError(errorPayload?.message ?? 'Mentat request failed.', response.status, errorPayload?.error ?? 'request_failed', errorPayload);
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  /** ↻ «Riformula» under a Tutor message; the explanation is appended at the end and the original stays as it is. */
  async rephraseTutorEntry(projectId: string, input: RephraseTutorEntryRequest): Promise<CompletedReceipt> {
    if (!Value.Check(RephraseTutorEntryRequestSchema, input)) throw new TypeError('Invalid rephrase command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/rephrase_tutor_entry`,
      { method: 'POST', body: JSON.stringify(input) },
      CompletedReceiptSchema,
    );
  }
  async revealExample(projectId: string, input: RevealExampleRequest): Promise<CompletedReceipt> {
    if (!Value.Check(RevealExampleRequestSchema, input)) throw new TypeError('Invalid example request.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/reveal_example`,
      { method: 'POST', body: JSON.stringify(input) },
      CompletedReceiptSchema,
    );
  }
  async stopTutor(projectId: string, input: StopTutorRequest): Promise<StopTutorReceipt> {
    if (!Value.Check(StopTutorRequestSchema, input)) throw new TypeError('Invalid tutor stop command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/stop_turn`,
      { method: 'POST', body: JSON.stringify(input) },
      StopTutorReceiptSchema,
    );
  }
  /** Saves the state of a block, chart or lab for this session. Never evidence. */
  async recordArtifactInteraction(projectId: string, input: RecordArtifactInteractionRequest, signal?: AbortSignal): Promise<RecordArtifactInteractionReceipt> {
    if (!Value.Check(RecordArtifactInteractionRequestSchema, input)) throw new TypeError('Invalid artifact interaction command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/record_artifact_interaction`,
      { method: 'POST', body: JSON.stringify(input), signal },
      RecordArtifactInteractionReceiptSchema,
    );
  }
  /** «Aggiorna dati»: `accepted`; the outcome arrives in the chart's `refresh` through the project stream. */
  async refreshArtifactData(projectId: string, input: RefreshArtifactDataRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(RefreshArtifactDataRequestSchema, input)) throw new TypeError('Invalid chart data refresh command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/refresh_artifact_data`,
      { method: 'POST', body: JSON.stringify(input) },
      AcceptedReceiptSchema,
    );
  }
  async getArtifactVersion(projectId: string, artifactId: string, version: number, signal?: AbortSignal): Promise<ArtifactVersion> {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}/versions/${version}`,
      { method: 'GET', signal },
      ArtifactVersionSchema,
    );
  }
  async startTutor(projectId: string, input: OpenTutorRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(OpenTutorRequestSchema, input)) throw new TypeError('Invalid tutor start command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/start_tutor`,
      { method: 'POST', body: JSON.stringify(input) },
      AcceptedReceiptSchema,
    );
  }
  async retryTutor(projectId: string, input: RetryTutorRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(RetryTutorRequestSchema, input)) throw new TypeError('Invalid tutor retry command.');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/retry_tutor`,
      { method: 'POST', body: JSON.stringify(input) },
      AcceptedReceiptSchema,
    );
  }
  /** Tester view of the owner (enabled and on): saved Elo predictions against observed pass rates. Refused otherwise. */
  async getTesterEloCalibration(projectId: string): Promise<TesterEloCalibrationView> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/elo-calibration`, { method: 'GET' }, TesterEloCalibrationViewSchema);
  }

  /** Tester view (enabled and on): agreement, leniency and technical failures of the Reviewer on the reference set. A reading, never a launch. */
  async getTesterReviewerCalibration(): Promise<TesterReviewerCalibrationView> {
    return this.request('/api/tester/reviewer-calibration', { method: 'GET' }, TesterReviewerCalibrationViewSchema);
  }

  /** Tester view of the owner (enabled and on): why each challenge was chosen or refused, as stored before its outcome. Refused otherwise. */
  async getTesterSelections(projectId: string): Promise<TesterSelectionsView> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/selections`, { method: 'GET' }, TesterSelectionsViewSchema);
  }
  /** The same for one administered exercise. */
  async getTesterSelection(projectId: string, exerciseId: string): Promise<TesterSelection> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/selections/${encodeURIComponent(exerciseId)}`, { method: 'GET' }, TesterSelectionSchema);
  }
  /** E21, tester view of the owner (enabled and on): the trace of each preparation of the pool; draft, solver and final version only once an answer to the item was evaluated. */
  async getTesterPreparations(projectId: string): Promise<TesterPreparationsView> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/preparations`, { method: 'GET' }, TesterPreparationsViewSchema);
  }

  /** Tester view of the owner (enabled and on): the pool's items with signals and sizes, retirements and lineage, failed replacements, targets under review. Starts nothing. Refused otherwise. */
  async getTesterPoolDiagnostics(projectId: string): Promise<TesterPoolDiagnosticsView> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/pool-diagnostics`, { method: 'GET' }, TesterPoolDiagnosticsViewSchema);
  }

  /** Tester view of the owner (enabled and on): waits, jobs, evaluation cycles and invocations, Tutor corrections, artifact checks and technical problems. Metadata only; refused otherwise. */
  async getTesterOperations(projectId: string): Promise<TesterOperationsView> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/operations`, { method: 'GET' }, TesterOperationsViewSchema);
  }

  /** I21: the Tutor's turn trace of one session, redacted on the server; the owner's, with the tester view enabled and on. */
  async getTesterTrace(projectId: string, sessionId: string): Promise<TutorTrace> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/trace?sessionId=${encodeURIComponent(sessionId)}`, { method: 'GET' }, TutorTraceSchema);
  }

  /** I21: the address that downloads the session's trace as a JSON attachment (same access as `getTesterTrace`). */
  testerTraceDownloadPath(projectId: string, sessionId: string): string {
    return `/api/projects/${encodeURIComponent(projectId)}/tester/trace/download?sessionId=${encodeURIComponent(sessionId)}`;
  }

  /** I21: arms a QA simulation of a provider outcome; only on a test account, its owner, with the tester view enabled and on. */
  async simulateProviderOutcome(input: SimulateProviderOutcomeRequest): Promise<ProviderSimulationReceipt> {
    if (!Value.Check(SimulateProviderOutcomeRequestSchema, input)) throw new TypeError('Invalid simulate-provider-outcome command.');
    return this.request('/api/commands/simulate_provider_outcome', { method: 'POST', body: JSON.stringify(input) }, ProviderSimulationReceiptSchema);
  }

  /** I21: the simulations armed in a project and still waiting, each with its expiry. */
  async getArmedSimulations(projectId: string): Promise<ArmedProviderSimulations> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/simulations`, { method: 'GET' }, ArmedProviderSimulationsSchema);
  }

  /** I23: advances the test clock of this test account by whole days (owner, tester view enabled and on); the same commandId moves it once. */
  async advanceTestClock(input: AdvanceTestClockRequest): Promise<TestClockReceipt> {
    if (!Value.Check(AdvanceTestClockRequestSchema, input)) throw new TypeError('Invalid advance-test-clock command.');
    return this.request('/api/commands/advance_test_clock', { method: 'POST', body: JSON.stringify(input) }, TestClockReceiptSchema);
  }

  /** I23: the test clock of this test account: offset in days and the time of its learning. */
  async getTestClock(): Promise<TestClock> {
    return this.request('/api/account/test-clock', { method: 'GET' }, TestClockSchema);
  }

  /** I23: what the instance recorded as spent for this test account's learning, all roles; a real account has none (404). */
  async getTestSpend(): Promise<TestSpend> {
    return this.request('/api/account/test-spend', { method: 'GET' }, TestSpendSchema);
  }

  /** I23: puts a project of this test account back to its approved roadmap; the receipt says what was removed and kept. */
  async resetTestProject(input: ResetTestProjectRequest): Promise<TestProjectResetReceipt> {
    if (!Value.Check(ResetTestProjectRequestSchema, input)) throw new TypeError('Invalid reset-test-project command.');
    return this.request('/api/commands/reset_test_project', { method: 'POST', body: JSON.stringify(input) }, TestProjectResetReceiptSchema);
  }

  /** I21: cancels the simulations armed in a project; returns what is still armed (nothing). */
  async cancelSimulations(projectId: string): Promise<ArmedProviderSimulations> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/simulations`, { method: 'DELETE' }, ArmedProviderSimulationsSchema);
  }

  /** Tester view of the owner (enabled and on): FSRS memory, snapshots and review plan per target, three difficulties per answer, recall of fast and easy answers. Refused otherwise. */
  async getTesterMemory(projectId: string): Promise<TesterMemoryView> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/memory`, { method: 'GET' }, TesterMemoryViewSchema);
  }

  /** Tester view of the owner (enabled and on): Elo per target and administration. Refused otherwise. */
  async getTesterElo(projectId: string): Promise<TesterEloView> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/tester/elo`, { method: 'GET' }, TesterEloViewSchema);
  }
  async getExercise(projectId: string, exerciseId: string): Promise<ExerciseView> {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/exercises/${encodeURIComponent(exerciseId)}`,
      { method: 'GET' },
      ExerciseViewSchema,
    );
  }

  /** The page of older entries of a session's log, from the `olderCursor` of the page already held. */
  async getConversationPage(projectId: string, input: { readonly sessionId: string; readonly before: number; readonly limit?: number }): Promise<Conversation> {
    const query = new URLSearchParams({ sessionId: input.sessionId, before: String(input.before), ...(input.limit === undefined ? {} : { limit: String(input.limit) }) });
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/conversation?${query}`, { method: 'GET' }, ConversationSchema);
  }

  async submitExerciseAnswer(projectId: string, input: SubmitExerciseAnswerRequest): Promise<CommandReceipt> {
    if (!Value.Check(SubmitExerciseAnswerRequestSchema, input)) throw new TypeError('Invalid submit-exercise-answer command.');
    return this.projectCommand(projectId, 'submit_exercise_answer', input);
  }

  async closeExerciseDifficulty(projectId: string, input: CloseExerciseDifficultyRequest): Promise<CommandReceipt> {
    if (!Value.Check(CloseExerciseDifficultyRequestSchema, input)) throw new TypeError('Invalid close-exercise-difficulty command.');
    return this.projectCommand(projectId, 'close_exercise_difficulty', input);
  }

  async retryExerciseEvaluation(projectId: string, input: RetryExerciseEvaluationRequest): Promise<CommandReceipt> {
    if (!Value.Check(RetryExerciseEvaluationRequestSchema, input)) throw new TypeError('Invalid retry-exercise-evaluation command.');
    return this.projectCommand(projectId, 'retry_exercise_evaluation', input);
  }

  /** «Contesta il voto»: the evidence leaves the estimates, the item is retired and replaced; the grade itself is never rewritten. */
  async contestEvaluation(projectId: string, input: ContestEvaluationRequest): Promise<CommandReceipt> {
    if (!Value.Check(ContestEvaluationRequestSchema, input)) throw new TypeError('Invalid contest-evaluation command.');
    return this.projectCommand(projectId, 'contest_evaluation', input);
  }

  async retryContestationReply(projectId: string, input: RetryContestationReplyRequest): Promise<CommandReceipt> {
    if (!Value.Check(RetryContestationReplyRequestSchema, input)) throw new TypeError('Invalid contestation-reply retry.');
    return this.projectCommand(projectId, 'retry_contestation_reply', input);
  }

  /** What archiving an attachment would replace, to show before the confirmation. */
  async getAttachmentArchiveImpact(projectId: string, attachmentId: string): Promise<AttachmentArchiveImpact> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}/archive-impact`, { method: 'GET' }, AttachmentArchiveImpactSchema);
  }

  /** «Ripristina»: the same attachment (identity, copy, stable path) becomes active again within the window, if the project has room. */
  async restoreAttachment(projectId: string, input: RestoreAttachmentRequest): Promise<CommandReceipt> {
    if (!Value.Check(RestoreAttachmentRequestSchema, input)) throw new TypeError('Invalid restore-attachment command.');
    return this.projectCommand(projectId, 'restore_attachment', input);
  }

  /** Archives an attachment: the items citing it are retired as `source_archived` and replaced without it; history stays. */
  async archiveAttachment(projectId: string, input: ArchiveAttachmentRequest): Promise<CommandReceipt> {
    if (!Value.Check(ArchiveAttachmentRequestSchema, input)) throw new TypeError('Invalid archive-attachment command.');
    return this.projectCommand(projectId, 'archive_attachment', input);
  }

  /** Tester action: retires a pool item for good, with a note. Queues one replacement; the item and its evidences stay in the history. */
  async retireExerciseItem(projectId: string, input: RetireExerciseItemRequest): Promise<CommandReceipt> {
    if (!Value.Check(RetireExerciseItemRequestSchema, input)) throw new TypeError('Invalid retire-exercise-item command.');
    return this.projectCommand(projectId, 'retire_exercise_item', input);
  }

  /** Tester action: «Riprova generazione» for a replacement that was held or failed, as a separate tracked work. */
  async retryItemReplacement(projectId: string, input: RetryItemReplacementRequest): Promise<CommandReceipt> {
    if (!Value.Check(RetryItemReplacementRequestSchema, input)) throw new TypeError('Invalid retry-item-replacement command.');
    return this.projectCommand(projectId, 'retry_item_replacement', input);
  }

  /** «La domanda non è chiara»: opens a clarification round on the same administration. */
  async askExerciseClarification(projectId: string, input: AskExerciseClarificationRequest): Promise<CommandReceipt> {
    if (!Value.Check(AskExerciseClarificationRequestSchema, input)) throw new TypeError('Invalid ask-exercise-clarification command.');
    return this.projectCommand(projectId, 'ask_exercise_clarification', input);
  }

  async reserveReviewBudget(projectId: string, input: ReserveReviewBudgetRequest): Promise<CommandReceipt> {
    if (!Value.Check(ReserveReviewBudgetRequestSchema, input)) throw new TypeError('Invalid reserve-review-budget command.');
    return this.projectCommand(projectId, 'reserve_review_budget', input);
  }

  /** V03: the learner's plan for today, one budget for every project. */
  async getReviewPlan(): Promise<ReviewPlanView> {
    return this.request('/api/review-plan', { method: 'GET' }, ReviewPlanViewSchema);
  }

  /** V03: «Durata preferita delle review». */
  async setReviewDuration(input: SetReviewDurationRequest): Promise<LearnerCommandReceipt> {
    if (!Value.Check(SetReviewDurationRequestSchema, input)) throw new TypeError('Invalid set-review-duration command.');
    return this.request('/api/commands/set_review_duration', { method: 'POST', body: JSON.stringify(input) }, LearnerCommandReceiptSchema);
  }

  /** V06: the last effective study activity and the pause measured from it. */
  async getStudyActivity(): Promise<StudyActivityView> {
    return this.request('/api/account/study-activity', { method: 'GET' }, StudyActivityViewSchema);
  }

  /** I11: the learner's own dashboard, over all of the account's projects or the one in `projectId`. */
  async getPersonalDashboard(options: { readonly projectId?: string } = {}): Promise<PersonalDashboardView> {
    const query = options.projectId === undefined ? '' : `?projectId=${encodeURIComponent(options.projectId)}`;
    return this.request(`/api/account/dashboard${query}`, { method: 'GET' }, PersonalDashboardViewSchema);
  }

  /** TZ: the account's IANA time zone (review plan day and reminders); null until the browser or the learner sets it. */
  async getTimeZone(): Promise<AccountTimeZone> {
    return this.request('/api/account/time-zone', { method: 'GET' }, AccountTimeZoneSchema);
  }

  /** TZ: sets the account's time zone; with `onlyIfUnset` (the browser's zone at first access) only while it has none. */
  async setTimeZone(input: SetAccountTimeZoneRequest): Promise<AccountTimeZone> {
    if (!Value.Check(SetAccountTimeZoneRequestSchema, input)) throw new TypeError('Invalid time zone request.');
    return this.request('/api/account/time-zone', { method: 'PUT', body: JSON.stringify(input) }, AccountTimeZoneSchema);
  }

  /** V06: the optional review reminder, the channels offered and the state of the deliveries. */
  async getReminderPreferences(): Promise<ReminderPreferencesView> {
    return this.request('/api/account/reminder-preferences', { method: 'GET' }, ReminderPreferencesViewSchema);
  }

  /** V06: explicit opt-in, hour, single channel and time zone of the review reminder. */
  async setReminderPreferences(input: SetReminderPreferencesRequest): Promise<ReminderPreferencesReceipt> {
    if (!Value.Check(SetReminderPreferencesRequestSchema, input)) throw new TypeError('Invalid set-reminder-preferences command.');
    return this.request('/api/commands/set_reminder_preferences', { method: 'POST', body: JSON.stringify(input) }, ReminderPreferencesReceiptSchema);
  }

  /** V10: whether the «se… allora» box is due, the learner's choice and the saved plan. */
  async getReturnPlan(): Promise<ReturnPlanView> {
    return this.request('/api/account/return-plan', { method: 'GET' }, ReturnPlanViewSchema);
  }

  /** V10 «Salva»: the plan and, with «Ricordamelo alle», the reminder, all or nothing; also «Modifica» from «Oggi» and the settings. */
  async saveReturnPlan(input: SaveReturnPlanRequest): Promise<ReturnPlanReceipt> {
    if (!Value.Check(SaveReturnPlanRequestSchema, input)) throw new TypeError('Invalid save-return-plan command.');
    return this.request('/api/commands/save_return_plan', { method: 'POST', body: JSON.stringify(input) }, ReturnPlanReceiptSchema);
  }

  /** V10 «Non ora»: no plan, and the question does not come back. */
  async declineReturnPlan(input: DeclineReturnPlanRequest): Promise<ReturnPlanReceipt> {
    if (!Value.Check(DeclineReturnPlanRequestSchema, input)) throw new TypeError('Invalid decline-return-plan command.');
    return this.request('/api/commands/decline_return_plan', { method: 'POST', body: JSON.stringify(input) }, ReturnPlanReceiptSchema);
  }

  /** V10: the box is on screen; records its one presentation. */
  async presentReturnPlan(input: PresentReturnPlanRequest): Promise<ReturnPlanPresentationReceipt> {
    if (!Value.Check(PresentReturnPlanRequestSchema, input)) throw new TypeError('Invalid present-return-plan command.');
    return this.request('/api/commands/present_return_plan', { method: 'POST', body: JSON.stringify(input) }, ReturnPlanPresentationReceiptSchema);
  }

  /** V08: whether this instance delivers push reminders, and the VAPID key a browser subscribes with. */
  async getPushConfiguration(): Promise<PushConfiguration> {
    return this.request('/api/push/configuration', { method: 'GET' }, PushConfigurationSchema);
  }

  /** V08: the browser permission and the learner's own push subscription, or `subscription: null` to remove it. */
  async setPushSubscription(input: SetPushSubscriptionRequest): Promise<PushSubscriptionReceipt> {
    if (!Value.Check(SetPushSubscriptionRequestSchema, input)) throw new TypeError('Invalid set-push-subscription command.');
    return this.request('/api/commands/set_push_subscription', { method: 'POST', body: JSON.stringify(input) }, PushSubscriptionReceiptSchema);
  }

  /** F22 «Esporta i miei dati»: a background export of the account; 409 `export_already_active` while another one is at work. */
  async requestDataExport(input: RequestDataExport): Promise<DataExportReceipt> {
    if (!Value.Check(RequestDataExportSchema, input)) throw new TypeError('Invalid request-data-export command.');
    return this.request('/api/commands/request_data_export', { method: 'POST', body: JSON.stringify(input) }, DataExportReceiptSchema);
  }

  /** F22: the account's latest export, or null. */
  async getDataExport(): Promise<DataExportView | null> {
    return this.request('/api/account/data-export', { method: 'GET' }, Type.Union([DataExportViewSchema, Type.Null()]));
  }

  /** F23 «Cancella l’account»: the grace period and the export proposed before deleting. */
  async getAccountDeletion(): Promise<AccountDeletionStatus> {
    return this.request('/api/account/deletion', { method: 'GET' }, AccountDeletionStatusSchema);
  }

  /** F23: blocks the account at once and deletes it after the grace period (or at once with `immediate`); 403 `incorrect_password`. */
  async requestAccountDeletion(input: RequestAccountDeletion): Promise<AccountDeletionReceipt> {
    if (!Value.Check(RequestAccountDeletionSchema, input)) throw new TypeError('Invalid request-account-deletion command.');
    return this.request('/api/commands/request_account_deletion', { method: 'POST', body: JSON.stringify(input) }, AccountDeletionReceiptSchema);
  }

  /** F23: cancels the learner's own pending deletion with the credentials, without a session. */
  async cancelAccountDeletion(input: CancelAccountDeletion): Promise<{ status: 'cancelled' }> {
    if (!Value.Check(CancelAccountDeletionSchema, input)) throw new TypeError('Invalid cancel-account-deletion request.');
    return this.request('/api/account/deletion/cancel', { method: 'POST', body: JSON.stringify(input) }, AccountDeletionCancelledSchema);
  }

  /** F22: the account's in-app notifications. */
  async getAccountNotifications(): Promise<readonly AccountNotification[]> {
    return this.request('/api/account/notifications', { method: 'GET' }, Type.Array(AccountNotificationSchema));
  }

  /** V06 Diagnostica: the optional services of the instance (administrator only). */
  async getAdminDiagnostics(): Promise<AdminDiagnostics> {
    return this.request('/api/admin/diagnostics', { method: 'GET' }, AdminDiagnosticsSchema);
  }

  /** I24: the declared prerequisites for opening the instance to other learners, read-only (administrator only). */
  async getOpeningPrerequisites(): Promise<OpeningPrerequisitesReading> {
    return this.request('/api/admin/opening-prerequisites', { method: 'GET' }, OpeningPrerequisitesReadingSchema);
  }

  /** F23: the state of the removal requests sent to the telemetry collector (self-hosted administrator only). */
  async getAdminTelemetryDeletions(): Promise<readonly AdminTelemetryDeletion[]> {
    return this.request('/api/admin/telemetry-deletions', { method: 'GET' }, AdminTelemetryDeletionsSchema);
  }

  /** V03: starts, or reopens, today's review of the project. */
  async startReview(projectId: string, input: StartReviewRequest): Promise<CompletedReceipt> {
    if (!Value.Check(StartReviewRequestSchema, input)) throw new TypeError('Invalid start-review command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/start_review`, { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }

  /** V04: «Sessione lampo» of the project at the head of the plan. */
  async startQuickReview(projectId: string, input: StartQuickReviewRequest): Promise<ReviewOfferReceipt> {
    if (!Value.Check(StartQuickReviewRequestSchema, input)) throw new TypeError('Invalid start-quick-review command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/start_quick_review`, { method: 'POST', body: JSON.stringify(input) }, ReviewOfferReceiptSchema);
  }

  /** V04: «Ripassa ancora», only after a completed review session and only by this explicit choice. */
  async continueReview(projectId: string, input: ContinueReviewRequest): Promise<ReviewOfferReceipt> {
    if (!Value.Check(ContinueReviewRequestSchema, input)) throw new TypeError('Invalid continue-review command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/continue_review`, { method: 'POST', body: JSON.stringify(input) }, ReviewOfferReceiptSchema);
  }

  /** V03: «Prossimo ripasso». */
  async nextReview(projectId: string, input: NextReviewRequest): Promise<CompletedReceipt> {
    if (!Value.Check(NextReviewRequestSchema, input)) throw new TypeError('Invalid next-review command.');
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/commands/next_review`, { method: 'POST', body: JSON.stringify(input) }, CompletedReceiptSchema);
  }

  private async projectCommand(projectId: string, type: string, body: unknown): Promise<CommandReceipt> {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/commands/${type}`,
      { method: 'POST', body: JSON.stringify(body) },
      CommandReceiptSchema,
    );
  }

  async getProjectEventHistory(
    projectId: string,
    before?: number,
    limit = 50,
    options: { readonly includeArchived?: boolean } = {},
  ): Promise<EventHistoryPage> {
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
      throw new RangeError('The history cursor must be a positive sequence.');
    }
    if (!Value.Check(PageSizeSchema, limit)) {
      throw new RangeError('The history page size must be between 1 and 100.');
    }
    const query = new URLSearchParams({ limit: String(limit) });
    if (before !== undefined) query.set('before', String(before));
    if (options.includeArchived) query.set('includeArchived', 'true');
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/events/history?${query.toString()}`,
      { method: 'GET' },
      EventHistoryPageSchema,
    );
  }

  subscribeProject(projectId: string, after: number, handlers: ProjectSubscriptionHandlers): EventSource {
    if (!Value.Check(PageCursorSchema, after)) {
      throw new RangeError('The project event cursor must be a non-negative sequence.');
    }
    const source = new EventSource(
      `${this.baseUrl}/api/projects/${encodeURIComponent(projectId)}/events?after=${encodeURIComponent(String(after))}&protocol=1`,
      { withCredentials: true },
    );
    const decode = (event: Event): unknown => {
      if (!(event instanceof MessageEvent)) return null;
      try {
        return JSON.parse(event.data);
      } catch {
        return null;
      }
    };
    const outdatedVersion = (payload: unknown): number | null => {
      if (typeof payload !== 'object' || payload === null || !('v' in payload)) return null;
      return typeof payload.v === 'number' && payload.v > 1 ? payload.v : null;
    };
    const resync = () => {
      source.close();
      handlers.onResync({ v: 1, reason: 'unknown_event_type' });
    };
    const handleUnsupported = (payload: unknown) => {
      source.close();
      const version = outdatedVersion(payload);
      if (version !== null) {
        handlers.onClientOutdated({ v: 1, reason: 'protocol_incompatible', requiredProtocol: version });
      } else {
        handlers.onResync({ v: 1, reason: 'unknown_event_type' });
      }
    };

    for (const type of ProjectEventTypeValues) {
      source.addEventListener(type, (event) => {
        const payload = decode(event);
        if (Value.Check(ProjectEventSchema, payload) && payload.type === type) {
          handlers.onFact(payload);
        } else {
          handleUnsupported(payload);
        }
      });
    }
    source.addEventListener('provisional', (event) => {
      const payload = decode(event);
      if (Value.Check(ProvisionalProjectEventSchema, payload)) {
        handlers.onProvisional(payload);
      } else {
        handleUnsupported(payload);
      }
    });
    source.addEventListener('resync', (event) => {
      const payload = decode(event);
      if (Value.Check(ResyncEventSchema, payload)) {
        source.close();
        handlers.onResync(payload);
      } else {
        resync();
      }
    });
    source.addEventListener('client_outdated', (event) => {
      const payload = decode(event);
      if (Value.Check(ClientOutdatedEventSchema, payload)) {
        source.close();
        handlers.onClientOutdated(payload);
      } else {
        handleUnsupported(payload);
      }
    });
    source.addEventListener('closed', (event) => {
      const payload = decode(event);
      if (Value.Check(ClosedEventSchema, payload)) {
        source.close();
        handlers.onClosed(payload);
      } else {
        handleUnsupported(payload);
      }
    });
    source.onerror = (error) => handlers.onError?.(error);
    return source;
  }

  /**
   * One stream for every project a page follows: HTTP/1.1 gives a page six connections per origin, so a stream per
   * project starves the page's other requests once it shows six projects. A project's resync ends only that project:
   * read its snapshot and `follow` it again from the snapshot's cursor.
   */
  subscribeProjects(handlers: ProjectsSubscriptionHandlers): ProjectsSubscription {
    const cursors = new Map<string, number>();
    let source: EventSource | null = null;
    let reopenQueued = false;
    let ended = false;
    let retryDelay = firstStreamRetryMs;
    let cancelRetry: (() => void) | null = null;
    const decode = (event: Event): unknown => {
      if (!(event instanceof MessageEvent)) return null;
      try {
        return JSON.parse(event.data);
      } catch {
        return null;
      }
    };
    // The stream ends for every project; `follow` opens a new one later (after `client_outdated` or an account closing).
    const stop = () => {
      cancelRetry?.();
      cancelRetry = null;
      source?.close();
      source = null;
      cursors.clear();
    };
    // A stream that ended without the account leaving (a deploy, an HTTP error the browser never retries) opens again later from the
    // cursors, waiting longer after each refusal; one that opens resets the wait.
    const reopenLater = (opened: EventSource, error: Event) => {
      if (source !== opened) return;
      opened.close();
      source = null;
      handlers.onError?.([...cursors.keys()], error);
      cancelRetry?.();
      const timer = setTimeout(open, retryDelay);
      cancelRetry = () => clearTimeout(timer);
      retryDelay = Math.min(retryDelay * 2, lastStreamRetryMs);
    };
    // A payload this client cannot read: every project reads its snapshot again (or the page reloads for a newer protocol).
    const handleUnsupported = (payload: unknown) => {
      const version = typeof payload === 'object' && payload !== null && 'v' in payload && typeof payload.v === 'number' && payload.v > 1 ? payload.v : null;
      const followed = [...cursors.keys()];
      stop();
      if (version !== null) handlers.onClientOutdated({ v: 1, reason: 'protocol_incompatible', requiredProtocol: version });
      else for (const projectId of followed) handlers.onResync(projectId, { v: 1, reason: 'unknown_event_type' });
    };
    const open = () => {
      reopenQueued = false;
      cancelRetry?.();
      cancelRetry = null;
      source?.close();
      source = null;
      if (ended || cursors.size === 0) return;
      const query = new URLSearchParams({ protocol: '1' });
      for (const [projectId, after] of cursors) query.append('project', `${projectId}:${after}`);
      const opened = new EventSource(`${this.baseUrl}/api/events?${query.toString()}`, { withCredentials: true });
      source = opened;
      opened.addEventListener('open', () => { retryDelay = firstStreamRetryMs; });
      for (const type of ProjectEventTypeValues) {
        opened.addEventListener(type, (event) => {
          const payload = decode(event);
          if (!Value.Check(ProjectEventSchema, payload) || payload.type !== type) {
            handleUnsupported(payload);
            return;
          }
          if (!cursors.has(payload.projectId)) return;
          cursors.set(payload.projectId, payload.seq);
          handlers.onFact(payload);
        });
      }
      opened.addEventListener('provisional', (event) => {
        const payload = decode(event);
        if (!Value.Check(ProvisionalProjectEventSchema, payload)) handleUnsupported(payload);
        else if (cursors.has(payload.projectId)) handlers.onProvisional(payload);
      });
      opened.addEventListener('project_resync', (event) => {
        const payload = decode(event);
        if (!Value.Check(ProjectResyncEventSchema, payload)) {
          handleUnsupported(payload);
          return;
        }
        if (!cursors.delete(payload.projectId)) return;
        handlers.onResync(payload.projectId, payload.resync);
      });
      opened.addEventListener('client_outdated', (event) => {
        const payload = decode(event);
        if (!Value.Check(ClientOutdatedEventSchema, payload)) {
          handleUnsupported(payload);
          return;
        }
        stop();
        handlers.onClientOutdated(payload);
      });
      opened.addEventListener('closed', (event) => {
        const payload = decode(event);
        if (!Value.Check(ClosedEventSchema, payload)) {
          handleUnsupported(payload);
          return;
        }
        if (payload.reason === 'server_shutdown') {
          reopenLater(opened, event);
          return;
        }
        stop();
        handlers.onClosed(payload);
      });
      opened.onerror = (error) => {
        if (source !== opened) return;
        // CLOSED (2): the browser gave up on this stream (an HTTP error, a wrong content type) and never retries it.
        if (opened.readyState === 2) reopenLater(opened, error);
        else handlers.onError?.([...cursors.keys()], error);
      };
    };
    const queueReopen = () => {
      if (reopenQueued || ended) return;
      reopenQueued = true;
      queueMicrotask(open);
    };
    return {
      follow: (projectId, after) => {
        if (!Value.Check(PageCursorSchema, after)) {
          throw new RangeError('The project event cursor must be a non-negative sequence.');
        }
        if (ended || cursors.has(projectId)) return;
        if (cursors.size >= maxFollowedProjects) cursors.delete(cursors.keys().next().value!);
        cursors.set(projectId, after);
        queueReopen();
      },
      unfollow: (projectId) => {
        cursors.delete(projectId);
      },
      following: (projectId) => cursors.has(projectId),
      close: () => {
        ended = true;
        stop();
      },
    };
  }

  private async request<S extends TSchema>(path: string, init: RequestInit, schema: S): Promise<Static<S>> {
    const command = commandOf(path, init);
    if (command) for (const observer of commandObservers) observer({ phase: 'sent', ...command });
    const response = await this.fetcher(`${this.baseUrl}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...init.headers },
      credentials: 'include',
    });
    const payload: unknown = await response.json().catch(() => null);
    if (command) {
      const workId = receiptField(payload, 'workId');
      const seq = receiptField(payload, 'seq');
      const code = response.ok ? null : receiptField(payload, 'error');
      const receipt: CommandExchange = {
        phase: 'received', ...command, status: response.status,
        code: typeof code === 'string' && /^[a-z_]{1,80}$/.test(code) ? code : null,
        workId: typeof workId === 'string' && UUID.test(workId) ? workId : null,
        seq: typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : null,
      };
      for (const observer of commandObservers) observer(receipt);
    }
    if (!response.ok) {
      const errorPayload = Value.Check(CommandErrorSchema, payload) ? payload : null;
      if (response.status === 409 && errorPayload?.error === 'conflict' && receiptField(errorPayload, 'conflictType') === 'project_archived') {
        const projectId = COMMAND_PATH.exec(path)?.[1];
        if (projectId && projectId === receiptField(errorPayload, 'factId')) {
          for (const observer of archiveObservers) observer(projectId);
        }
      }
      throw new MentatApiError(
        errorPayload?.message ?? 'Mentat request failed.',
        response.status,
        errorPayload?.error ?? 'request_failed',
        errorPayload,
      );
    }
    if (!Value.Check(schema, payload)) {
      throw new TypeError('The server returned a response outside the public contract.');
    }
    return payload;
  }
}

export function newCommandId(): string {
  return uuidv7();
}
