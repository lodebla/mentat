import { relative, resolve } from 'node:path';
import ts from 'typescript';
import type { SqlHelper } from './helpers';

/**
 * Every place in the scanned files where SQL reaches `pg`, with what can be proven about it before asking Postgres.
 *
 * A site is a call of a `pg` `query` method (recognised by its declaration in the `pg` typings, whatever the receiver: Pool, Client,
 * PoolClient, a `Pick<…, 'query'>`), a call of a registered SQL helper (recognised by declaration), or a use of either that is not a
 * direct call (`client.query.bind(…)`, `const { query } = client`, a helper passed as a value): such a use is always unchecked.
 *
 * The SQL text is taken only when its runtime value is provable: literals, templates and `+` of provable parts, both branches of `?:`,
 * `const` variables (also imported), enum members, small functions with a single returned expression whose arguments are provable, and
 * expressions whose TypeScript type is a finite union of string or number literals (a parameter `column: 'a' | 'b'`). Anything else
 * (a `let`, a property of a mutable object, a call, a spread, a config object with spreads, an untyped receiver) leaves the site unchecked
 * with the reason; a plausible initializer is never substituted.
 */

export type SqlSpec =
  /** `rowTexts`: the SQL whose columns are the rows, when it is not the statement sent (a helper's cursor yields its argument's rows). */
  | { readonly status: 'resolved'; readonly texts: readonly string[]; readonly rowTexts?: readonly string[] }
  /** Inside a registered helper: the SQL is its SQL parameter, checked at each caller. */
  | { readonly status: 'forwarded'; readonly helper: string }
  | { readonly status: 'unchecked'; readonly reason: string };

export type ParamsSpec =
  | { readonly status: 'known'; readonly count: number; readonly types: readonly (ts.Type | undefined)[] }
  | { readonly status: 'unchecked'; readonly reason: string };

export type RowSpec =
  | { readonly status: 'typed'; readonly type: ts.Type }
  | { readonly status: 'columns'; readonly names: readonly string[] }
  /** No row type is claimed (`any`, `unknown`, no rows). */
  | { readonly status: 'none' }
  | { readonly status: 'unchecked'; readonly reason: string };

export interface Site {
  readonly file: string;
  readonly line: number;
  /** The enclosing declarations (`Class.method`, `CATEGORIES.files`), stable across line moves: the key of the baseline. */
  readonly scope: string;
  /** `query`, the helper's name, or `reference` for a use that is not a call. */
  readonly via: string;
  readonly node: ts.Node;
  readonly sql: SqlSpec;
  readonly params: ParamsSpec;
  readonly row: RowSpec;
}

/** A registered helper the program does not declare as described: the registry is stale. */
export class HelperRegistryError extends Error {}

export interface ProgramInput {
  readonly root: string;
  /** Absolute paths of the files to scan; their imports are loaded for types. */
  readonly files: readonly string[];
  /** Absolute path → content that replaces (or adds) a file, for the regression tests. */
  readonly overrides?: ReadonlyMap<string, string>;
}

