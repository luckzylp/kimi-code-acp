/**
 * The live model catalog, merged over the configured `[models.*]` entries.
 *
 * Config aliases carry the provider grouping Zed renders; the engine's own
 * catalog carries models a provider added or retired without a `config.toml`
 * edit, plus each model's supported thinking efforts and default effort. The
 * picker and the model-switch path read the merged view so both stay current.
 */
import type { Session as KimiSession } from '@moonshot-ai/kimi-code-sdk';

import type { ModelEntry } from './config-options';

export interface CatalogModel {
  readonly provider?: string;
  readonly model: string;
  readonly display_name?: string;
  readonly capabilities?: readonly string[];
  readonly support_efforts?: readonly string[];
  readonly default_effort?: string;
}

interface CatalogAccess {
  readonly global?: {
    readonly kosong?: {
      listModels?: () => Promise<readonly CatalogModel[]>;
    };
    readonly sessions?: {
      list?: (query?: Record<string, unknown>) => Promise<{
        readonly items: readonly { readonly id: string; readonly additionalDirs?: readonly string[] }[];
      }>;
    };
  };
}

/** The engine's live model catalog; an empty list when the runtime has none. */
export async function liveModels(session: KimiSession): Promise<readonly CatalogModel[]> {
  // The harness's session holds the v2 RPC client privately; the catalog is
  // the one model view the public SDK facade does not expose yet.
  const klient = (session as unknown as { readonly rpc?: { readonly klient?: CatalogAccess } }).rpc?.klient;
  const kosong = klient?.global?.kosong;
  if (typeof kosong?.listModels !== 'function') return [];
  try {
    return await kosong.listModels();
  } catch {
    return [];
  }
}

/** Config entries first (they keep the provider grouping), then catalog-only models. */
export function mergeModelEntries(
  entries: readonly ModelEntry[],
  catalog: readonly CatalogModel[],
): ModelEntry[] {
  const merged = entries.map((entry) => {
    const item = catalog.find((candidate) => candidate.model === entry.id);
    if (item === undefined) return entry;
    const efforts = item.support_efforts !== undefined && item.support_efforts.length > 0
      ? item.support_efforts
      : undefined;
    return {
      ...entry,
      ...(entry.supportEfforts === undefined && efforts !== undefined ? { supportEfforts: efforts } : {}),
      alwaysThinking: entry.alwaysThinking === true || (item.capabilities ?? []).includes('always_thinking'),
      ...(entry.defaultEffort === undefined && item.default_effort !== undefined
        ? { defaultEffort: item.default_effort }
        : {}),
    };
  });
  const known = new Set(merged.map((entry) => entry.id));
  for (const item of catalog) {
    if (known.has(item.model)) continue;
    const efforts = item.support_efforts !== undefined && item.support_efforts.length > 0
      ? item.support_efforts
      : undefined;
    merged.push({
      id: item.model,
      name: item.display_name ?? item.model,
      ...(item.provider === undefined ? {} : { provider: item.provider }),
      model: item.model,
      ...(efforts === undefined ? {} : { supportEfforts: efforts }),
      alwaysThinking: (item.capabilities ?? []).includes('always_thinking'),
      ...(item.default_effort === undefined ? {} : { defaultEffort: item.default_effort }),
    });
  }
  return merged;
}

/**
 * The thinking level a new session on this model would start at: the declared
 * default when it is offered, otherwise the middle offered effort, otherwise
 * `on` for a thinking model and `off` for one without thinking.
 */
export function startingThinking(models: readonly ModelEntry[], modelId: string): string | undefined {
  const entry = models.find((candidate) => candidate.id === modelId);
  if (entry === undefined) return undefined;
  const efforts = entry.supportEfforts;
  if (efforts !== undefined && efforts.length > 0) {
    if (entry.defaultEffort !== undefined && efforts.includes(entry.defaultEffort)) {
      return entry.defaultEffort;
    }
    return efforts[Math.floor(efforts.length / 2)];
  }
  if (entry.alwaysThinking === true) return 'on';
  return 'off';
}

/**
 * Additional directories per session from the engine's own session index.
 * The SDK's `listSessions` drops the field when mapping a summary; the index
 * still carries what the session was created with, which `session/list` reports.
 */
export async function sessionAdditionalDirs(harness: unknown): Promise<Map<string, readonly string[]>> {
  const result = new Map<string, readonly string[]>();
  const klient = (harness as { readonly rpc?: { readonly klient?: CatalogAccess } }).rpc?.klient;
  const sessions = klient?.global?.sessions;
  const list = sessions?.list;
  if (typeof list !== 'function') return result;
  try {
    const page = await list.call(sessions, { includeArchived: true, visibility: 'acp' });
    for (const item of page.items) {
      if (item.additionalDirs !== undefined && item.additionalDirs.length > 0) {
        result.set(item.id, item.additionalDirs);
      }
    }
  } catch {
    // Best effort: the list still works without the extra directory column.
  }
  return result;
}
