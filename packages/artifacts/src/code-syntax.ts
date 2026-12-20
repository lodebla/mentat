import { parse, type Node, type ExpressionStatement } from 'acorn';

// .js is CommonJS unless it needs module semantics. In particular import() is valid in a script,
// but import.meta, top-level await and static imports/exports require a module. QuickJS reports syntax errors.
export function isModule(content: string): boolean {
  try {
    parse(content, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true });
    return false;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    try { parse(content, { ecmaVersion: 'latest', sourceType: 'module' }); return true; }
    catch (moduleError) { if (moduleError instanceof SyntaxError) return false; throw moduleError; }
  }
}

/**
 * QuickJS reports only the last expression of a script. Keep the results of calls the test would discard,
 * without awaiting them in the middle of its synchronous assertions. No calls are evaluated by the host.
 * Do not change assignments, awaited promises or the receiver of a method. Lines still match the visible test.
 */
export function testBody(source: string): string {
  const tree = parse(source, { ecmaVersion: 'latest' });
  const ranges: Node[] = [];
  const pending: Node[] = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === 'ExpressionStatement') {
      const expression = (node as ExpressionStatement).expression;
      const value = expression.type === 'UnaryExpression' && expression.operator === 'void'
        ? expression.argument : expression;
      if (['CallExpression', 'NewExpression', 'ImportExpression', 'ChainExpression'].includes(value.type)) ranges.push(value);
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) { for (const item of child) if (item?.type) pending.push(item as Node); }
      else if (child?.type) pending.push(child as Node);
    }
  }
  const insertions = ranges.flatMap(({ start, end }) => [{ at: start, text: '__mentat_observe(' }, { at: end, text: ')' }]);
  let body = '(function (assert, __mentat_observe) {';
  let last = 0;
  for (const { at, text } of insertions.sort((a, b) => a.at - b.at)) {
    body += source.slice(last, at) + text;
    last = at;
  }
  return body + source.slice(last) + '\n})';
}
