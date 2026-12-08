import { describe, expect, it } from 'vitest';

import { quotaPools, type ManagedUsageLike } from '../src/quota';

/**
 * ACP `quota/status` mapping (ACP 2.13).
 *
 * The managed account reports a used ratio per window and, optionally, a
 * booster wallet. ACP wants pools of meters, and every number in that snapshot
 * has to come from the provider: an unreported window is left out, not zeroed.
 */

const ok = (quota: ManagedUsageLike['quota']): ManagedUsageLike => ({ kind: 'ok', quota });

describe('quotaPools', () => {
  it('reports nothing for an account with no managed quota', () => {
    expect(quotaPools(undefined)).toEqual([]);
    expect(quotaPools({ kind: 'error' })).toEqual([]);
    expect(quotaPools({ kind: 'ok' })).toEqual([]);
  });

  it('maps the three plan windows to meter percentages and reset times', () => {
    const pools = quotaPools(
      ok({
        usages: {
          limit5h: { usedRatio: 0.25, resetAt: '2026-12-08T12:00:00Z' },
          limit7d: { usedRatio: 0.9, resetAt: '2026-12-12T00:00:00Z' },
          monthTotal: { usedRatio: 1.2, resetAt: '2027-01-01T00:00:00Z' },
        },
      }),
    );
    expect(pools).toHaveLength(1);
    const [plan] = pools;
    expect(plan).toMatchObject({ poolId: 'plan', label: 'Plan usage', state: 'exhausted' });
    expect(plan?.meters).toEqual([
      { meterId: 'limit5h', label: '5-hour limit', window: 'PT5H', usedPercent: 25, status: 'ok', resetsAt: '2026-12-08T12:00:00Z' },
      { meterId: 'limit7d', label: 'Weekly limit', window: 'P7D', usedPercent: 90, status: 'warning', resetsAt: '2026-12-12T00:00:00Z' },
      { meterId: 'monthTotal', label: 'Monthly limit', window: 'P1M', usedPercent: 120, status: 'exceeded', resetsAt: '2027-01-01T00:00:00Z' },
    ]);
  });

  it('leaves out a window the provider did not report', () => {
    const pools = quotaPools(ok({ usages: { limit5h: { usedRatio: 0.1 } } }));
    expect(pools[0]?.meters.map((meter) => meter.meterId)).toEqual(['limit5h']);
    expect(pools[0]?.meters[0]?.resetsAt).toBeUndefined();
    expect(pools[0]?.state).toBe('available');
  });

  it('drops a reset time it cannot parse instead of guessing', () => {
    const pools = quotaPools(ok({ usages: { limit5h: { usedRatio: 0.5, resetAt: 'soon' } } }));
    expect(pools[0]?.meters[0]?.resetsAt).toBeUndefined();
  });

  it('ignores a non-finite ratio', () => {
    const pools = quotaPools(ok({ usages: { limit5h: { usedRatio: Number.NaN } } }));
    expect(pools).toEqual([]);
  });

  it('reports the booster wallet as a balance and, when enabled, a spend cap', () => {
    const pools = quotaPools(
      ok({
        usages: {},
        extraUsage: {
          balanceCents: 1250,
          totalCents: 5000,
          monthlyChargeLimitEnabled: true,
          monthlyChargeLimitCents: 2000,
          monthlyUsedCents: 500,
          currency: 'usd',
        },
      }),
    );
    expect(pools).toHaveLength(1);
    const [extra] = pools;
    expect(extra).toMatchObject({ poolId: 'extra-usage', label: 'Extra usage', state: 'available' });
    expect(extra?.meters).toEqual([
      { meterId: 'balance', label: 'Balance', remaining: 12.5, unit: 'USD', status: 'ok' },
      { meterId: 'monthly-spend', label: 'Monthly spend cap', used: 5, limit: 20, usedPercent: 25, unit: 'USD', status: 'ok' },
    ]);
  });

  it('marks an empty balance exhausted and skips a disabled spend cap', () => {
    const pools = quotaPools(
      ok({
        usages: {},
        extraUsage: {
          balanceCents: 0,
          totalCents: 0,
          monthlyChargeLimitEnabled: false,
          monthlyChargeLimitCents: 2000,
          monthlyUsedCents: 0,
          currency: 'CNY',
        },
      }),
    );
    expect(pools[0]?.state).toBe('exhausted');
    expect(pools[0]?.meters).toHaveLength(1);
    expect(pools[0]?.meters[0]).toMatchObject({ meterId: 'balance', status: 'exceeded', unit: 'CNY' });
  });

  it('omits a unit that is not an ISO 4217 code', () => {
    const pools = quotaPools(
      ok({
        usages: {},
        extraUsage: {
          balanceCents: 100,
          totalCents: 100,
          monthlyChargeLimitEnabled: false,
          monthlyChargeLimitCents: 0,
          monthlyUsedCents: 0,
          currency: 'credits',
        },
      }),
    );
    expect(pools[0]?.meters[0]?.unit).toBeUndefined();
  });
});
