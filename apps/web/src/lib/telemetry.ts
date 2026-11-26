import { randomUUID } from 'node:crypto';
import type { SaveTelemetryPreferencesRequest, TelemetryDecision, TelemetryPreferences } from '@mentat/contract';
import { TELEMETRY_DECISIONS_LOCK } from '@mentat/db';
import { isMinorBirthYear, telemetryConsent, type TelemetryDecisionState } from '@mentat/engine';
import { telemetryInformationVersion } from '../../../../packages/instance/src/telemetry';
import type { WebRuntime } from './runtime.js';

const purposes = {
  diagnostics: 'Errori ed eccezioni, chiamate ai modelli fallite o scadute, argomenti non validi, lavori falliti, latenze, token e costi per ruolo e modello.',
  quality: 'Dati aggregati senza testi: esiti per esercizio e target, voti contestati, sblocchi con riserva, artefatti segnalati e misure di apprendimento; non viene esportata automaticamente la cronologia individuale Elo.',
  content: 'Risposte con verdetto, casi contestati con motivazione, trascrizioni delle sessioni ed esercizi e artefatti generati con esito di validazione, per gold set, valutazione e miglioramento dei modelli.',
} as const;

interface PreferenceRow {
  readonly birth_year: number | null;
  readonly is_test: boolean;
  readonly decision_id: string | null;
  readonly scope: 'instance' | 'account' | null;
  readonly account_id: string | null;
  readonly author_account_id: string | null;
  readonly level: 'diagnostics' | 'quality' | 'content' | null;
  readonly enabled: boolean | null;
  readonly destination: string | null;
  readonly information_version: string | null;
  readonly decided_at: Date | null;
  readonly content_seq: string | null;
}

export class TelemetryPolicyError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'TelemetryPolicyError';
  }
}

export async function readTelemetryPreferences(
  runtime: WebRuntime,
  accountId: string,
  isAdmin: boolean,
): Promise<TelemetryPreferences | null> {
  const now = runtime.clock.now();
  const result = await runtime.database.pool.query<PreferenceRow>(
    `SELECT a.birth_year, a.is_test,
            d.id AS decision_id, d.scope, d.account_id, d.author_account_id, d.level,
            d.enabled, d.destination, d.information_version, d.decided_at, d.content_seq
     FROM accounts a
     LEFT JOIN LATERAL (
       SELECT DISTINCT ON (scope, level)
              id, scope, account_id, author_account_id, level, enabled,
              destination, information_version, decided_at, content_seq
       FROM telemetry_decisions
       WHERE (scope = 'instance' AND account_id IS NULL)
          OR (scope = 'account' AND account_id = $1)
       ORDER BY scope, level, decided_at DESC, decision_order DESC
     ) d ON true
     WHERE a.id = $1`,
    [accountId],
  );
  const account = result.rows[0];
  if (!account) return null;

  const decisions: TelemetryDecision[] = [];
  const states: TelemetryDecisionState[] = [];
  for (const row of result.rows) {
    // The author is null once that account was deleted (F23): the decision still holds.
    if (!row.decision_id || !row.scope || !row.level || !row.decided_at) continue;
    const decision: TelemetryDecision = {
      scope: row.scope,
      accountId: row.account_id,
      authorAccountId: row.author_account_id,
      level: row.level,
      enabled: row.enabled ?? false,
      destination: row.destination,
      informationVersion: row.information_version ?? '',
      decidedAt: row.decided_at.toISOString(),
    };
    decisions.push(decision);
    states.push({ ...decision, order: Number(row.content_seq) });
  }
  const informationVersion = telemetryInformationVersion();
  const consent = telemetryConsent({
    deploymentMode: runtime.auth.deploymentMode, birthYear: account.birth_year, isTest: account.is_test, now,
    destination: runtime.telemetryDestination, informationVersion, decisions: states,
  });

  return {
    deploymentMode: runtime.auth.deploymentMode,
    destination: runtime.telemetryDestination,
    informationVersion,
    purposes,
    isMinor: consent.isMinor,
    birthYearRequired: account.birth_year === null,
    isTestAccount: account.is_test,
    requiresChoice: consent.requiresChoice,
    canConfigureInstance: runtime.auth.deploymentMode === 'self-hosted' && isAdmin,
    choices: consent.choices,
    authorized: consent.authorized,
    decisions,
  };
}

