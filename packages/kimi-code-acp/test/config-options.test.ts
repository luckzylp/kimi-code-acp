import { describe, expect, it } from 'vitest';

import { buildConfigOptions, modelEntries, type ModelEntry } from '../src/config-options';
import type { SessionStatus } from '@moonshot-ai/kimi-code-sdk';

type Schema = { safeParse: (value: unknown) => { success: boolean; error?: { issues: unknown } } };

const zod = (await import(
  new URL(
    '../node_modules/@agentclientprotocol/sdk/dist/v1/unstable/schema/zod.gen.js',
    import.meta.url,
  ).href
)) as Record<string, Schema>;

const STATUS: SessionStatus = {
  thinkingEffort: 'high',
  permission: 'manual',
  planMode: false,
  contextTokens: 0,
  maxContextTokens: 0,
  contextUsage: 0,
};

function status(overrides: Partial<SessionStatus> = {}): SessionStatus {
  return { ...STATUS, ...overrides };
}

type SelectOption = { readonly id: string; readonly options: readonly { readonly name: string }[] };

function modelOption(options: readonly { id: string }[]): SelectOption {
  const option = options.find((entry) => entry.id === 'model');
  if (option === undefined) throw new Error('no model option');
  return option as unknown as SelectOption;
}

describe('modelEntries', () => {
  it('reads the display name, provider and provider-side model id', () => {
    const entries = modelEntries({
      models: {
        'deepseek/deepseek-v4-pro': {
          provider: 'deepseek',
          model: 'deepseek/deepseek-v4-pro',
          displayName: 'deepseek/deepseek-v4-pro',
          capabilities: ['image_in', 'always_thinking'],
          supportEfforts: ['high'],
        },
      },
    });

    expect(entries).toEqual([
      {
        id: 'deepseek/deepseek-v4-pro',
        name: 'deepseek/deepseek-v4-pro',
        provider: 'deepseek',
        model: 'deepseek/deepseek-v4-pro',
        supportEfforts: ['high'],
        alwaysThinking: true,
      },
    ]);
  });

  it('keeps the display name exactly as written under its provider group', () => {
    const entries = modelEntries({
      models: {
        'smitai/glm-5.4': { provider: 'smitai', model: 'glm-5.4', displayName: 'smitai/glm-5.4' },
        other: { provider: 'smitai', displayName: 'sensenova/glm-5.2' },
      },
    });

    expect(entries.map((entry) => entry.name)).toEqual(['smitai/glm-5.4', 'sensenova/glm-5.2']);
  });

  it('falls back display_name → model → alias, and provider → providerId', () => {
    const entries = modelEntries({
      models: {
        bare: {},
        modelled: { model: 'vendor/model' },
        catalogued: { providerId: 'managed:kimi-code', displayName: 'Kimi' },
      },
    });

    expect(entries.map((entry) => [entry.id, entry.name, entry.provider])).toEqual([
      ['bare', 'bare', undefined],
      ['modelled', 'vendor/model', undefined],
      ['catalogued', 'Kimi', 'managed:kimi-code'],
    ]);
  });

  it('keeps an explicit provider over providerId', () => {
    const [entry] = modelEntries({ models: { alias: { provider: 'p', providerId: 'other' } } });
    expect(entry?.provider).toBe('p');
  });
});

