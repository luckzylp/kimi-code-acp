/**
 * ACP session surface: config options and modes (ADR 0001, Decision 4).
 *
 * Zed renders the model, thinking level and mode pickers from these. They are
 * derived from the live engine state on every call — a session can change its
 * model elsewhere (TUI, another window), so nothing here is cached.
 */
import type {
  SessionConfigOption,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
  SessionMode,
} from '@agentclientprotocol/sdk/unstable';
import type { SessionStatus } from '@moonshot-ai/kimi-code-sdk';

export const ACP_MODES = [
  { id: 'default', name: 'Default', description: 'Manual approvals; tools execute normally.' },
  { id: 'plan', name: 'Plan', description: 'Write a plan first and carry it out after you approve it. Commands and MCP tools can still run while planning.' },
  { id: 'auto', name: 'Auto', description: 'Auto-approve safe operations.' },
  { id: 'yolo', name: 'YOLO', description: 'Auto-approve everything.' },
] as const satisfies readonly SessionMode[];

export type AcpModeId = (typeof ACP_MODES)[number]['id'];

export function isAcpModeId(value: unknown): value is AcpModeId {
  return value === 'default' || value === 'plan' || value === 'auto' || value === 'yolo';
}

export function acpModeToToggles(id: AcpModeId): { readonly plan: boolean; readonly permission: 'manual' | 'auto' | 'yolo' } {
  switch (id) {
    case 'default':
      return { plan: false, permission: 'manual' };
    case 'plan':
      return { plan: true, permission: 'manual' };
    case 'auto':
      return { plan: false, permission: 'auto' };
    case 'yolo':
      return { plan: false, permission: 'yolo' };
  }
}

/** The mode the engine's status corresponds to. */
export function modeOf(status: { readonly planMode: boolean; readonly permission: string }): AcpModeId {
  if (status.planMode) return 'plan';
  if (status.permission === 'yolo') return 'yolo';
  if (status.permission === 'auto') return 'auto';
  return 'default';
}

export interface ModelEntry {
  readonly id: string;
  readonly name: string;
  /** The configured provider key (`models.*.provider`). */
  readonly provider?: string;
  /** The provider-side model id, used as the label when no display name is set. */
  readonly model?: string;
  readonly supportEfforts?: readonly string[];
  readonly alwaysThinking?: boolean;
  /** The effort a new session on this model starts at (`defaultEffort` in config.toml). */
  readonly defaultEffort?: string;
}

/** The managed Kimi Code provider; the TUI calls it by the product name. */
const MANAGED_PROVIDER = 'managed:kimi-code';

/**
 * A provider key as a human label. Mirrors the TUI's `providerDisplayName`:
 * the managed OAuth provider is the product itself, and any other `managed:`
 * provider drops the internal prefix. Everything else is the config key.
 */
function providerLabel(provider: string): string {
  if (provider === MANAGED_PROVIDER) return 'Kimi Code';
  if (provider.startsWith('managed:')) return provider.slice('managed:'.length);
  return provider;
}

/** `smitai/deepseek-flash` → `smitai`; a bare alias has no prefix. */
function providerOfAlias(alias: string): string | undefined {
  const slash = alias.indexOf('/');
  return slash > 0 ? alias.slice(0, slash) : undefined;
}

type ModelSelectOptions = SessionConfigSelectOption[] | SessionConfigSelectGroup[];

/**
 * Build the model select, grouped under the provider from config.toml
 * (`models.*.provider`). Zed renders each group as a section header, so a
 * flat list of same-named models no longer hides which provider serves them.
 *
 * Always returns the grouped shape, even for a single provider: the picker
 * keeps showing which provider the models belong to instead of losing that
 * label whenever there is only one group.
 */
function modelSelectOptions(models: readonly ModelEntry[]): ModelSelectOptions {
  const toOption = (model: ModelEntry): SessionConfigSelectOption => ({
    value: model.id,
    name: model.name,
  });
  const groups = new Map<string, SessionConfigSelectOption[]>();
  for (const model of models) {
    const key = model.provider ?? providerOfAlias(model.id) ?? 'other';
    const options = groups.get(key);
    if (options === undefined) groups.set(key, [toOption(model)]);
    else options.push(toOption(model));
  }
  return [...groups].map(([group, options]) => ({
    group,
    name: providerLabel(group),
    options,
  }));
}

function thinkingName(value: string): string {
  return `Thinking ${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

export function buildConfigOptions(
  models: readonly ModelEntry[],
  status: SessionStatus,
): SessionConfigOption[] {
  const current = status.model ?? models[0]?.id ?? '';
  const aliasProvider = providerOfAlias(current);
  const aliasModel = aliasProvider === undefined ? undefined : current.slice(aliasProvider.length + 1);
  const entries =
    models.some((model) => model.id === current) || current === ''
      ? models
      : [
          {
            id: current,
            name: `${current} (unavailable)`,
            ...(aliasProvider === undefined ? {} : { provider: aliasProvider }),
            ...(aliasModel === undefined || aliasModel.length === 0 ? {} : { model: aliasModel }),
          },
          ...models,
        ];
  const modelOptions = modelSelectOptions(entries);

  const entry = models.find((model) => model.id === current);
  const levels = entry?.supportEfforts ?? ['off', 'low', 'medium', 'high'];
  const thinkingOptions: SessionConfigSelectOption[] = levels
    .filter((value) => !(entry?.alwaysThinking === true && value === 'off'))
    .map((value) => ({ value, name: thinkingName(value) }));
  if (status.thinkingEffort !== undefined && !thinkingOptions.some((option) => option.value === status.thinkingEffort)) {
    thinkingOptions.push({ value: status.thinkingEffort, name: thinkingName(status.thinkingEffort) });
  }

  return [
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: current,
      options: modelOptions,
    },
    {
      type: 'select',
      id: 'thinking',
      name: 'Thinking',
      category: 'thought_level',
      currentValue: status.thinkingEffort,
      options: thinkingOptions,
    },
    {
      type: 'select',
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      currentValue: modeOf(status),
      options: ACP_MODES.map((mode) => ({
        value: mode.id,
        name: mode.name,
        description: mode.description,
      })),
    },
  ];
}

/** The model aliases a session's own config offers, with display names. */
export function modelEntries(config: unknown): ModelEntry[] {
  const models = (config as { models?: Record<string, unknown> } | null | undefined)?.models;
  if (models === undefined || models === null || typeof models !== 'object') return [];
  return Object.entries(models).map(([alias, value]) => {
    const record = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
    const string = (key: string): string | undefined => {
      const item = record[key];
      return typeof item === 'string' && item.length > 0 ? item : undefined;
    };
    // The label is the user-facing `display_name` from config.toml, exactly as
    // written; when a model has none, the provider-side model id is next.
    const provider = string('provider') ?? string('providerId');
    const model = string('model');
    const name = string('displayName') ?? model ?? alias;
    const efforts = Array.isArray(record['supportEfforts'])
      ? record['supportEfforts'].filter((item): item is string => typeof item === 'string')
      : undefined;
    const capabilities = Array.isArray(record['capabilities'])
      ? record['capabilities'].filter((item): item is string => typeof item === 'string')
      : [];
    const defaultEffort = string('defaultEffort') ?? string('default_effort');
    return {
      id: alias,
      name,
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
      ...(efforts === undefined ? {} : { supportEfforts: efforts }),
      alwaysThinking: capabilities.includes('always_thinking'),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
    };
  });
}
