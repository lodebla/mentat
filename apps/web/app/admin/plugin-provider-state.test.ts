import { describe, expect, it } from 'vitest';
import type { PluginProviderChoice } from '@mentat/contract';
import { applyPluginProvider, pluginProviderKey, selectedCredentialId, type PluginPresetDraft } from './plugin-provider-state';

const local: PluginProviderChoice = {
  pluginId: 'geom', pluginName: 'Geometria', version: '1.0.0',
  id: 'lab', label: 'Laboratorio', api: 'openai-completions', accessMode: 'local',
  models: [{ id: 'lab-small', name: 'Lab piccolo' }, { id: 'lab-large', name: 'Lab grande' }],
};
const hosted: PluginProviderChoice = {
  pluginId: 'geom', pluginName: 'Geometria', version: '1.0.0',
  id: 'cloud', label: 'Nuvola', api: 'openai-responses', accessMode: 'api_key',
  models: [{ id: 'cloud-1', name: 'Nuvola 1' }],
};
const draft: PluginPresetDraft & { role: 'tutor' } = {
  role: 'tutor', provider: 'openai', api: 'openai-responses', accessMode: 'subscription', model: 'gpt-6.1-sol',
  apiKeyCredentialId: 'key-1', endpointCredentialId: 'endpoint-1', pluginProvider: null,
};

describe('applyPluginProvider', () => {
  it('sets the compatible transport, the declared API, access and first model, and forgets the credentials chosen before', () => {
    expect(applyPluginProvider(draft, local)).toEqual({
      role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'lab-small',
      apiKeyCredentialId: '', endpointCredentialId: '', pluginProvider: pluginProviderKey(local),
    });
  });

  it('drops the previous preset model and credentials when another preset is chosen', () => {
    const first = { ...applyPluginProvider(draft, local), model: 'lab-large', endpointCredentialId: 'endpoint-2' };
    const second = applyPluginProvider(first, hosted);
    expect(second).toMatchObject({ api: 'openai-responses', accessMode: 'api_key', model: 'cloud-1', endpointCredentialId: '', pluginProvider: pluginProviderKey(hosted) });
  });

  it('keeps the model and credentials chosen within the same preset', () => {
    const chosen = { ...applyPluginProvider(draft, local), model: 'lab-large', endpointCredentialId: 'endpoint-2' };
    expect(applyPluginProvider(chosen, local)).toBe(chosen);
  });

  it('returns to free entry without the preset model or credentials, and leaves a free draft untouched', () => {
    const chosen = { ...applyPluginProvider(draft, local), endpointCredentialId: 'endpoint-2' };
    expect(applyPluginProvider(chosen, null)).toMatchObject({ provider: 'openai-compatible', model: '', endpointCredentialId: '', pluginProvider: null });
    expect(applyPluginProvider(draft, null)).toBe(draft);
  });
});

describe('selectedCredentialId', () => {
  const available = [{ credentialId: 'a' }, { credentialId: 'b' }];

  it('falls back to the first credential only without a preset', () => {
    expect(selectedCredentialId(available, '', false)).toBe('a');
    expect(selectedCredentialId(available, '', true)).toBe('');
    expect(selectedCredentialId(available, 'b', true)).toBe('b');
    expect(selectedCredentialId(available, 'gone', true)).toBe('');
  });
});
