import type { Api, Model } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import type { ModelCatalog } from '@mentat/contract';

type CatalogModel = ModelCatalog[number]['models'][number];

function catalogModel<TApi extends Api>(model: Model<TApi>): CatalogModel {
  // pi-ai prices are USD per million tokens; an all-zero price means the catalog does not know it.
  const priced = model.cost && (model.cost.input > 0 || model.cost.output > 0);
  return {
    id: model.id,
    name: model.name || model.id,
    reasoning: model.reasoning,
    contextWindow: Math.max(0, Math.trunc(model.contextWindow)),
    ...(priced ? { inputPerMTok: model.cost.input, outputPerMTok: model.cost.output } : {}),
  };
}

/**
 * The chat models Mentat can configure per provider and access mode, read from the pi-ai catalogs bundled with this build:
 * OpenAI with an instance API key (Responses API), OpenAI through the ChatGPT subscription (the Codex catalog) and Anthropic.
 * OpenAI-compatible endpoints have no catalog: their model ids are free text.
 */
export function modelCatalog(): ModelCatalog {
  return [
    {
      provider: 'openai',
      accessMode: 'api_key',
      models: openaiProvider().getModels().filter((model) => model.api === 'openai-responses').map(catalogModel),
    },
    {
      provider: 'openai',
      accessMode: 'subscription',
      models: openaiCodexProvider().getModels().map(catalogModel),
    },
    {
      provider: 'anthropic',
      accessMode: 'api_key',
      models: anthropicProvider().getModels().map(catalogModel),
    },
  ];
}
