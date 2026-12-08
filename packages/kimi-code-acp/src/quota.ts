/**
 * ACP `quota/status` from the managed Kimi account's usage report (ACP 2.13).
 *
 * The engine exposes the account's quota through the SDK
 * (`harness.auth.getManagedUsage()`); ACP wants the same information as pools of
 * meters. The mapping is deliberately literal — a ratio the provider did not
 * report stays unreported rather than becoming a zero:
 *
 * - **Plan usage** — the 5-hour, weekly and monthly windows. The managed API
 *   reports a `usedRatio` per window (not absolute amounts), so each meter
 *   carries `usedPercent`, its window length and the reset timestamp.
 * - **Extra usage** — the booster wallet, when the account has one: the balance
 *   as `remaining`, and the monthly spend cap as `used`/`limit` when the account
 *   has a cap enabled.
 *
 * Meter `status` follows the engine's own severity: 85 % and up is close
 * (`warning`, the TUI's "danger" colour), 100 % and up has reached the limit
 * (`exceeded`). A pool is `exhausted` as soon as one of its meters is.
 */
import type { QuotaMeter, QuotaMeterStatus, QuotaPool, QuotaPoolState } from '@agentclientprotocol/sdk/unstable';

/** One window the managed API reports: how much of it is used, and when it resets. */
export interface ManagedQuotaWindowLike {
  readonly usedRatio: number;
  readonly resetAt?: string | undefined;
}

/** The managed account's quota, as `getManagedUsage()` reports it. */
export interface ManagedQuotaLike {
  readonly usages: {
    readonly limit5h?: ManagedQuotaWindowLike | undefined;
    readonly limit7d?: ManagedQuotaWindowLike | undefined;
    readonly monthTotal?: ManagedQuotaWindowLike | undefined;
    readonly monthCode?: ManagedQuotaWindowLike | undefined;
  };
  readonly extraUsage?: {
    readonly balanceCents: number;
    readonly totalCents: number;
    readonly monthlyChargeLimitEnabled: boolean;
    readonly monthlyChargeLimitCents: number;
    readonly monthlyUsedCents: number;
    readonly currency: string;
  } | null | undefined;
}

/** The result envelope `getManagedUsage()` answers with. */
export interface ManagedUsageLike {
  readonly kind: 'ok' | 'error';
  readonly quota?: ManagedQuotaLike | undefined;
}

/** The ratio at which the engine already colours usage as a warning. */
const WARNING_RATIO = 0.85;
/** The ratio at which the engine colours usage as reached. */
const EXCEEDED_RATIO = 1;

function meterStatus(ratio: number): QuotaMeterStatus {
  if (ratio >= EXCEEDED_RATIO) return 'exceeded';
  if (ratio >= WARNING_RATIO) return 'warning';
  return 'ok';
}

/** A percentage the client can render, or undefined for a ratio it cannot use. */
function usedPercent(window: ManagedQuotaWindowLike): number | undefined {
  if (!Number.isFinite(window.usedRatio)) return undefined;
  return Math.round(window.usedRatio * 1_000) / 10;
}

/** An RFC 3339 timestamp, or undefined when the provider sent something else. */
function rfc3339(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  return Number.isNaN(Date.parse(value)) ? undefined : value;
}

function windowMeter(
  meterId: string,
  label: string,
  window: ManagedQuotaWindowLike | undefined,
  isoWindow: string,
): QuotaMeter | undefined {
  if (window === undefined) return undefined;
  const percent = usedPercent(window);
  if (percent === undefined) return undefined;
  const resetsAt = rfc3339(window.resetAt);
  return {
    meterId,
    label,
    window: isoWindow,
    status: meterStatus(window.usedRatio),
    ...(percent === undefined ? {} : { usedPercent: percent }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

/** An ISO 4217 code, as the meter's `unit` wants it. */
function currencyUnit(currency: string): string | undefined {
  const upper = currency.toUpperCase();
  return /^[A-Z]{3}$/u.test(upper) ? upper : undefined;
}

function extraUsagePool(extra: NonNullable<ManagedQuotaLike['extraUsage']>): QuotaPool | undefined {
  const unit = currencyUnit(extra.currency);
  const meters: QuotaMeter[] = [];
  const balance = extra.balanceCents / 100;
  meters.push({
    meterId: 'balance',
    label: 'Balance',
    remaining: balance,
    status: balance <= 0 ? 'exceeded' : 'ok',
    ...(unit === undefined ? {} : { unit }),
  });
  if (extra.monthlyChargeLimitEnabled && extra.monthlyChargeLimitCents > 0) {
    const used = extra.monthlyUsedCents / 100;
    const limit = extra.monthlyChargeLimitCents / 100;
    const ratio = limit === 0 ? 0 : used / limit;
    meters.push({
      meterId: 'monthly-spend',
      label: 'Monthly spend cap',
      used,
      limit,
      usedPercent: Math.round(ratio * 1_000) / 10,
      status: meterStatus(ratio),
      ...(unit === undefined ? {} : { unit }),
    });
  }
  const state: QuotaPoolState = meters.some((meter) => meter.status === 'exceeded') ? 'exhausted' : 'available';
  return { poolId: 'extra-usage', label: 'Extra usage', state, meters };
}

/**
 * The pools ACP reports for one usage snapshot. An empty list is the honest
 * answer for an account with no managed quota (a custom API key), and it is
 * what `quota/status` must answer when there is nothing to report.
 */
export function quotaPools(result: ManagedUsageLike | undefined): QuotaPool[] {
  if (result === undefined || result.kind !== 'ok' || result.quota === undefined) return [];
  const { usages, extraUsage } = result.quota;
  const meters = [
    windowMeter('limit5h', '5-hour limit', usages.limit5h, 'PT5H'),
    windowMeter('limit7d', 'Weekly limit', usages.limit7d, 'P7D'),
    windowMeter('monthTotal', 'Monthly limit', usages.monthTotal, 'P1M'),
  ].filter((meter): meter is QuotaMeter => meter !== undefined);

  const pools: QuotaPool[] = [];
  if (meters.length > 0) {
    const state: QuotaPoolState = meters.some((meter) => meter.status === 'exceeded') ? 'exhausted' : 'available';
    pools.push({ poolId: 'plan', label: 'Plan usage', state, meters });
  }
  if (extraUsage !== null && extraUsage !== undefined) {
    const extra = extraUsagePool(extraUsage);
    if (extra !== undefined) pools.push(extra);
  }
  return pools;
}
