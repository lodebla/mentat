import ts from 'typescript';
import { type Catalog, type JsCategory, paramRule, resultKind, typeName } from './catalog';
import type { Site } from './inventory';
import type { Describer, DescribedField } from './transport';

export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly code: 'sql' | 'param-count' | 'param-type' | 'row-missing' | 'row-type' | 'nullable';
  readonly message: string;
  /** Nullability from the catalog is advisory: printed, never blocking. */
  readonly blocking: boolean;
}

export type Part = 'sql' | 'arity' | 'rows';

export interface SiteResult {
  readonly site: Site;
  readonly sql: string;
  readonly arity: string;
  readonly rows: string;
  /** What could not be checked at this site: the baseline counts these. */
  readonly unchecked: readonly Part[];
}

type TsCategory = JsCategory | 'null' | 'undefined' | 'any';

function tsCategories(checker: ts.TypeChecker, type: ts.Type): Set<TsCategory> {
  const categories = new Set<TsCategory>();
  const visit = (current: ts.Type): void => {
    const flags = current.flags;
    if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) categories.add('any');
    else if (current.isUnion()) current.types.forEach(visit);
    else if (current.isIntersection()) {
      // A branded primitive (`string & { brand }`) is the primitive.
      const primitive = current.types.find((part) => part.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike));
      if (primitive) visit(primitive);
      else categories.add('object');
    } else if (flags & ts.TypeFlags.StringLike) categories.add('string');
    else if (flags & ts.TypeFlags.NumberLike) categories.add('number');
    else if (flags & ts.TypeFlags.BooleanLike) categories.add('boolean');
    else if (flags & ts.TypeFlags.BigIntLike) categories.add('bigint');
    else if (flags & ts.TypeFlags.Null) categories.add('null');
    else if (flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) categories.add('undefined');
    else if (flags & ts.TypeFlags.Never) return;
    else if (checker.isArrayType(current) || checker.isTupleType(current) || current.symbol?.name === 'ReadonlyArray') categories.add('array');
    else if (current.symbol?.name === 'Date') categories.add('Date');
    else if (current.symbol?.name === 'Buffer' || current.symbol?.name === 'Uint8Array') categories.add('Buffer');
    else categories.add('object');
  };
  visit(type);
  return categories;
}

const OBJECT_LIKE: ReadonlySet<JsCategory> = new Set(['object', 'array', 'Buffer']);

/**
 * Statements Postgres analyses at Parse (`transformStmt` in `src/backend/parser/analyze.c`): queries, `DECLARE … CURSOR FOR` (its query),
 * `EXPLAIN`, `CALL`. Every other statement is wrapped as a utility statement whose tables and columns are looked up only when it runs.
 * Transaction control is a utility statement too, but names no table, column or type: the grammar check of Parse is all there is to check.
 */
const ANALYSED_AT_PARSE = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'VALUES', 'TABLE', 'WITH', 'DECLARE', 'EXPLAIN', 'CALL',
  'BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'SAVEPOINT', 'RELEASE']);

/** By the first keyword of the statement, after comments, blanks and opening parentheses. */
export function analysedAtParse(text: string): boolean {
  const keyword = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()*([A-Za-z]+)/.exec(text)?.[1];
  return keyword !== undefined && ANALYSED_AT_PARSE.has(keyword.toUpperCase());
}

/** The categories of the elements of the array types in `type`, or undefined when a part of it is not an array. */
function elementCategories(checker: ts.TypeChecker, type: ts.Type): Set<TsCategory> | undefined {
  const categories = new Set<TsCategory>();
  for (const part of type.isUnion() ? type.types : [type]) {
    if (part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) continue;
    if (!checker.isArrayType(part) && !checker.isTupleType(part)) return undefined;
    for (const element of checker.getTypeArguments(part as ts.TypeReference)) tsCategories(checker, element).forEach((category) => categories.add(category));
  }
  return categories;
}

