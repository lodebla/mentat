import { randomUUID } from 'node:crypto';
import {
  TelemetryInformationVersion,
  type SaveTelemetryPreferencesRequest,
  type TelemetryDecision,
  type TelemetryPreferences,
} from '@mentat/contract';
import { isMinorBirthYear } from './auth';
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
}

interface DecisionRecord {
  readonly decision: TelemetryDecision;
  readonly current: boolean;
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
            d.enabled, d.destination, d.information_version, d.decided_at
     FROM accounts a
     LEFT JOIN LATERAL (
       SELECT DISTINCT ON (scope, level)
              id, scope, account_id, author_account_id, level, enabled,
              destination, information_version, decided_at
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

  const isMinor = isMinorBirthYear(account.birth_year, now);
  const isTestAccount = account.is_test;
  const latest = new Map<string, DecisionRecord>();
  for (const row of result.rows) {
    if (!row.decision_id || !row.scope || !row.level || !row.author_account_id || !row.decided_at) continue;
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
    latest.set(`${decision.scope}:${decision.level}`, {
      decision,
      current: decision.destination === runtime.telemetryDestination &&
        decision.informationVersion === TelemetryInformationVersion,
    });
  }

  const defaultChoice = (scope: 'instance' | 'account', level: TelemetryDecision['level']): boolean => {
    if (scope === 'account' && (isMinor || isTestAccount) && level !== 'diagnostics') return false;
    return level !== 'content';
  };
  const choice = (scope: 'instance' | 'account', level: TelemetryDecision['level']): boolean => {
    const stored = latest.get(`${scope}:${level}`);
    return stored?.current ? stored.decision.enabled : defaultChoice(scope, level);
  };
  const decisionIsCurrent = (scope: 'instance' | 'account', level: TelemetryDecision['level']): boolean =>
    latest.get(`${scope}:${level}`)?.current === true;
  const selfHosted = runtime.auth.deploymentMode === 'self-hosted';
  const requiredDecisions: ReadonlyArray<readonly ['instance' | 'account', TelemetryDecision['level']]> = selfHosted
    ? [['instance', 'diagnostics'], ['instance', 'quality'], ['instance', 'content'], ['account', 'quality'], ['account', 'content']]
    : [['account', 'diagnostics'], ['account', 'quality'], ['account', 'content']];
  const requiresChoice = account.birth_year === null || requiredDecisions.some(([scope, level]) => !decisionIsCurrent(scope, level));
  const destinationReady = runtime.telemetryDestination !== null;
  const authorized = {
    diagnostics: !requiresChoice && destinationReady && choice(selfHosted ? 'instance' : 'account', 'diagnostics'),
    quality: !requiresChoice && destinationReady && !isMinor && !isTestAccount &&
      choice(selfHosted ? 'instance' : 'account', 'quality') && choice('account', 'quality'),
    content: !requiresChoice && destinationReady && !isMinor && !isTestAccount &&
      choice(selfHosted ? 'instance' : 'account', 'content') && choice('account', 'content'),
  };

  return {
    deploymentMode: runtime.auth.deploymentMode,
    destination: runtime.telemetryDestination,
    informationVersion: TelemetryInformationVersion,
    purposes,
    isMinor,
    birthYearRequired: account.birth_year === null,
    isTestAccount,
    requiresChoice,
    canConfigureInstance: selfHosted && isAdmin,
    choices: {
      account: {
        diagnostics: selfHosted ? null : choice('account', 'diagnostics'),
        quality: choice('account', 'quality'),
        content: choice('account', 'content'),
      },
      instance: selfHosted
        ? {
            diagnostics: choice('instance', 'diagnostics'),
            quality: choice('instance', 'quality'),
            content: choice('instance', 'content'),
          }
        : null,
    },
    authorized,
    decisions: [...latest.values()].map(({ decision }) => decision),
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
          TelemetryInformationVersion,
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
