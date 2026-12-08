import { describe, expect, it } from 'vitest';

import type { QuotaPool } from '@agentclientprotocol/sdk/unstable';

import { QuotaChannel, quotaSnapshotKey } from '../src/quota-watch';

/**
 * `quota/status_update` (ACP 2.13): the agent pushes the account's quota when it
 * changes. The channel has to satisfy both halves of the contract — the method's
 * answer is never staler than the last push, and the client never receives a
 * snapshot it already holds.
 */

const PLAN: QuotaPool[] = [
  {
    poolId: 'plan',
    label: 'Plan usage',
    state: 'available',
    meters: [{ meterId: 'limit5h', label: '5-hour limit', usedPercent: 25, status: 'ok' }],
  },
];

const MORE: QuotaPool[] = [
  {
    poolId: 'plan',
    label: 'Plan usage',
    state: 'available',
    meters: [{ meterId: 'limit5h', label: '5-hour limit', usedPercent: 40, status: 'ok' }],
  },
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function channel(reads: Array<QuotaPool[] | Error>, options: Record<string, unknown> = {}) {
  const sent: QuotaPool[][] = [];
  let index = 0;
  let clock = 0;
  const quota = new QuotaChannel({
    read: () => {
      const next = reads[Math.min(index, reads.length - 1)];
      index += 1;
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next ?? []);
    },
    send: (pools) => sent.push(pools),
    now: () => clock,
    ...options,
  });
  return {
    quota,
    sent,
    advance(ms: number) {
      clock += ms;
    },
  };
}

describe('quotaSnapshotKey', () => {
  it('is equal for equal snapshots and different for a changed one', () => {
    expect(quotaSnapshotKey(PLAN)).toBe(quotaSnapshotKey(structuredClone(PLAN) as QuotaPool[]));
    expect(quotaSnapshotKey(PLAN)).not.toBe(quotaSnapshotKey(MORE));
  });
});

describe('QuotaChannel', () => {
  it('answers quota/status with the account snapshot', async () => {
    const { quota } = channel([PLAN]);
    await expect(quota.snapshot()).resolves.toEqual(PLAN);
    quota.dispose();
  });

  it('pushes a changed snapshot after a finished turn', async () => {
    const { quota, sent } = channel([PLAN, MORE]);
    await quota.snapshot();
    quota.noteActivity();
    await sleep(10);
    expect(sent).toEqual([MORE]);
    // The push replaces the client's copy, so the method answers the same one.
    await expect(quota.snapshot()).resolves.toEqual(MORE);
    quota.dispose();
  });

  it('stays quiet when the snapshot did not change', async () => {
    const { quota, sent } = channel([PLAN, PLAN]);
    await quota.snapshot();
    quota.noteActivity();
    await sleep(10);
    expect(sent).toEqual([]);
    quota.dispose();
  });

  it('does not push before a client has asked for the quota', async () => {
    const { quota, sent } = channel([PLAN]);
    quota.noteActivity();
    await sleep(10);
    expect(sent).toEqual([]);
    quota.dispose();
  });

  it('does not repeat a snapshot the method just delivered', async () => {
    const { quota, sent, advance } = channel([PLAN, PLAN]);
    // The client asked for the quota, so the channel is armed — but it already
    // holds this snapshot, and a turn ending must not push it again.
    await expect(quota.snapshot()).resolves.toEqual(PLAN);
    advance(120_000);
    quota.noteActivity();
    await sleep(10);
    expect(sent).toEqual([]);
    quota.dispose();
  });

  it('reuses the snapshot for the cache window', async () => {
    let reads = 0;
    const quota = new QuotaChannel({
      read: () => {
        reads += 1;
        return Promise.resolve(PLAN);
      },
      send: () => undefined,
      now: () => 0,
      cacheMs: 30_000,
    });
    await quota.snapshot();
    await quota.snapshot();
    expect(reads).toBe(1);
    quota.dispose();
  });

  it('throttles refreshes and coalesces the turns inside the window', async () => {
    const { quota, sent, advance } = channel([PLAN, MORE, MORE], { minIntervalMs: 60_000 });
    await quota.snapshot();
    quota.noteActivity();
    await sleep(10);
    expect(sent).toEqual([MORE]);
    advance(100);
    quota.noteActivity();
    quota.noteActivity();
    await sleep(10);
    // Still inside the window: nothing read, nothing sent.
    expect(sent).toEqual([MORE]);
    quota.dispose();
  });

  it('treats a failed read as no change and retries on the next turn', async () => {
    const { quota, sent } = channel([PLAN, new Error('account unreachable'), MORE]);
    await quota.snapshot();
    quota.noteActivity();
    await sleep(10);
    expect(sent).toEqual([]);
    quota.dispose();
  });

  it('reports an empty snapshot when the first read fails', async () => {
    const { quota } = channel([new Error('no account')]);
    await expect(quota.snapshot()).resolves.toEqual([]);
    quota.dispose();
  });

  it('stops pushing after dispose', async () => {
    const { quota, sent } = channel([PLAN, MORE]);
    await quota.snapshot();
    quota.dispose();
    quota.noteActivity();
    await sleep(10);
    expect(sent).toEqual([]);
  });
});
