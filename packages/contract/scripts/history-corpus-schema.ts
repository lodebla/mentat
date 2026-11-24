// The history corpus (tests/fixtures/history-corpus) as the generator writes it and the corpus test reads it.
import type { TSchema } from '@sinclair/typebox';
import { Value, ValueErrorType } from '@sinclair/typebox/value';
import { ProjectEventSchema } from '../src/index';

export type CorpusJson = null | boolean | number | string | CorpusJson[] | { [key: string]: CorpusJson };

export interface CorpusEvent {
  readonly type: string;
  /** `full` (every optional field), `lean` (only the required ones) or `branch-N` (the N-th branch of every union). */
  readonly variant: string;
  readonly sessionId?: string;
  readonly causedBy?: string;
  readonly refs?: Record<string, string>;
  readonly supportDeleted?: boolean;
  /** Key of the payload in the epoch's `data`. */
  readonly data: string;
}

export interface CorpusEpoch {
  /** The merge of the integration branch whose contract allowed these facts. */
  readonly commit: string;
  readonly subject: string;
  readonly date: string;
  /** Migrations rewriting stored facts that existed at this merge: later ones ran over the facts this epoch wrote. */
  readonly dataMigrations: readonly string[];
  readonly data: Record<string, CorpusJson>;
  readonly events: readonly CorpusEvent[];
}

/** The errors of `value` against `schema`; a failed union reports the errors of its closest branch instead of «Expected union value». */
function explain(schema: TSchema, value: unknown, at: string): string[] {
  return [...Value.Errors(schema, value)].flatMap((error) => {
    const branches: TSchema[] | undefined = error.schema.anyOf;
    if (!branches || error.type !== ValueErrorType.Union) return [`${at}${error.path || '/'}: ${error.message}`];
    return branches.map((branch) => explain(branch, error.value, `${at}${error.path}`))
      .reduce((closest, errors) => (errors.length < closest.length ? errors : closest));
  });
}

/**
 * Why a stored fact fails the current schema of its type (diagnostics only). The fact is checked as stored, before the reading
 * path's normalizations: errors on fields those normalizations supply (`kind` of a session, `mode` of a review, removed selection
 * fields) are not the cause.
 */
export function currentSchemaErrors(event: { readonly type: string }): string[] {
  const branch = ProjectEventSchema.anyOf.find((candidate) => candidate.properties.type.const === event.type);
  if (!branch) return [`${event.type} is not a type of the current contract`];
  return explain(branch, event, '').slice(0, 6);
}
