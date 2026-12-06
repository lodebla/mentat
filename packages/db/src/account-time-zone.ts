import type { Pool, PoolClient } from 'pg';

type Queryable = Pool | PoolClient;

/** The refusal of a zone that is not an IANA name both this runtime and Postgres know. */
export const INVALID_TIME_ZONE_MESSAGE = 'The time zone must be an IANA name such as Europe/Rome.';

/**
 * TZ: the canonical spelling of an IANA zone name (`europe/rome` is `Europe/Rome`), or null when this runtime does not know it as one.
 * Offsets such as `+01:00`, which recent runtimes also accept, are not names and are refused.
 */
export function canonicalTimeZone(input: string): string | null {
  if (input.length === 0 || input.length > 64 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(input)) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: input }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/**
 * The zone as it is stored, or null when it is refused: an IANA name the runtime knows, that Postgres knows too, since the plan's day
 * is also read in SQL (`AT TIME ZONE`).
 */
export async function storableTimeZone(client: Queryable, input: string): Promise<string | null> {
  const zone = canonicalTimeZone(input);
  if (zone === null) return null;
  const known = await client.query<{ known: boolean }>('SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = $1) AS known', [zone]);
  return known.rows[0]!.known ? zone : null;
}

/** TZ: the account's zone, the only one (plan day and reminders); null when neither the browser nor the learner has set it yet. */
export async function readAccountTimeZone(client: Queryable, accountId: string): Promise<string | null> {
  return (await client.query<{ time_zone: string | null }>('SELECT time_zone FROM accounts WHERE id = $1', [accountId])).rows[0]?.time_zone ?? null;
}

export type SetAccountTimeZoneOutcome =
  | { readonly kind: 'applied'; readonly timeZone: string }
  | { readonly kind: 'invalid_request'; readonly message: string }
  | { readonly kind: 'not_found' };

/**
 * TZ: sets the account's zone. `onlyIfUnset` is the browser's zone sent at first access: it is saved only while the account has none, so
 * it never replaces the learner's choice, and two tabs sending it at once save it once. Returns the zone in force afterwards. The day's
 * plan is not touched: the new zone counts from the next day (`reviewPlanDay`).
 */
export async function setAccountTimeZone(
  client: Queryable,
  input: { readonly accountId: string; readonly timeZone: string; readonly onlyIfUnset?: boolean },
): Promise<SetAccountTimeZoneOutcome> {
  const zone = await storableTimeZone(client, input.timeZone);
  if (zone === null) return { kind: 'invalid_request', message: INVALID_TIME_ZONE_MESSAGE };
  const stored = await client.query<{ time_zone: string }>(
    `UPDATE accounts SET time_zone = CASE WHEN $3::boolean AND time_zone IS NOT NULL THEN time_zone ELSE $2 END
     WHERE id = $1 RETURNING time_zone`,
    [input.accountId, zone, input.onlyIfUnset === true],
  );
  const timeZone = stored.rows[0]?.time_zone;
  return timeZone === undefined ? { kind: 'not_found' } : { kind: 'applied', timeZone };
}