/** Asks Postgres about every resolved site and compares the answer with the parameters and the row type written in TypeScript. */
export async function checkSites(sites: readonly Site[], describer: Describer, catalog: Catalog, checker: ts.TypeChecker): Promise<{ results: SiteResult[]; findings: Finding[] }> {
  const results: SiteResult[] = [];
  const findings: Finding[] = [];
  for (const site of sites) {
    const report = (code: Finding['code'], message: string, blocking = true) => findings.push({ file: site.file, line: site.line, code, message, blocking });
    const unchecked = new Set<Part>();
    const pending = (part: Part, reason: string) => {
      unchecked.add(part);
      return `unchecked (${reason})`;
    };

    if (site.sql.status === 'forwarded') {
      results.push({ site, sql: `forwarded to the callers of ${site.sql.helper}`, arity: 'n/a', rows: 'n/a', unchecked: [] });
      continue;
    }
    if (site.sql.status === 'unchecked') {
      const sql = pending('sql', site.sql.reason);
      const arity = pending('arity', site.params.status === 'unchecked' ? site.params.reason : 'SQL not known');
      const rows = site.row.status === 'none' ? 'none' : pending('rows', site.row.status === 'unchecked' ? site.row.reason : 'SQL not known');
      results.push({ site, sql, arity, rows, unchecked: [...unchecked] });
      continue;
    }

    let sqlFailed = false;
    let multiStatement = false;
    let utility = false;
    let arityMismatch = false;
    let rowMismatch = false;
    let rowUnsupported: string | undefined;
    const described: { text: string; params: readonly number[]; fields: readonly DescribedField[] }[] = [];
    for (const text of site.sql.texts) {
      const description = await describer.describe(text);
      if (description.ok) {
        // Parse accepted its syntax, but Postgres has not looked at its tables and columns: nothing more to compare.
        if (!analysedAtParse(text)) utility = true;
        else described.push({ text, ...description });
        continue;
      }
      // `pg` sends a text without parameters as a simple query, which may hold several statements; Parse refuses them.
      if (description.code === '42601' && /multiple commands/.test(description.message) && site.params.status === 'known' && site.params.count === 0) {
        multiStatement = true;
        continue;
      }
      sqlFailed = true;
      const near = description.position === undefined ? ''
        : ` near «${text.slice(Math.max(0, description.position - 20), description.position + 30).replace(/\s+/g, ' ').trim()}»`;
      report('sql', `Postgres: ${description.message}${near}${site.sql.texts.length > 1 ? ` (one of ${site.sql.texts.length} variants)` : ''}`);
    }

    // The rows of a helper's cursor are those of the caller's SQL, not of the statement it sends.
    let rowSources: readonly { readonly fields: readonly DescribedField[] }[] = described;
    if (site.sql.rowTexts && described.length) {
      const sources: { fields: readonly DescribedField[] }[] = [];
      for (const text of site.sql.rowTexts) {
        const description = await describer.describe(text);
        if (description.ok) sources.push(description);
        else rowUnsupported ??= `the SQL of the call alone is rejected: ${description.message}`;
      }
      rowSources = sources;
    }
    for (const { params } of described) {
      if (site.params.status !== 'known') break;
      if (site.params.count !== params.length) {
        arityMismatch = true;
        report('param-count', `SQL uses ${params.length} placeholder(s), the call passes ${site.params.count} value(s)`);
        continue;
      }
      params.forEach((oid, index) => {
        const type = site.params.status === 'known' ? site.params.types[index] : undefined;
        if (!type) return;
        const rule = paramRule(catalog, oid);
        if (rule.kind !== 'rule') return;
        const categories = tsCategories(checker, type);
        if (categories.has('any')) return;
        const rejected = [...categories].filter((category): category is JsCategory =>
          category !== 'any' && category !== 'null' && category !== 'undefined' && !rule.accepts.has(category));
        if (!rejected.length) return;
        arityMismatch = true;
        const why = rejected.some((category) => rule.runtimeInvalid.has(category))
          ? 'pg would send text Postgres cannot read as this type' : 'project policy';
        report('param-type', `$${index + 1}: ${checker.typeToString(type)} passed where Postgres expects ${typeName(catalog, oid)} (${why})`);
      });
    }

    for (const { fields } of rowSources) {
      const byName = new Map(fields.map((field) => [field.name, field]));
      const returned = fields.length ? fields.map((field) => field.name).join(', ') : 'no columns';
      if (site.row.status === 'columns') {
        for (const name of site.row.names) {
          if (byName.has(name)) continue;
          rowMismatch = true;
          report('row-missing', `the helper reads «${name}» but the query returns ${returned}`);
        }
      }
      if (site.row.status !== 'typed') continue;
      for (const property of checker.getPropertiesOfType(site.row.type)) {
        const field = byName.get(property.name);
        if (!field) {
          if (property.flags & ts.SymbolFlags.Optional) continue;
          rowMismatch = true;
          report('row-missing', `row type declares «${property.name}» but the query returns ${returned}`);
          continue;
        }
        const declared = checker.getTypeOfSymbolAtLocation(property, site.node);
        const categories = tsCategories(checker, declared);
        if (categories.has('any')) continue;
        const kind = resultKind(catalog, field.dataTypeID);
        if (kind.kind === 'unsupported') {
          rowUnsupported ??= `«${property.name}»: ${kind.reason}`;
          continue;
        }
        if (kind.kind === 'value') {
          const values = [...categories].filter((category) => category !== 'null' && category !== 'undefined');
          const accepted = values.includes(kind.category) || (OBJECT_LIKE.has(kind.category) && values.includes('object'));
          if (!accepted) {
            rowMismatch = true;
            report('row-type', `«${property.name}» is declared ${checker.typeToString(declared)} but ${typeName(catalog, field.dataTypeID)} arrives from pg as ${kind.category}`);
          } else if (kind.category === 'array' && values.includes('array') && !values.includes('object')) {
            const elements = elementCategories(checker, declared);
            const element = kind.element;
            // Compared only for array types whose elements do not take any value.
            if (elements && !elements.has('any') && element?.kind !== 'json') {
              if (!element || element.kind === 'unsupported') {
                rowUnsupported ??= `«${property.name}»: ${element?.reason ?? 'array elements of unknown category'}`;
              } else if (elements.has('array')) {
                rowUnsupported ??= `«${property.name}»: nested arrays (Postgres types do not carry their dimensions)`;
              } else if (!elements.has(element.category) && !(OBJECT_LIKE.has(element.category) && elements.has('object'))) {
                rowMismatch = true;
                report('row-type', `«${property.name}» is declared ${checker.typeToString(declared)} but ${typeName(catalog, field.dataTypeID)} elements arrive from pg as ${element.category}`);
              }
            }
          }
        }
        const nullable = field.tableID ? catalog.nullable.get(`${field.tableID}:${field.columnID}`) : undefined;
        if (nullable && !categories.has('null')) {
          report('nullable', `«${property.name}» is declared ${checker.typeToString(declared)} but its table column admits NULL (catalog only: the query may exclude it)`, false);
        }
      }
    }

    let sql: string;
    if (sqlFailed) sql = 'failed';
    else if (multiStatement) sql = pending('sql', 'several statements in one text');
    else if (utility) {
      unchecked.add('sql');
      sql = 'utility (not analysed by Postgres at Parse)';
    } else sql = 'checked';
    let arity: string;
    if (site.params.status === 'unchecked') arity = pending('arity', site.params.reason);
    else if (utility && !sqlFailed) arity = pending('arity', 'utility statement');
    else if (!described.length) arity = sqlFailed ? 'n/a' : pending('arity', 'several statements in one text');
    else arity = arityMismatch ? 'mismatch' : 'checked';
    let rows: string;
    if (site.row.status === 'none') rows = 'none';
    else if (site.row.status === 'unchecked') rows = pending('rows', site.row.reason);
    else if (utility && !sqlFailed) rows = pending('rows', 'utility statement');
    else if (!described.length) rows = sqlFailed ? 'n/a' : pending('rows', 'several statements in one text');
    else if (rowMismatch) rows = 'mismatch';
    else if (rowUnsupported) rows = pending('rows', rowUnsupported);
    else rows = 'checked';
    results.push({ site, sql, arity, rows, unchecked: [...unchecked] });
  }
  return { results, findings };
}