export function createProgram({ root, files, overrides }: ProgramInput): ts.Program {
  const configPath = resolve(root, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const host = ts.createCompilerHost(options, true);
  if (overrides?.size) {
    const { fileExists, readFile, getSourceFile } = host;
    host.fileExists = (name) => overrides.has(resolve(name)) || fileExists.call(host, name);
    host.readFile = (name) => overrides.get(resolve(name)) ?? readFile.call(host, name);
    host.getSourceFile = (name, language, onError, create) => {
      const text = overrides.get(resolve(name));
      return text === undefined ? getSourceFile.call(host, name, language, onError, create) : ts.createSourceFile(name, text, language, true);
    };
  }
  return ts.createProgram({ rootNames: [...files], options, host });
}

const MAX_VARIANTS = 64;
const MAX_DEPTH = 24;
const PG_TYPINGS = /[\\/]node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?@types[\\/]pg[\\/]/;
/** Where a helper's SQL parameter goes in the text it sends; no source text contains it. */
const CALLER_SQL = '\u0000caller SQL\u0000';

class Unresolved {
  constructor(readonly reason: string) {}
}

export function inventory(program: ts.Program, input: { root: string; inScope(file: string): boolean; helpers: readonly SqlHelper[] }): Site[] {
  const checker = program.getTypeChecker();
  const helperBySymbol = new Map<ts.Symbol, SqlHelper>();
  const forwardedBy = new Map<ts.Symbol, string>();
  const helperNames = new Set(input.helpers.map((helper) => helper.name));
  const declarations = new Map<SqlHelper, { function: ts.FunctionLikeDeclaration; sql: ts.Symbol; identifiers: ReadonlyMap<ts.Symbol, string> }>();

  for (const helper of input.helpers) {
    const sourceFile = program.getSourceFile(resolve(input.root, helper.file));
    if (!sourceFile) continue;
    const declaration = topLevelFunction(sourceFile, helper.name);
    const sqlParameter = declaration?.function.parameters[helper.sql];
    if (!declaration || !sqlParameter || !ts.isIdentifier(sqlParameter.name)) {
      throw new HelperRegistryError(`${helper.file} declares no top-level function ${helper.name} with a SQL parameter at position ${helper.sql}`);
    }
    const symbol = checker.getSymbolAtLocation(declaration.name);
    const parameterSymbol = checker.getSymbolAtLocation(sqlParameter.name);
    if (!symbol || !parameterSymbol) throw new HelperRegistryError(`${helper.file}: no symbol for ${helper.name}`);
    const identifiers = new Map<ts.Symbol, string>();
    for (const [name, value] of Object.entries(helper.identifiers ?? {})) {
      const variable = constInside(declaration.function, name);
      const variableSymbol = variable && checker.getSymbolAtLocation(variable);
      if (!variableSymbol) throw new HelperRegistryError(`${helper.file}: ${helper.name} declares no const ${name} for its identifiers`);
      identifiers.set(variableSymbol, value);
    }
    helperBySymbol.set(symbol, helper);
    forwardedBy.set(parameterSymbol, helper.name);
    declarations.set(helper, { function: declaration.function, sql: parameterSymbol, identifiers });
  }

  const symbolOf = (node: ts.Node): ts.Symbol | undefined => {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };

  // A helper can be imported or re-exported under another name: every local name that resolves to one is watched too.
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) continue;
    for (const statement of sourceFile.statements) {
      const names: ts.ModuleExportName[] = [];
      if (ts.isImportDeclaration(statement) && statement.importClause) {
        const clause = statement.importClause;
        if (clause.name) names.push(clause.name);
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) names.push(...clause.namedBindings.elements.map((element) => element.name));
      } else if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        names.push(...statement.exportClause.elements.map((element) => element.name));
      }
      for (const name of names) {
        const symbol = symbolOf(name);
        if (symbol && helperBySymbol.has(symbol)) helperNames.add(name.text);
      }
    }
  }

  const isPgQuery = (symbol: ts.Symbol | undefined): boolean =>
    !!symbol?.declarations?.some((declaration) => PG_TYPINGS.test(declaration.getSourceFile().fileName) && symbol.name === 'query');

  const literalValues = (node: ts.Node): string[] | undefined => literalsOf(checker.getTypeAtLocation(node));

  const assignedParameters = new Map<ts.Symbol, boolean>();
  /** Whether `symbol` (a parameter) is the target of an assignment anywhere in `scope`, nested functions included. */
  const isAssignedIn = (symbol: ts.Symbol, scope: ts.Node): boolean => {
    const known = assignedParameters.get(symbol);
    if (known !== undefined) return known;
    const visit = (node: ts.Node): boolean =>
      (ts.isIdentifier(node) && isAssignmentTarget(node) && checker.getSymbolAtLocation(node) === symbol) || !!ts.forEachChild(node, visit);
    const assigned = visit(scope);
    assignedParameters.set(symbol, assigned);
    return assigned;
  };

  const forwardedHelper = (node: ts.Node): string | undefined => {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      const helper = symbol && forwardedBy.get(symbol);
      if (helper) return helper;
    }
    return ts.forEachChild(node, forwardedHelper);
  };

  const combine = (left: readonly string[], right: readonly string[]): string[] => {
    if (left.length * right.length > MAX_VARIANTS) throw new Unresolved(`more than ${MAX_VARIANTS} variants of the text`);
    return left.flatMap((a) => right.map((b) => a + b));
  };

  type Env = ReadonlyMap<ts.Symbol, readonly string[]>;

  const texts = (node: ts.Expression, env: Env, depth: number): readonly string[] => {
    if (depth > MAX_DEPTH) throw new Unresolved('text built too deep');
    const next = (expression: ts.Expression, scope: Env = env) => texts(expression, scope, depth + 1);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)
      || ts.isTypeAssertionExpression(node)) {
      // The runtime value is the inner expression's; an asserted type proves nothing.
      return next(node.expression);
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
    if (ts.isNumericLiteral(node)) return literalValues(node) ?? unresolved('number literal');
    if (ts.isTemplateExpression(node)) {
      let variants: readonly string[] = [node.head.text];
      for (const span of node.templateSpans) variants = combine(combine(variants, next(span.expression)), [span.literal.text]);
      return variants;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      if (!(checker.getTypeAtLocation(node).flags & ts.TypeFlags.StringLike)) throw new Unresolved('numeric + in the text');
      return combine(next(node.left), next(node.right));
    }
    if (ts.isConditionalExpression(node)) return [...next(node.whenTrue), ...next(node.whenFalse)];
    if (ts.isIdentifier(node)) {
      const symbol = symbolOf(node);
      if (!symbol) throw new Unresolved(`unknown identifier ${node.text}`);
      const bound = env.get(symbol);
      if (bound) return bound;
      const declaration = symbol.valueDeclaration;
      // A reassignable binding may hold another value by the time pg sends it, whatever TypeScript narrowed it to here.
      if (declaration && (ts.isVariableDeclaration(declaration) || ts.isBindingElement(declaration))
        && !(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)) {
        throw new Unresolved('mutable variable');
      }
      if (declaration && ts.isParameter(declaration) && isAssignedIn(symbol, declaration.parent)) throw new Unresolved('parameter assigned in its function');
      if (declaration && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer) {
        return next(declaration.initializer, new Map());
      }
      const literal = literalValues(node);
      if (literal) return literal;
      if (declaration && ts.isParameter(declaration)) throw new Unresolved('function parameter');
      if (declaration && (ts.isVariableDeclaration(declaration) || ts.isBindingElement(declaration))) throw new Unresolved('destructured or declared variable');
      throw new Unresolved('value not proven constant');
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const constant = checker.getConstantValue(node);
      if (constant !== undefined) return [String(constant)];
      // The declared type of the property, not the narrowed one: an assignment elsewhere may have changed it since the narrowing.
      const name = propertyName(node);
      const property = name === undefined ? undefined : checker.getPropertyOfType(checker.getTypeAtLocation(node.expression), name);
      const values = property ? literalsOf(checker.getTypeOfSymbol(property)) : name === undefined ? literalValues(node) : undefined;
      return values ?? unresolved('property not proven constant');
    }
    if (ts.isCallExpression(node)) {
      const inlined = inline(node, env, depth);
      if (inlined) return inlined;
      return literalValues(node) ?? unresolved('built by a function call');
    }
    if (ts.isTaggedTemplateExpression(node)) throw new Unresolved('tagged template');
    return literalValues(node) ?? unresolved(`unsupported expression (${ts.SyntaxKind[node.kind]})`);
  };

  /** `const iso = (column: string) => \`to_char(${column} …)\``: the body evaluated with the provable arguments bound. */
  const inline = (call: ts.CallExpression, env: Env, depth: number): readonly string[] | undefined => {
    const declaration = symbolOf(call.expression)?.valueDeclaration;
    let fn: ts.SignatureDeclaration & { body?: ts.ConciseBody } | undefined;
    if (declaration && ts.isFunctionDeclaration(declaration)) fn = declaration;
    else if (declaration && ts.isVariableDeclaration(declaration) && ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const && declaration.initializer
      && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) fn = declaration.initializer;
    if (!fn?.body) return undefined;
    const body = !ts.isBlock(fn.body) ? fn.body
      : fn.body.statements.length === 1 && ts.isReturnStatement(fn.body.statements[0]!) ? fn.body.statements[0].expression : undefined;
    if (!body || fn.parameters.length !== call.arguments.length) return undefined;
    const scope = new Map(env);
    try {
      for (const [index, parameter] of fn.parameters.entries()) {
        const argument = call.arguments[index]!;
        if (parameter.dotDotDotToken || !ts.isIdentifier(parameter.name) || ts.isSpreadElement(argument)) return undefined;
        const symbol = checker.getSymbolAtLocation(parameter.name);
        if (!symbol) return undefined;
        scope.set(symbol, texts(argument, env, depth + 1));
      }
      return texts(body, scope, depth + 1);
    } catch (error) {
      if (error instanceof Unresolved) return undefined;
      throw error;
    }
  };

  const sqlOf = (node: ts.Expression | undefined): SqlSpec => {
    if (!node) return { status: 'unchecked', reason: 'no SQL argument' };
    const helper = forwardedHelper(node);
    if (helper) return { status: 'forwarded', helper };
    try {
      return { status: 'resolved', texts: [...new Set(texts(node, new Map(), 0))] };
    } catch (error) {
      if (error instanceof Unresolved) return { status: 'unchecked', reason: error.reason };
      throw error;
    }
  };

  const paramsOf = (node: ts.Expression | undefined): ParamsSpec => {
    if (!node) return { status: 'known', count: 0, types: [] };
    const expression = skipOuter(node);
    if (!ts.isArrayLiteralExpression(expression)) return { status: 'unchecked', reason: 'parameters not written as an array at the call' };
    if (expression.elements.some(ts.isSpreadElement)) return { status: 'unchecked', reason: 'spread in the parameter array' };
    return { status: 'known', count: expression.elements.length, types: expression.elements.map((element) => checker.getTypeAtLocation(element)) };
  };

  const rowOf = (type: ts.Type | undefined): RowSpec => {
    if (!type) return { status: 'unchecked', reason: 'row type not found' };
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return { status: 'none' };
    if (dependsOnTypeParameter(type)) return { status: 'unchecked', reason: 'row type depends on a type parameter' };
    if (checker.isArrayType(type) || checker.isTupleType(type)) return { status: 'unchecked', reason: 'rows as arrays' };
    if (type.isUnion()) return { status: 'unchecked', reason: 'row type is a union' };
    if (checker.getPropertiesOfType(type).length === 0) return { status: 'unchecked', reason: 'row type without named properties' };
    return { status: 'typed', type };
  };

  /** The row type of a `pg` call, also when inferred from context: the element of `rows` in what the resolved signature returns. */
  const pgRow = (call: ts.CallExpression): RowSpec => {
    const signature = checker.getResolvedSignature(call);
    if (!signature) return { status: 'unchecked', reason: 'call signature not resolved' };
    const returned = checker.getAwaitedType(checker.getReturnTypeOfSignature(signature));
    const rows = returned && checker.getPropertyOfType(returned, 'rows');
    if (!rows) return { status: 'none' };
    return rowOf(checker.getIndexTypeOfType(checker.getTypeOfSymbolAtLocation(rows, call), ts.IndexKind.Number));
  };

  const isStringLike = (node: ts.Expression): boolean => {
    const type = checker.getTypeAtLocation(node);
    return (type.isUnion() ? type.types : [type]).every((part) => !!(part.flags & ts.TypeFlags.StringLike));
  };

  const sites: Site[] = [];
  const unchecked = (reason: string) => ({ status: 'unchecked', reason }) as const;

  const pgSite = (call: ts.CallExpression): Pick<Site, 'sql' | 'params' | 'row'> => {
    const [first, second] = call.arguments;
    if (call.arguments.some(ts.isSpreadElement)) return { sql: unchecked('spread arguments'), params: unchecked('spread arguments'), row: unchecked('spread arguments') };
    const values = second && !ts.isFunctionLike(skipOuter(second)) ? second : undefined;
    if (first && ts.isObjectLiteralExpression(skipOuter(first))) return configSite(call, skipOuter(first) as ts.ObjectLiteralExpression, values);
    if (!first || !isStringLike(first)) {
      const reason = first && checker.getTypeAtLocation(first).flags & ts.TypeFlags.Any ? 'SQL argument typed any'
        : first && checker.getPropertyOfType(checker.getTypeAtLocation(first), 'submit') ? 'submittable (cursor or stream)'
          : 'query config not written at the call';
      return { sql: unchecked(reason), params: unchecked(reason), row: unchecked(reason) };
    }
    return { sql: sqlOf(first), params: paramsOf(values), row: pgRow(call) };
  };

  const configSite = (call: ts.CallExpression, config: ts.ObjectLiteralExpression, values: ts.Expression | undefined): Pick<Site, 'sql' | 'params' | 'row'> => {
    const properties = new Map<string, ts.Expression>();
    for (const property of config.properties) {
      const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : undefined;
      const value = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
      if (name === undefined || value === undefined || properties.has(name)) {
        const reason = 'config object with spreads, methods or computed keys';
        return { sql: unchecked(reason), params: unchecked(reason), row: unchecked(reason) };
      }
      properties.set(name, value);
    }
    if (properties.has('submit')) return { sql: unchecked('submittable (cursor or stream)'), params: unchecked('submittable (cursor or stream)'), row: unchecked('submittable (cursor or stream)') };
    const row = properties.has('rowMode') ? unchecked('rowMode set in the config')
      : properties.has('types') ? unchecked('custom type parsers in the config') : pgRow(call);
    return { sql: sqlOf(properties.get('text')), params: paramsOf(values ?? properties.get('values')), row };
  };

  const helperSite = (call: ts.CallExpression, helper: SqlHelper): Pick<Site, 'sql' | 'params' | 'row'> => {
    if (call.arguments.some(ts.isSpreadElement)) return { sql: unchecked('spread arguments'), params: unchecked('spread arguments'), row: unchecked('spread arguments') };
    const params = 'argument' in helper.params ? paramsOf(call.arguments[helper.params.argument]) : { status: 'known', count: helper.params.count, types: [] } as const;
    let row: RowSpec;
    if ('columns' in helper.row) row = { status: 'columns', names: helper.row.columns };
    else {
      const node = call.typeArguments?.[helper.row.typeArgument];
      row = node ? rowOf(checker.getTypeFromTypeNode(node)) : unchecked('row type argument not written');
    }
    const sql = sqlOf(call.arguments[helper.sql]);
    if (sql.status !== 'resolved') return { sql, params, row };
    const wrapping = wrappingOf(helper);
    if ('reason' in wrapping) return { sql: unchecked(wrapping.reason), params, row };
    try {
      const statements = [...new Set(compose(sql.texts, wrapping.texts))];
      return { sql: { status: 'resolved', texts: statements, rowTexts: helper.rowsFrom === 'argument' ? sql.texts : undefined }, params, row };
    } catch (error) {
      if (error instanceof Unresolved) return { sql: unchecked(error.reason), params, row };
      throw error;
    }
  };

  /** The SQL argument of a call that sends SQL: a `pg` query call (its text, also in a config literal) or a registered helper call. */
  const sentSqlOf = (call: ts.CallExpression): { readonly expression: ts.Expression; readonly helper?: SqlHelper } | undefined => {
    const callee = skipOuter(call.expression);
    if ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) && propertyName(callee) === 'query') {
      if (!isPgQuery(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(callee) ? callee.name : callee.argumentExpression))) return undefined;
      const first = call.arguments[0] && skipOuter(call.arguments[0]);
      if (!first || !ts.isObjectLiteralExpression(first)) return first ? { expression: first } : undefined;
      const text = first.properties.find((property) => ts.isPropertyAssignment(property) && propertyKey(property.name) === 'text');
      return text && ts.isPropertyAssignment(text) ? { expression: text.initializer } : undefined;
    }
    const name = ts.isIdentifier(callee) ? callee : ts.isPropertyAccessExpression(callee) ? callee.name : undefined;
    const helper = name && helperNames.has(name.text) ? helperBySymbol.get(symbolOf(name)!) : undefined;
    const argument = helper && call.arguments[helper.sql];
    return helper && argument ? { expression: argument, helper } : undefined;
  };

  type Wrapping = { readonly texts: readonly string[] } | { readonly reason: string };
  const wrappings = new Map<SqlHelper, Wrapping | 'computing'>();

  /** The statements a helper sends, with `CALLER_SQL` where its SQL parameter goes. */
  const wrappingOf = (helper: SqlHelper): Wrapping => {
    const known = wrappings.get(helper);
    if (known === 'computing') return { reason: `${helper.name} reaches itself through registered helpers` };
    if (known) return known;
    wrappings.set(helper, 'computing');
    const wrapping = computeWrapping(helper);
    wrappings.set(helper, wrapping);
    return wrapping;
  };

  const computeWrapping = (helper: SqlHelper): Wrapping => {
    const declaration = declarations.get(helper);
    if (!declaration) return { reason: `${helper.name} not found in the program` };
    const sent: { readonly expression: ts.Expression; readonly helper?: SqlHelper }[] = [];
    const references: ts.Identifier[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const found = sentSqlOf(node);
        if (found) sent.push(found);
      }
      if (ts.isIdentifier(node) && !ts.isParameter(node.parent) && checker.getSymbolAtLocation(node) === declaration.sql) references.push(node);
      ts.forEachChild(node, visit);
    };
    if (declaration.function.body) visit(declaration.function.body);
    const contains = (outer: ts.Node, inner: ts.Node) => inner.pos >= outer.pos && inner.end <= outer.end;
    const sending = sent.filter(({ expression }) => references.some((reference) => contains(expression, reference)));
    if (!sending.length || references.some((reference) => !sending.some(({ expression }) => contains(expression, reference)))) {
      return { reason: `${helper.name} passes its SQL to code the checker does not follow` };
    }
    const env = new Map<ts.Symbol, readonly string[]>([[declaration.sql, [CALLER_SQL]], ...[...declaration.identifiers].map(([symbol, value]) => [symbol, [value]] as const)]);
    const statements: string[] = [];
    for (const { expression, helper: inner } of sending) {
      let variants: readonly string[];
      try {
        variants = texts(expression, env, 0);
      } catch (error) {
        if (error instanceof Unresolved) return { reason: `${helper.name} sends a text not static around its SQL: ${error.reason}` };
        throw error;
      }
      if (variants.some((variant) => !variant.includes(CALLER_SQL))) return { reason: `${helper.name} sends a text without its SQL` };
      if (inner) {
        const wrapping = wrappingOf(inner);
        if ('reason' in wrapping) return wrapping;
        try {
          variants = compose(variants, wrapping.texts);
        } catch (error) {
          if (error instanceof Unresolved) return { reason: error.reason };
          throw error;
        }
      }
      statements.push(...variants);
    }
    return { texts: statements };
  };

  /** Each statement of `wrappers` with each caller text in place of `CALLER_SQL`. */
  const compose = (callers: readonly string[], wrappers: readonly string[]): string[] => {
    if (callers.length * wrappers.length > MAX_VARIANTS) throw new Unresolved(`more than ${MAX_VARIANTS} variants of the text`);
    return wrappers.flatMap((wrapper) => callers.map((caller) => wrapper.split(CALLER_SQL).join(caller)));
  };

  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) continue;
    const file = relative(input.root, sourceFile.fileName).split('\\').join('/');
    if (!input.inScope(file)) continue;
    const add = (node: ts.Node, via: string, spec: Pick<Site, 'sql' | 'params' | 'row'>) => {
      sites.push({ file, line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1, scope: scopeOf(node), via, node, ...spec });
    };
    const reference = (node: ts.Node, what: string) => {
      const reason = `${what} used as a value, not called`;
      add(node, 'reference', { sql: unchecked(reason), params: unchecked(reason), row: unchecked(reason) });
    };

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = skipOuter(node.expression);
        const member = propertyName(callee);
        if (member === 'query' && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))) {
          const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee.argumentExpression;
          if (isPgQuery(checker.getSymbolAtLocation(name))) add(node, 'query', pgSite(node));
          else if (checker.getTypeAtLocation(callee.expression).flags & ts.TypeFlags.Any) {
            add(node, 'query', { sql: unchecked('receiver typed any'), params: unchecked('receiver typed any'), row: unchecked('receiver typed any') });
          }
        } else {
          const name = ts.isIdentifier(callee) ? callee : ts.isPropertyAccessExpression(callee) ? callee.name : undefined;
          const helper = name && helperNames.has(name.text) ? helperBySymbol.get(symbolOf(name)!) : undefined;
          if (helper) add(node, helper.name, helperSite(node, helper));
        }
      } else if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && propertyName(node) === 'query' && !isCallee(node)) {
        if (isPgQuery(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression))) reference(node, 'pg query method');
      } else if (ts.isBindingElement(node) && ((node.propertyName ?? node.name).getText(sourceFile) === 'query')) {
        const property = checker.getPropertyOfType(checker.getTypeAtLocation(node.parent), 'query');
        if (isPgQuery(property)) reference(node, 'pg query method');
      } else if (ts.isIdentifier(node) && helperNames.has(node.text) && !isCallee(node) && !isDeclarationName(node)) {
        const helper = helperBySymbol.get(symbolOf(node)!);
        if (helper) reference(node, `SQL helper ${helper.name}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return sites;
}

function literalsOf(type: ts.Type): string[] | undefined {
  const values: string[] = [];
  for (const part of type.isUnion() ? type.types : [type]) {
    if (part.isStringLiteral()) values.push(part.value);
    else if (part.isNumberLiteral()) values.push(String(part.value));
    else return undefined;
  }
  return values.length ? values : undefined;
}

/** `x = …`, `x += …`, `x++`, `[x] = …`, `({ x } = …)`, `for (x of …)`: the identifier receives a value. */
function isAssignmentTarget(identifier: ts.Identifier): boolean {
  let current: ts.Node = identifier;
  for (;;) {
    const parent = current.parent;
    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      return parent.left === current && operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
    }
    if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
      return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
    }
    if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) return parent.initializer === current;
    if (ts.isParenthesizedExpression(parent) || ts.isArrayLiteralExpression(parent) || ts.isObjectLiteralExpression(parent)
      || ts.isShorthandPropertyAssignment(parent) || ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent)
      || (ts.isPropertyAssignment(parent) && parent.initializer === current)) {
      current = parent;
      continue;
    }
    return false;
  }
}

/** The name of a `const` declared directly or nested inside `fn`. */
function constInside(fn: ts.FunctionLikeDeclaration, name: string): ts.Identifier | undefined {
  const visit = (node: ts.Node): ts.Identifier | undefined => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) return node.name;
    return ts.forEachChild(node, visit);
  };
  return ts.forEachChild(fn, visit);
}

function propertyKey(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

function unresolved(reason: string): never {
  throw new Unresolved(reason);
}

function skipOuter(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)) {
    current = current.expression;
  }
  return current;
}

function propertyName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return undefined;
}

/** `node` is what a call calls: `f(…)`, `x.f(…)` (for the name `f` or the access `x.f`). */
function isCallee(node: ts.Node): boolean {
  let current = node;
  if (ts.isIdentifier(current) && ts.isPropertyAccessExpression(current.parent) && current.parent.name === current) current = current.parent;
  while (ts.isParenthesizedExpression(current.parent) || ts.isNonNullExpression(current.parent)) current = current.parent;
  return ts.isCallExpression(current.parent) && current.parent.expression === current;
}

function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return ((ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent)) && parent.name === node)
    || ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isExportSpecifier(parent) || ts.isNamespaceImport(parent);
}

function dependsOnTypeParameter(type: ts.Type): boolean {
  if (type.flags & ts.TypeFlags.TypeParameter) return true;
  return (type.isUnionOrIntersection() && type.types.some(dependsOnTypeParameter));
}

function topLevelFunction(sourceFile: ts.SourceFile, name: string): { name: ts.Identifier; function: ts.FunctionLikeDeclaration } | undefined {
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name && statement.body) return { name: statement.name, function: statement };
    if (ts.isVariableStatement(statement) && ts.getCombinedNodeFlags(statement.declarationList) & ts.NodeFlags.Const) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer
          && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) {
          return { name: declaration.name, function: declaration.initializer };
        }
      }
    }
  }
  return undefined;
}

function scopeOf(node: ts.Node): string {
  const names: string[] = [];
  for (let current = node.parent; current; current = current.parent) {
    const name = 'name' in current ? (current as ts.NamedDeclaration).name : undefined;
    const named = ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current) || ts.isClassDeclaration(current) || ts.isClassExpression(current)
      || ts.isMethodDeclaration(current) || ts.isGetAccessorDeclaration(current) || ts.isSetAccessorDeclaration(current)
      || ts.isVariableDeclaration(current) || ts.isPropertyAssignment(current) || ts.isPropertyDeclaration(current);
    if (named && name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name))) names.push(name.text);
  }
  return names.reverse().join('.') || '<module>';
}
