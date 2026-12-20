import { fork } from 'node:child_process';
import { types } from 'node:util';

// §16.6: one plugin call, one fresh process (packages/artifacts/src/plugin-child.ts) with its own QuickJS instance. The host only checks
// and serializes plain JSON data; it never evaluates the handler. The result is untrusted: it is checked again before it is returned.
const MAX_SOURCE_BYTES = 32 * 1024;
const MAX_INPUT_BYTES = 128 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_DEPTH = 16;
const MAX_PROCESSES = 4;
/** Start of the process and of the interpreter, before the handler gets its arguments. */
const START_MILLISECONDS = 10_000;
/** The child stops the handler after one second of interpreter time; this bound also covers a native function that never yields. */
const RUN_MILLISECONDS = 3_000;
const CHILD_ARGUMENTS = ['--max-old-space-size=128', '--disallow-code-generation-from-strings', '--import', 'tsx'];
const GUEST_ERRORS = new Set(['plugin_invalid_source', 'plugin_exception', 'plugin_missing_result', 'plugin_invalid_output', 'plugin_output_too_large', 'plugin_timeout']);

let running = 0;

function childPath(): string {
  // Turbopack would emit new URL(..., import.meta.url) as a static asset, detached from the child's imports.
  return process.getBuiltinModule('node:module').createRequire(import.meta.url).resolve('../../artifacts/src/plugin-child.ts');
}

/** Plain JSON only: no accessor, proxy, symbol, `__proto__` key, class instance, sparse array, non-finite number or broken surrogate. */
function checkJson(value: unknown, depth: number): boolean {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.isWellFormed();
  if (typeof value !== 'object' || depth >= MAX_DEPTH || types.isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value)) {
    if (prototype !== Array.prototype || keys.length !== value.length + 1) return false;
    for (let index = 0; index < value.length; index += 1) {
      const property = Object.getOwnPropertyDescriptor(value, index);
      if (!property || !('value' in property) || !checkJson(property.value, depth + 1)) return false;
    }
    return true;
  }
  if (prototype !== Object.prototype && prototype !== null) return false;
  return keys.every((key) => {
    if (typeof key !== 'string' || key === '__proto__') return false;
    const property = Object.getOwnPropertyDescriptor(value, key)!;
    return 'value' in property && property.enumerable === true && checkJson(property.value, depth + 1);
  });
}

function readOutput(output: string): unknown {
  if (Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES) throw new Error('plugin_output_too_large');
  let value: unknown;
  try { value = JSON.parse(output); } catch { throw new Error('plugin_invalid_output'); }
  if (!checkJson(value, 0)) throw new Error('plugin_invalid_output');
  return value;
}

/**
 * Runs `source`, the text of a synchronous function expression, on `input` and returns its JSON result. At most `MAX_PROCESSES`
 * calls run at once: one more is refused at once (`plugin_busy`), and a slot is free again only once its process has ended.
 * Errors carry only a code: `plugin_unavailable` and `plugin_process_failed` are the process, the other codes are the call.
 */
export function runPlugin(source: string, input: unknown): Promise<unknown> {
  if (typeof source !== 'string' || !source.isWellFormed()) return Promise.reject(new Error('plugin_invalid_source'));
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) return Promise.reject(new Error('plugin_source_too_large'));
  if (!checkJson(input, 0)) return Promise.reject(new Error('plugin_invalid_input'));
  const inputText = JSON.stringify(input);
  if (Buffer.byteLength(inputText, 'utf8') > MAX_INPUT_BYTES) return Promise.reject(new Error('plugin_input_too_large'));
  if (running >= MAX_PROCESSES) return Promise.reject(new Error('plugin_busy'));

  running += 1;
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  let child: ReturnType<typeof fork>;
  try {
    child = fork(childPath(), [], { execArgv: CHILD_ARGUMENTS, env: { NODE_ENV: 'production' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json' });
  } catch {
    running -= 1;
    return Promise.reject(new Error('plugin_unavailable'));
  }
  let ready = false;
  let outcome: { value: unknown } | Error | undefined;
  let ended = false;
  // The outcome is fixed first and the process killed; the promise settles only after the process has ended and freed its slot.
  const conclude = (result: { value: unknown } | Error) => {
    if (outcome !== undefined) return;
    outcome = result;
    clearTimeout(timer);
    child.kill('SIGKILL');
  };
  const end = () => {
    if (ended) return;
    ended = true;
    running -= 1;
    clearTimeout(timer);
    const result = outcome ?? new Error(ready ? 'plugin_process_failed' : 'plugin_unavailable');
    if (result instanceof Error) reject(result);
    else resolve(result.value);
  };
  let timer = setTimeout(() => conclude(new Error('plugin_unavailable')), START_MILLISECONDS);
  child.once('error', () => {
    conclude(new Error(ready ? 'plugin_process_failed' : 'plugin_unavailable'));
    // A process that never started emits no `close`.
    if (child.pid === undefined) end();
  });
  // `close` comes after the exit and after the last message of the channel.
  child.once('close', end);
  child.on('message', (message: unknown) => {
    if (outcome !== undefined) return;
    if (!ready) {
      if (!message || typeof message !== 'object' || !('ready' in message) || message.ready !== true) return conclude(new Error('plugin_unavailable'));
      ready = true;
      clearTimeout(timer);
      timer = setTimeout(() => conclude(new Error('plugin_timeout')), RUN_MILLISECONDS);
      child.send({ source, input: inputText }, (error) => { if (error) conclude(new Error('plugin_process_failed')); });
    } else if (message && typeof message === 'object' && 'output' in message && typeof message.output === 'string') {
      try { conclude({ value: readOutput(message.output) }); } catch (error) { conclude(error as Error); }
    } else if (message && typeof message === 'object' && 'error' in message && typeof message.error === 'string' && GUEST_ERRORS.has(message.error)) {
      conclude(new Error(message.error));
    } else {
      conclude(new Error('plugin_process_failed'));
    }
  });
  return promise;
}
