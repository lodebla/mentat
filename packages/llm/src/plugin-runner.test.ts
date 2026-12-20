import { describe, expect, it } from 'vitest';
import { runPlugin } from './plugin-runner';
import { invokePlugin, PluginHostError } from './plugins';

const LOOP = 'function () { for (;;) {} }';

describe('plugin handlers in the isolated interpreter', () => {
  it('returns the JSON result of a pure transformation of the arguments', async () => {
    const source = 'function (input) { return { area: input.base * input.height / 2, labels: input.tags.map((tag) => tag.toUpperCase()), even: input.base % 2 === 0, none: null }; }';
    await expect(runPlugin(source, { base: 4, height: 3, tags: ['lato', 'altezza'] })).resolves.toEqual({ area: 6, labels: ['LATO', 'ALTEZZA'], even: true, none: null });
  });

  it('gives the handler no host capability and a fresh instance on every call', async () => {
    await expect(runPlugin('function () { globalThis.leaked = 1; return true; }', {})).resolves.toBe(true);
    const probe = "function () { return ['process', 'require', 'fetch', 'console', 'setTimeout', 'std', 'os', 'leaked'].map((name) => typeof globalThis[name]); }";
    await expect(runPlugin(probe, {})).resolves.toEqual(Array(8).fill('undefined'));
  });

  it('refuses arguments that are not plain JSON before starting a process, without reading them as host code', async () => {
    let read = false;
    const accessor = Object.defineProperty({}, 'text', { enumerable: true, get: () => { read = true; return 'x'; } });
    await expect(runPlugin('(input) => input', accessor)).rejects.toThrow('plugin_invalid_input');
    expect(read).toBe(false);
    for (const input of [JSON.parse('{"__proto__": {"polluted": true}}'), { value: Number.NaN }, new Map(), [1, , 3], new Proxy({}, {}), 'a\uD800', () => 1]) {
      await expect(runPlugin('(input) => input', input)).rejects.toThrow('plugin_invalid_input');
    }
    await expect(runPlugin('(input) => input', { text: 'x'.repeat(128 * 1024) })).rejects.toThrow('plugin_input_too_large');
    await expect(runPlugin(`(input) => input /* ${'x'.repeat(32 * 1024)} */`, {})).rejects.toThrow('plugin_source_too_large');
  });

  it('refuses malformed sources, exceptions, missing results and results that are not plain finite JSON', async () => {
    const cases: [string, string][] = [
      ['function (', 'plugin_invalid_source'],
      ['42', 'plugin_invalid_source'],
      ['function () { throw new Error("segreto"); }', 'plugin_exception'],
      ['function () {}', 'plugin_missing_result'],
      ['async function () { return 1; }', 'plugin_invalid_output'],
      ['() => Infinity', 'plugin_invalid_output'],
      ['() => ({ when: new Date(0) })', 'plugin_invalid_output'],
      ['() => ({ run: () => 1 })', 'plugin_invalid_output'],
    ];
    for (const [source, code] of cases) await expect(runPlugin(source, {})).rejects.toThrow(code);
  });

  it('bounds the output in UTF-8 bytes', async () => {
    await expect(runPlugin('() => "é".repeat(32 * 1024)', {})).rejects.toThrow('plugin_output_too_large');
    await expect(runPlugin('() => "x".repeat(70 * 1024)', {})).rejects.toThrow('plugin_output_too_large');
    await expect(runPlugin('() => "x".repeat(60 * 1024)', {})).resolves.toHaveLength(60 * 1024);
  });

  it('stops an endless handler and runs the next call normally', async () => {
    await expect(runPlugin(LOOP, {})).rejects.toThrow('plugin_timeout');
    await expect(runPlugin('(input) => input.n + 1', { n: 1 })).resolves.toBe(2);
  });

  it('refuses a call at once while every process slot is busy and frees each slot when its process ends', async () => {
    const busy = Array.from({ length: 4 }, () => expect(runPlugin(LOOP, {})).rejects.toThrow('plugin_timeout'));
    await expect(runPlugin('() => 1', {})).rejects.toThrow('plugin_busy');
    await expect(invokePlugin({ id: 'scale', description: 'Moltiplica', fields: [{ id: 'n', type: 'number', description: 'Numero' }], run: '({n}) => 2 * n' }, { n: 1 }))
      .rejects.toBeInstanceOf(PluginHostError);
    await Promise.all(busy);
    await expect(runPlugin('() => 1', {})).resolves.toBe(1);
  });
});
