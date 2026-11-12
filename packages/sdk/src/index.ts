import { Value } from '@sinclair/typebox/value';
import type { Static, TSchema } from '@sinclair/typebox';
import {
  AcceptedReceiptSchema,
  AccountSecuritySchema,
  CreateProjectRequestSchema,
  ErrorResponseSchema,
  ProjectEventSchema,
  ProjectListSchema,
  ProjectSnapshotSchema,
  SaveTelemetryPreferencesRequestSchema,
  SessionSchema,
  AdminAccountSchema,
  AdminAccountsSchema,
  AuthMessageSchema,
  BootstrapResponseSchema,
  PublicAuthConfigurationSchema,
  TelemetryPreferencesSchema,
  type AccountSecurity,
  type AccountStatusRequest,
  type ChangePasswordRequest,
  type AcceptedReceipt,
  type BootstrapRequest,
  type CreateProjectRequest,
  type LoginRequest,
  type ProjectEvent,
  type ProjectSnapshot,
  type ProjectSummary,
  type Session,
  type AdminAccount,
  type AuthMessage,
  type BootstrapResponse,
  type CreateAccountRequest,
  type EmailAddressRequest,
  type EmailTokenRequest,
  type ManagedRegistrationRequest,
  type PasswordResetRequest,
  type SaveTelemetryPreferencesRequest,
  type TelemetryPreferences,
  type PublicAuthConfiguration,
} from '@mentat/contract';
import { v7 as uuidv7 } from 'uuid';

export class MentatApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'MentatApiError';
  }
}

export interface MentatClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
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

  async updateAccountStatus(accountId: string, input: AccountStatusRequest): Promise<AdminAccount> {
    return this.request(`/api/admin/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }, AdminAccountSchema);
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


  async createProject(input: CreateProjectRequest): Promise<AcceptedReceipt> {
    if (!Value.Check(CreateProjectRequestSchema, input)) {
      throw new TypeError('Invalid create-project command.');
    }
    return this.request('/api/projects', { method: 'POST', body: JSON.stringify(input) }, AcceptedReceiptSchema);
  }

  async listProjects(): Promise<readonly ProjectSummary[]> {
    return this.request('/api/projects', { method: 'GET' }, ProjectListSchema);
  }

  async getProject(projectId: string): Promise<ProjectSnapshot> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'GET' }, ProjectSnapshotSchema);
  }

  subscribeProject(
    projectId: string,
    after: number,
    onEvent: (event: ProjectEvent) => void,
    onError?: (error: Event) => void,
  ): EventSource {
    const source = new EventSource(
      `${this.baseUrl}/api/projects/${encodeURIComponent(projectId)}/events?after=${encodeURIComponent(String(after))}`,
      { withCredentials: true },
    );
    for (const type of ['project_creation_accepted', 'project_created', 'project_creation_failed'] as const) {
      source.addEventListener(type, (event) => {
        if (!(event instanceof MessageEvent)) {
          return;
        }
        const payload: unknown = JSON.parse(event.data);
        if (Value.Check(ProjectEventSchema, payload)) {
          onEvent(payload);
        } else {
          source.close();
          onError?.(new Event('invalid-event'));
        }
      });
    }
    source.onerror = (error) => onError?.(error);
    return source;
  }

  private async request<S extends TSchema>(path: string, init: RequestInit, schema: S): Promise<Static<S>> {
    const response = await this.fetcher(`${this.baseUrl}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...init.headers },
      credentials: 'include',
    });
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const errorPayload = Value.Check(ErrorResponseSchema, payload) ? payload : null;
      throw new MentatApiError(
        errorPayload?.message ?? 'Mentat request failed.',
        response.status,
        errorPayload?.error ?? 'request_failed',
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
