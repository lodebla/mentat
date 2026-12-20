import type { QuickJSContext, QuickJSRuntime } from 'quickjs-emscripten-core';
import { boundedQuickJS } from './bounded-quickjs';

// §16.6: the isolated process that runs one plugin handler. Started by `runPlugin` (packages/llm/src/plugin-runner.ts) for a single call:
// it receives the handler source and the arguments already serialized to JSON, both as strings, and never reads either as host JS.
// Compiling, calling and serializing all happen in a fresh QuickJS instance without host functions. The process then exits.
const HEAP_BYTES = 32 * 1024 * 1024;
const STACK_BYTES = 512 * 1024;
const CPU_MILLISECONDS = 1000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const GUEST_ERRORS = new Set(['plugin_invalid_source', 'plugin_exception', 'plugin_missing_result', 'plugin_invalid_output', 'plugin_output_too_large']);

// Fixed program of the host, evaluated inside the interpreter. It takes the intrinsics before the handler can alter them, returns "=" and
// the JSON text of the result, or one of the codes above. A handler that alters them can only spoil its own result: the host checks it again.
const GUEST = `(() => {
  'use strict';
  const source = globalThis.__mentat_source;
  const inputText = globalThis.__mentat_input;
  delete globalThis.__mentat_source;
  delete globalThis.__mentat_input;
  const objectPrototype = Object.prototype, arrayPrototype = Array.prototype, prototypeOf = Object.getPrototypeOf;
  const describe = Object.getOwnPropertyDescriptor, ownKeys = Reflect.ownKeys, isArray = Array.isArray;
  const quote = JSON.stringify, parse = JSON.parse, compile = eval;
  const LIMIT = ${MAX_OUTPUT_BYTES}, DEPTH = 16, invalid = {}, tooLarge = {};
  let size = 0;
  const grow = (text) => { size += text.length; if (size > LIMIT) throw tooLarge; return text; };
  const write = (value, depth) => {
    if (depth > DEPTH) throw invalid;
    if (value === null) return grow('null');
    switch (typeof value) {
      case 'boolean': return grow(value ? 'true' : 'false');
      case 'number': if (value !== value || value === Infinity || value === -Infinity) throw invalid; return grow(quote(value));
      case 'string': return grow(quote(value));
      case 'object': break;
      default: throw invalid;
    }
    const array = isArray(value);
    const prototype = prototypeOf(value);
    if (array ? prototype !== arrayPrototype : prototype !== objectPrototype && prototype !== null) throw invalid;
    const keys = ownKeys(value);
    let text = grow(array ? '[' : '{');
    if (array) {
      const length = value.length;
      if (keys.length !== length + 1) throw invalid;
      for (let index = 0; index < length; index += 1) {
        const property = describe(value, '' + index);
        if (property === undefined || !('value' in property)) throw invalid;
        text += (index ? grow(',') : '') + write(property.value, depth + 1);
      }
      return text + grow(']');
    }
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (typeof key !== 'string' || key === '__proto__') throw invalid;
      const property = describe(value, key);
      if (property === undefined || !('value' in property) || !property.enumerable) throw invalid;
      text += (index ? grow(',') : '') + grow(quote(key)) + grow(':') + write(property.value, depth + 1);
    }
    return text + grow('}');
  };
  let handler;
  try { handler = compile('(' + source + '\\n)'); } catch { return 'plugin_invalid_source'; }
  if (typeof handler !== 'function') return 'plugin_invalid_source';
  let result;
  try { result = handler(parse(inputText)); } catch { return 'plugin_exception'; }
  if (result === undefined) return 'plugin_missing_result';
  try { return '=' + write(result, 0); } catch (error) { return error === tooLarge ? 'plugin_output_too_large' : 'plugin_invalid_output'; }
})()`;

type Reply = { output: string } | { error: string };

const module = await boundedQuickJS(HEAP_BYTES);

function run(source: string, input: string): Reply {
  let interrupted = false;
  let deadline = Number.POSITIVE_INFINITY;
  let runtime: QuickJSRuntime | undefined;
  let context: QuickJSContext | undefined;
  try {
    runtime = module.newRuntime();
    runtime.setMemoryLimit(HEAP_BYTES);
    runtime.setMaxStackSize(STACK_BYTES);
    runtime.setInterruptHandler(() => (interrupted ||= performance.now() > deadline));
    const vm = context = runtime.newContext();
    for (const [name, text] of [['__mentat_source', source], ['__mentat_input', input]] as const) {
      const handle = vm.newString(text);
      vm.setProp(vm.global, name, handle);
      handle.dispose();
    }
    deadline = performance.now() + CPU_MILLISECONDS;
    const result = vm.evalCode(GUEST, 'plugin.js', { type: 'global' });
    if (result.error) {
      result.error.dispose();
      return { error: interrupted ? 'plugin_timeout' : 'plugin_exception' };
    }
    const text = vm.typeof(result.value) === 'string' ? vm.getString(result.value) : '';
    result.value.dispose();
    if (text.startsWith('=')) {
      const output = text.slice(1);
      return Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES ? { error: 'plugin_output_too_large' } : { output };
    }
    return { error: GUEST_ERRORS.has(text) ? text : 'plugin_exception' };
  } catch {
    // The memory cap of the WASM arena can also surface as a host exception: it is still a failure of the handler.
    return { error: interrupted ? 'plugin_timeout' : 'plugin_exception' };
  } finally {
    try { context?.dispose(); } catch { /* the process exits right after */ }
    try { runtime?.dispose(); } catch { /* the process exits right after */ }
  }
}

process.once('disconnect', () => process.exit(0));
process.once('message', (message: unknown) => {
  const reply = message && typeof message === 'object' && 'source' in message && typeof message.source === 'string' && 'input' in message && typeof message.input === 'string'
    ? run(message.source, message.input)
    : { error: 'plugin_invalid_request' };
  process.send?.(reply, undefined, {}, () => process.exit(0));
});
process.send?.({ ready: true });
