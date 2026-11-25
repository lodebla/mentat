import type { CostProvenance } from './invocation-cost';
import type { ProviderRole } from './provider-attempts';

/**
 * What a session and its roles consumed, read from the invocations already recorded (I09, spec «Costi»). Pure: no clock, no I/O.
 * A call counts under exactly one provenance; a cost that is not known (`unknown`, `unavailable`) is counted, never turned into zero and never added;
 * a subscription is an equivalent consumption kept apart from the money spent; cache tokens stay apart from input and output.
 */

export type CostAccessMode = 'api_key' | 'local' | 'subscription';

/** Token counts as the provider returned them; a field the provider did not return is absent. */
export interface CallTokens {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

/** One recorded call as stored: its outcome, the provenance and amount written when it settled, and the tokens returned. */
export interface RecordedCall {
  readonly callId: string;
  /** `null` for a call that does not belong to a session (pool preparation, roadmap, performance proposals). */
  readonly sessionId: string | null;
  readonly role: ProviderRole;
  readonly model: string | null;
  /** Version of pi-ai the model configuration was created with. */
  readonly piAiVersion: string | null;
  readonly accessMode: CostAccessMode | null;
  /** `rejected`, `configuration_error`, `failed`, `uncertain`, `received`, or `sending` for a call whose outcome was never settled. */
  readonly status: string;
  readonly provenance: CostProvenance | null;
  readonly usd: number | null;
  readonly tokens: CallTokens | null;
  readonly startedAt: string;
}

export interface CallCostView {
  readonly callId: string;
  readonly role: ProviderRole;
  readonly model: string | null;
  readonly piAiVersion: string | null;
  readonly accessMode: CostAccessMode | null;
  readonly status: string;
  readonly provenance: CostProvenance;
  /** `null` is «non noto» (`unknown`) or «non disponibile» (`unavailable`): never zero. Zero is only `not_executed`. */
  readonly usd: number | null;
  readonly tokens: CallTokens | null;
  readonly startedAt: string;
}

export interface TokenTotals {
  /** Calls that returned any token count. */
  readonly callsReporting: number;
  /** `null`: no call returned this count. Never a placeholder zero. */
  readonly input: number | null;
  readonly output: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
}

export interface CostBreakdown {
  readonly calls: number;
  /** How many calls are under each provenance (all keys present). */
  readonly byProvenance: Readonly<Record<CostProvenance, number>>;
  /**
   * Provider-reported amounts plus catalogue estimates of pay-per-use calls (USD, no conversion). `null` when no call has a known cost: neither an amount,
   * an estimate nor a request that was certainly not executed.
   */
  readonly knownTotalUsd: number | null;
  /** Catalogue estimate of the subscription calls: an equivalent consumption, not money owed. `null` without any. */
  readonly subscriptionEquivalentUsd: number | null;
  /** `unknown` plus `unavailable`: the total does not include them. */
  readonly callsWithoutKnownCost: number;
  readonly tokens: TokenTotals;
}

export interface ModelUse {
  readonly model: string | null;
  readonly piAiVersion: string | null;
  readonly accessMode: CostAccessMode | null;
  readonly calls: number;
}

export interface RoleCost extends CostBreakdown {
  readonly role: ProviderRole;
  readonly models: readonly ModelUse[];
}

export interface SessionCost extends CostBreakdown {
  readonly roles: readonly RoleCost[];
  readonly callList: readonly CallCostView[];
}

export interface ProjectCosts {
  readonly sessions: readonly (SessionCost & { readonly sessionId: string })[];
  /** Calls of no session: the preparation of the pool, the roadmap and the performance proposals. */
  readonly outsideSessions: SessionCost;
}

const PROVENANCES: readonly CostProvenance[] = ['provider_reported', 'catalog_estimate', 'subscription_equivalent', 'not_executed', 'unavailable', 'unknown'];
const ROLE_ORDER: readonly ProviderRole[] = ['tutor', 'reviewer', 'solver', 'exercise_generator', 'roadmap_generator', 'artifact_generator', 'continuity_summary'];

/**
 * The cost of a call as it will be read: the stored provenance with an amount where one exists. A call recorded without provenance is `not_executed`
 * if it was certainly never executed and `unknown` otherwise; an amount missing under a provenance that needs it is `unknown`, never zero.
 */
export function costOfRecordedCall(call: Pick<RecordedCall, 'status' | 'provenance' | 'usd'>): { readonly provenance: CostProvenance; readonly usd: number | null } {
  const { provenance, usd, status } = call;
  if (provenance === null) return status === 'rejected' || status === 'configuration_error' ? { provenance: 'not_executed', usd: 0 } : { provenance: 'unknown', usd: null };
  if (provenance === 'not_executed') return { provenance, usd: 0 };
  if (provenance === 'unknown' || provenance === 'unavailable') return { provenance, usd: null };
  return usd === null ? { provenance: 'unknown', usd: null } : { provenance, usd };
}

const sumOf = (values: readonly (number | undefined)[]): number | null => {
  const present = values.filter((value): value is number => value !== undefined);
  return present.length === 0 ? null : present.reduce((sum, value) => sum + value, 0);
};

function breakdownOf(calls: readonly CallCostView[]): CostBreakdown {
  const count = (provenance: CostProvenance) => calls.filter((call) => call.provenance === provenance).length;
  const byProvenance = Object.fromEntries(PROVENANCES.map((provenance) => [provenance, count(provenance)])) as Record<CostProvenance, number>;
  const amount = (...provenances: CostProvenance[]) => calls.filter((call) => provenances.includes(call.provenance)).reduce((sum, call) => sum + (call.usd ?? 0), 0);
  const reporting = calls.filter((call) => call.tokens !== null);
  return {
    calls: calls.length,
    byProvenance,
    knownTotalUsd: byProvenance.provider_reported + byProvenance.catalog_estimate + byProvenance.not_executed === 0 ? null : amount('provider_reported', 'catalog_estimate'),
    subscriptionEquivalentUsd: byProvenance.subscription_equivalent === 0 ? null : amount('subscription_equivalent'),
    callsWithoutKnownCost: byProvenance.unknown + byProvenance.unavailable,
    tokens: {
      callsReporting: reporting.length,
      input: sumOf(reporting.map((call) => call.tokens!.input)),
      output: sumOf(reporting.map((call) => call.tokens!.output)),
      cacheRead: sumOf(reporting.map((call) => call.tokens!.cacheRead)),
      cacheWrite: sumOf(reporting.map((call) => call.tokens!.cacheWrite)),
    },
  };
}

function modelsOf(calls: readonly CallCostView[]): ModelUse[] {
  const uses = new Map<string, ModelUse>();
  for (const call of calls) {
    const key = JSON.stringify([call.model, call.piAiVersion, call.accessMode]);
    const current = uses.get(key);
    uses.set(key, { model: call.model, piAiVersion: call.piAiVersion, accessMode: call.accessMode, calls: (current?.calls ?? 0) + 1 });
  }
  return [...uses.values()];
}

function costOfGroup(calls: readonly CallCostView[]): SessionCost {
  const roles = ROLE_ORDER.flatMap((role) => {
    const own = calls.filter((call) => call.role === role);
    return own.length === 0 ? [] : [{ role, ...breakdownOf(own), models: modelsOf(own) }];
  });
  return { ...breakdownOf(calls), roles, callList: calls };
}

function viewOf(call: RecordedCall): CallCostView {
  const cost = costOfRecordedCall(call);
  return { callId: call.callId, role: call.role, model: call.model, piAiVersion: call.piAiVersion, accessMode: call.accessMode, status: call.status, provenance: cost.provenance, usd: cost.usd, tokens: call.tokens, startedAt: call.startedAt };
}

/**
 * Groups the recorded calls of a project by session (in order of first call) and, inside each, by role. A call is read once: its session is the one that owns it,
 * and a call of no session is not spread over the sessions.
 */
export function summariseProjectCosts(calls: readonly RecordedCall[]): ProjectCosts {
  const views = calls.map((call) => ({ sessionId: call.sessionId, view: viewOf(call) }));
  const sessionIds = [...new Set(views.flatMap(({ sessionId }) => sessionId === null ? [] : [sessionId]))];
  return {
    sessions: sessionIds.map((sessionId) => ({ sessionId, ...costOfGroup(views.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.view)) })),
    outsideSessions: costOfGroup(views.filter((entry) => entry.sessionId === null).map((entry) => entry.view)),
  };
}

export interface CostTotals extends CostBreakdown {
  readonly roles: readonly RoleCost[];
}

/** Every call given, read once, by role (I11: all of the owner's projects together): the breakdown of a session, without the list of calls. */
export function summariseCalls(calls: readonly RecordedCall[]): CostTotals {
  const views = calls.map(viewOf);
  return { ...breakdownOf(views), roles: costOfGroup(views).roles };
}