export async function saveTelemetryPreferences(
  runtime: WebRuntime,
  accountId: string,
  isAdmin: boolean,
  input: SaveTelemetryPreferencesRequest,
): Promise<TelemetryPreferences> {
  const client = await runtime.database.pool.connect();
  const now = runtime.clock.now();
  try {
    await client.query('BEGIN');
    // The decisions lock first, then the row of the account: the order every holder of both follows. The Quality work holds it (shared)
    // around its consent checks, so a revocation committed here is seen by every later reservation and confirmation (I14).
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [TELEMETRY_DECISIONS_LOCK]);
    const result = await client.query<{
      birth_year: number | null;
      is_test: boolean;
      is_admin: boolean;
    }>('SELECT birth_year, is_test, is_admin FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
    const account = result.rows[0];
    if (!account) throw new TelemetryPolicyError('account_not_found', 404, 'Account not found.');

    const birthYear = account.birth_year ?? input.birthYear ?? null;
    if (birthYear === null) {
      throw new TelemetryPolicyError('birth_year_required', 400, 'Enter your year of birth to continue.');
    }
    if (birthYear < 1900 || birthYear > now.getUTCFullYear()) {
      throw new TelemetryPolicyError('invalid_birth_year', 400, 'Enter a valid year of birth.');
    }
    if (account.birth_year !== null && input.birthYear !== undefined && input.birthYear !== account.birth_year) {
      throw new TelemetryPolicyError('birth_year_immutable', 409, 'The year of birth cannot be changed after it is recorded.');
    }

    if (runtime.auth.deploymentMode === 'managed') {
      if (input.instance !== undefined || input.account.diagnostics === undefined) {
        throw new TelemetryPolicyError('invalid_request', 400, 'Choose each telemetry level for this account.');
      }
    } else if (input.account.diagnostics !== undefined) {
      throw new TelemetryPolicyError('invalid_request', 400, 'Diagnostics is configured for the instance.');
    }
    if (input.instance !== undefined && (runtime.auth.deploymentMode !== 'self-hosted' || !isAdmin || !account.is_admin)) {
      throw new TelemetryPolicyError('forbidden', 403, 'Only the self-hosted instance administrator can configure instance telemetry.');
    }

    const isMinor = isMinorBirthYear(birthYear, now);
    if ((isMinor || account.is_test) && (input.account.quality || input.account.content)) {
      throw new TelemetryPolicyError('telemetry_restricted', 403, 'Quality and Content are unavailable for minors and test accounts.');
    }

    if (account.birth_year === null) {
      await client.query('UPDATE accounts SET birth_year = $2 WHERE id = $1 AND birth_year IS NULL', [accountId, birthYear]);
    }

    const decisions: Array<{
      scope: 'instance' | 'account';
      level: TelemetryDecision['level'];
      enabled: boolean;
    }> = [];
    if (runtime.auth.deploymentMode === 'managed') {
      decisions.push(
        { scope: 'account', level: 'diagnostics', enabled: input.account.diagnostics ?? false },
        { scope: 'account', level: 'quality', enabled: input.account.quality },
        { scope: 'account', level: 'content', enabled: input.account.content },
      );
    } else {
      decisions.push(
        { scope: 'account', level: 'quality', enabled: input.account.quality },
        { scope: 'account', level: 'content', enabled: input.account.content },
      );
      if (input.instance) {
        decisions.push(
          { scope: 'instance', level: 'diagnostics', enabled: input.instance.diagnostics },
          { scope: 'instance', level: 'quality', enabled: input.instance.quality },
          { scope: 'instance', level: 'content', enabled: input.instance.content },
        );
      }
    }
    for (const decision of decisions) {
      await client.query(
        `INSERT INTO telemetry_decisions
           (id, scope, account_id, author_account_id, level, enabled, destination, information_version, decided_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          randomUUID(),
          decision.scope,
          decision.scope === 'account' ? accountId : null,
          accountId,
          decision.level,
          decision.enabled,
          runtime.telemetryDestination,
          telemetryInformationVersion(),
          now,
        ],
      );
    }
    await client.query("SELECT pg_notify('mentat_diagnostics_invalidated', '')");
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  const preferences = await readTelemetryPreferences(runtime, accountId, isAdmin);
  if (!preferences) throw new TelemetryPolicyError('account_not_found', 404, 'Account not found.');
  return preferences;
}

export async function authorizeTelemetry(
  runtime: WebRuntime,
  accountId: string,
  level: TelemetryDecision['level'],
  isAdmin: boolean,
): Promise<boolean> {
  const preferences = await readTelemetryPreferences(runtime, accountId, isAdmin);
  return preferences?.authorized[level] ?? false;
}
