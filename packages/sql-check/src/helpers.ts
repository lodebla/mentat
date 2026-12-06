/**
 * Project functions that receive SQL text and send it to `pg` themselves (see docs/development.md, «Controllo SQL»).
 *
 * A helper is identified by its declaration: the top-level function `name` declared in `file`. A call that resolves to that declaration
 * (directly or through imports) is checked like a `pg` call; a function with the same name elsewhere is not the helper. What the checker
 * describes at each call is the statement the helper really sends: the helper's own text (the SQL argument of its `pg` calls, or of the
 * registered helper it calls) with the caller's SQL in place of its SQL parameter. Those inner calls are reported as forwarded. When that
 * text is not static around the parameter, or the parameter reaches code other than such a call, the callers are unchecked. A helper used
 * other than by a direct call (passed or stored as a value) makes that use unchecked.
 */
export interface SqlHelper {
  /** Repository-relative path of the file that declares it. */
  readonly file: string;
  readonly name: string;
  /** Index of the argument that carries the SQL text. */
  readonly sql: number;
  /** The parameter values: the argument that carries them, or a fixed count the helper itself supplies. */
  readonly params: { readonly argument: number } | { readonly count: number };
  /** The row type: one of the call's explicit type arguments, or the column names the helper reads from every row. */
  readonly row: { readonly typeArgument: number } | { readonly columns: readonly string[] };
  /** Where those rows come from: the statement the helper sends, or the caller's SQL alone (a cursor the helper reads with `FETCH`). */
  readonly rowsFrom: 'statement' | 'argument';
  /**
   * `const` variables of the helper that hold a generated SQL identifier (a random cursor name), with the identifier the checker writes in
   * their place. An assumption reviewed here: the runtime value must be a valid identifier.
   */
  readonly identifiers?: Readonly<Record<string, string>>;
}

export const SQL_HELPERS: readonly SqlHelper[] = [
  // Server-side cursor: `DECLARE … CURSOR FOR ${sql}` with the params, then `FETCH` returns the rows typed `T`.
  { file: 'packages/db/src/data-export-categories.ts', name: 'rows', sql: 1, params: { argument: 2 }, row: { typeArgument: 0 }, rowsFrom: 'argument',
    identifiers: { cursor: 'export_cursor' } },
  // `rows<{ record: unknown }>(client, sql, [accountId])`: one parameter, the record read from the `record` column.
  { file: 'packages/db/src/data-export-categories.ts', name: 'jsonRecords', sql: 0, params: { count: 1 }, row: { columns: ['record'] }, rowsFrom: 'argument' },
];
