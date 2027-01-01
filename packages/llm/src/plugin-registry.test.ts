import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { isMentatPlugin } from '@mentat/contract';
import { pluginRegistry } from './plugin-registry';
import { rolePromptRevisions } from './prompt-revisions';

const roots: string[] = [];
function installation(...manifests: unknown[]): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), 'mentat-installed-'));
  roots.push(dir);
  manifests.forEach((value, i) => writeFileSync(join(dir, `${i}.json`), JSON.stringify(value)));
  return { NODE_ENV: 'test', MENTAT_PLUGINS_DIR: dir };
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const handler = { id: 'scale', description: 'Moltiplica per la scala.', fields: [{ id: 'value', type: 'number', description: 'Valore misurato' }], run: '({value}) => value * 10' };
const plugin = { apiVersion: 1, id: 'units', name: 'Conversioni', version: '1.0.0', tools: [handler] };
const other = { ...plugin, id: 'other', tools: undefined, exercises: [{ ...handler, example: { value: 10 }, level: 2 }] };

it('separa la validità dei ruoli e non riusa la verifica dopo il cambio del programma', () => {
  const base = rolePromptRevisions({ NODE_ENV: 'test' });
  const active = rolePromptRevisions(installation(plugin, other));
  expect(active).toEqual(rolePromptRevisions(installation(other, plugin)));
  expect(active.tutor).not.toBe(base.tutor);
  expect(active.exercise_generator).not.toBe(base.exercise_generator);
  expect(active.solver).toBe(base.solver);
  const altered = rolePromptRevisions(installation({ ...plugin, tools: [{ ...handler, run: '({value}) => value / 10' }] }, other));
  expect(altered.tutor).not.toBe(active.tutor);
  expect(altered.exercise_generator).toBe(active.exercise_generator);
  expect(rolePromptRevisions(installation())).toEqual(base);
});

it('rifiuta il pacchetto completo se due strumenti hanno la stessa identità o il file rimanda fuori cartella', () => {
  expect(() => pluginRegistry(installation(plugin, plugin))).toThrow(/duplicato/);
  expect(isMentatPlugin({ ...plugin, tools: [handler, handler] })).toBe(false);
  const env = installation();
  symlinkSync(join(installation(plugin).MENTAT_PLUGINS_DIR!, '0.json'), join(env.MENTAT_PLUGINS_DIR!, 'link.json'));
  expect(() => pluginRegistry(env)).toThrow(/regolari/);
});

it('applica il limite di 24 gestori alla somma dei plugin', () => {
  const packs = Array.from({ length: 3 }, (_, i) => ({
    ...plugin, id: `units${i}`, tools: Array.from({ length: 8 }, (_, j) => ({ ...handler, id: `scale${j}` })),
  }));
  expect(pluginRegistry(installation(...packs)).plugins.map(item => item.id)).toEqual(['units0', 'units1', 'units2']);
  expect(() => pluginRegistry(installation(...packs, other))).toThrow(/24 strumenti/);
});

it('limita i dati ricevuti e impedisce al plugin di imporre credenziali, indirizzi o istruzioni fuori contratto', () => {
  const provider = { id: 'local', label: 'Scuola', api: 'openai-completions', accessMode: 'local', models: [{ id: 'one', name: 'Uno' }] };
  expect(isMentatPlugin({ ...plugin, providers: [provider] })).toBe(true);
  for (const extra of [{ endpoint: 'https://example.test' }, { apiKey: 'not-a-credential' }, { models: [...provider.models, ...provider.models] }]) {
    expect(isMentatPlugin({ ...plugin, providers: [{ ...provider, ...extra }] })).toBe(false);
  }
  expect(isMentatPlugin({ ...plugin, tools: [{ ...handler, fields: [...handler.fields, ...handler.fields] }] })).toBe(false);
  expect(isMentatPlugin({ ...plugin, tools: [{ ...handler, run: 'à'.repeat(16_385) }] })).toBe(false);
  expect(isMentatPlugin({ ...plugin, apiVersion: 2 })).toBe(false);
});

it('non installa testo non Unicode e non riporta dati locali né estratti di parsing', () => {
  const field = { ...handler.fields[0], description: 'misura\ud800' };
  for (const change of [{ run: `'\udc00'` }, { description: 'a\ud800' }, { fields: [field] }]) {
    expect(isMentatPlugin({ ...plugin, tools: [{ ...handler, ...change }] })).toBe(false);
  }
  const environment = installation(plugin);
  const path = environment.MENTAT_PLUGINS_DIR!;
  writeFileSync(join(path, 'testo-riservato.json'), '{"testo-riservato":');
  expect(() => pluginRegistry(environment)).toThrow(/^Plugin (?!.*testo-riservato)/);
  expect(() => pluginRegistry({ ...environment, MENTAT_PLUGINS_DIR: join(path, 'testo-riservato') })).toThrow(/^Cartella (?!.*testo-riservato)/);
  // No partial snapshot after rejection. A corrected installation can be loaded in the same process.
  writeFileSync(join(path, 'testo-riservato.json'), JSON.stringify(other));
  expect(pluginRegistry(environment).plugins.map(({ id }) => id)).toEqual(['other', 'units']);
});