describe('model config option', () => {
  const models: ModelEntry[] = [
    {
      id: 'smitai/deepseek-flash',
      name: 'smitai/deepseek-v4.1-flash',
      provider: 'smitai',
      model: 'smitai/deepseek-flash',
    },
    {
      id: 'smitai/glm-5.4',
      name: 'smitai/glm-5.4',
      provider: 'smitai',
      model: 'smitai/glm-5.4',
    },
    {
      id: 'astraflow_openai/glm-5.2',
      name: 'astraflow/glm-5.2',
      provider: 'astraflow_openai',
      model: 'astraflow_openai/glm-5.2',
    },
    {
      id: 'deepseek/deepseek-v4-pro',
      name: 'deepseek/deepseek-v4-pro',
      provider: 'deepseek',
      model: 'deepseek/deepseek-v4-pro',
    },
  ];

  it('groups the options by the provider from config.toml', () => {
    const option = modelOption(buildConfigOptions(models, status({ model: 'smitai/deepseek-flash' })));

    expect(option.options).toEqual([
      {
        group: 'smitai',
        name: 'smitai',
        options: [
          { value: 'smitai/deepseek-flash', name: 'smitai/deepseek-v4.1-flash' },
          { value: 'smitai/glm-5.4', name: 'smitai/glm-5.4' },
        ],
      },
      {
        group: 'astraflow_openai',
        name: 'astraflow_openai',
        options: [{ value: 'astraflow_openai/glm-5.2', name: 'astraflow/glm-5.2' }],
      },
      {
        group: 'deepseek',
        name: 'deepseek',
        options: [{ value: 'deepseek/deepseek-v4-pro', name: 'deepseek/deepseek-v4-pro' }],
      },
    ]);
  });

  it('labels the managed provider with the product name', () => {
    const option = modelOption(
      buildConfigOptions(
        [
          { id: 'smitai/deepseek-flash', name: 'DeepSeek', provider: 'smitai' },
          { id: 'kimi/k2', name: 'Kimi K2', provider: 'managed:kimi-code' },
        ],
        status({ model: 'kimi/k2' }),
      ),
    );

    expect(option.options.map((group) => [group.name, group.options])).toEqual([
      ['smitai', [{ value: 'smitai/deepseek-flash', name: 'DeepSeek' }]],
      ['Kimi Code', [{ value: 'kimi/k2', name: 'Kimi K2' }]],
    ]);
  });

  it('groups the options even when only one provider is configured', () => {
    const option = modelOption(
      buildConfigOptions(
        [
          { id: 'smitai/deepseek-flash', name: 'DeepSeek', provider: 'smitai' },
          { id: 'smitai/glm-5.4', name: 'GLM 5.4', provider: 'smitai' },
        ],
        status({ model: 'smitai/deepseek-flash' }),
      ),
    );

    expect(option.options).toEqual([
      {
        group: 'smitai',
        name: 'smitai',
        options: [
          { value: 'smitai/deepseek-flash', name: 'DeepSeek' },
          { value: 'smitai/glm-5.4', name: 'GLM 5.4' },
        ],
      },
    ]);
  });

  it('keeps a current model missing from the config in its provider group', () => {
    const option = modelOption(
      buildConfigOptions(models, status({ model: 'crazyrouter/gpt-6-luna' })),
    );

    expect(option.options.map((group) => group.name)).toEqual([
      'crazyrouter',
      'smitai',
      'astraflow_openai',
      'deepseek',
    ]);
    expect(option.options[0]?.options).toEqual([
      { value: 'crazyrouter/gpt-6-luna', name: 'crazyrouter/gpt-6-luna (unavailable)' },
    ]);
  });

  it('emits options that match the v1 schema, grouped', () => {
    for (const entries of [
      models,
      [{ id: 'a', name: 'A', provider: 'p', model: 'm' }],
    ] as ModelEntry[][]) {
      const option = modelOption(buildConfigOptions(entries, status({ model: entries[0]!.id })));
      const parsed = zod['zSessionConfigOption']!.safeParse(option);
      if (!parsed.success) {
        throw new Error(`model option is invalid: ${JSON.stringify(parsed.error?.issues).slice(0, 800)}`);
      }
    }
  });

  it('derives thinking levels from the current model entry', () => {
    const withEfforts: ModelEntry[] = [
      {
        id: 'smitai/reasoner',
        name: 'Reasoner',
        provider: 'smitai',
        supportEfforts: ['low', 'high'],
        alwaysThinking: true,
      },
    ];
    const options = buildConfigOptions(withEfforts, status({ model: 'smitai/reasoner' }));
    expect(options.find((option) => option.id === 'thinking')?.options).toEqual([
      { value: 'low', name: 'Thinking Low' },
      { value: 'high', name: 'Thinking High' },
    ]);
  });
});
