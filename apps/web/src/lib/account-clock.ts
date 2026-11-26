import { accountNow } from '@mentat/db';
import type { WebRuntime } from './runtime';

/**
 * I23: the time of one account's learning: the instance clock moved by the account's test clock (a test account only, otherwise the
 * instance clock itself). Never used for what belongs to the instance or to the login (sessions, expiries, quotas, leases).
 */
export function learnerNow(state: WebRuntime, accountId: string): Promise<Date> {
  return accountNow(state.database.pool, accountId, state.clock.now());
}
