/**
 * The connection's quota channel: what `quota/status` answers, and when a
 * `quota/status_update` goes out (ACP 2.13).
 *
 * The two halves have to agree. The schema requires the response to be at least
 * as recent as the last update sent on the connection, and a client that learned
 * a snapshot from the method must not receive the same snapshot again. So both
 * paths record the snapshot they handed the client under one key:
 *
 * - `snapshot()` answers `quota/status`, reusing the last read for `cacheMs`.
 *   It also **arms** the channel: a client that asks for the quota is one that
 *   can render it.
 * - `noteActivity()` runs on every finished turn — a model call is exactly what
 *   consumes quota — and pushes the new snapshot only when it differs from the
 *   one the client already holds. Before the first `quota/status` it does
 *   nothing: a client that never asked is not assumed to know the method (the
 *   ACP TCK pinned to the spec before it flags exactly that), and a pushed empty
 *   snapshot would tell it nothing anyway.
 *
 * A quota read is a network call to the account API, so pushes are throttled to
 * one read per `minIntervalMs` and coalesced: several turns inside the window
 * cause one read, not several.
 */
import type { QuotaPool } from '@agentclientprotocol/sdk/unstable';

/** Reuse window for the snapshot `quota/status` answers with. */
const CACHE_MS = 30_000;
/** At most one refresh per window, no matter how many turns end. */
const MIN_INTERVAL_MS = 60_000;

export interface QuotaChannelOptions {
  /** A fresh snapshot from the account (may reject; the channel treats that as empty). */
  readonly read: () => Promise<QuotaPool[]>;
  /** Hand a changed snapshot to the client as `quota/status_update`. */
  readonly send: (pools: QuotaPool[]) => void;
  readonly now?: () => number;
  readonly cacheMs?: number;
  readonly minIntervalMs?: number;
}

/** A stable key for "the client already has this snapshot". */
export function quotaSnapshotKey(pools: readonly QuotaPool[]): string {
  return JSON.stringify(pools);
}

export class QuotaChannel {
  private cached: { readonly at: number; readonly pools: QuotaPool[] } | undefined;
  private lastKey: string | undefined;
  private lastReadAt: number | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reading = false;
  private pending = false;
  /** Set once a client asked for the quota; pushes only happen after that. */
  private armed = false;
  private disposed = false;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly minIntervalMs: number;

  constructor(private readonly options: QuotaChannelOptions) {
    this.now = options.now ?? (() => Date.now());
    this.cacheMs = options.cacheMs ?? CACHE_MS;
    this.minIntervalMs = options.minIntervalMs ?? MIN_INTERVAL_MS;
  }

  /** The snapshot for `quota/status`; the client now holds it. */
  async snapshot(): Promise<QuotaPool[]> {
    this.armed = true;
    if (this.cached !== undefined && this.now() - this.cached.at < this.cacheMs) {
      this.lastKey = quotaSnapshotKey(this.cached.pools);
      return this.cached.pools;
    }
    try {
      const pools = await this.readFresh();
      this.lastKey = quotaSnapshotKey(pools);
      return pools;
    } catch {
      // The method still has to answer, and "the agent knows no pools" is the
      // schema's empty answer. It is not cached, so the next call retries.
      const pools: QuotaPool[] = [];
      this.lastKey = quotaSnapshotKey(pools);
      return pools;
    }
  }

  /**
   * Work that may have consumed quota just finished. Refresh in the background
   * and push only if the client's snapshot changed.
   */
  noteActivity(): void {
    if (this.disposed || !this.armed) return;
    this.pending = true;
    if (this.reading) return;
    const last = this.lastReadAt;
    if (last === undefined) {
      this.flush();
      return;
    }
    const wait = last + this.minIntervalMs - this.now();
    if (wait <= 0) {
      this.flush();
      return;
    }
    // One timer is enough: whatever happens inside the window coalesces into
    // the read it triggers.
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, wait);
    this.timer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private flush(): void {
    if (this.disposed || !this.pending || this.reading) return;
    this.pending = false;
    this.reading = true;
    void this.readFresh()
      .then((pools) => {
        this.lastReadAt = this.now();
        if (this.disposed) return;
        const key = quotaSnapshotKey(pools);
        if (key === this.lastKey) return;
        this.lastKey = key;
        this.options.send(pools);
      })
      .catch(() => {
        // A failed read is not a quota change: pushing an empty snapshot would
        // wipe what the client shows, so it is skipped and retried next turn.
        this.lastReadAt = this.now();
      })
      .finally(() => {
        this.reading = false;
        if (this.pending) this.noteActivity();
      });
  }

  /** Read a fresh snapshot; a rejection is the caller's to interpret. */
  private async readFresh(): Promise<QuotaPool[]> {
    const pools = await this.options.read();
    this.cached = { at: this.now(), pools };
    return pools;
  }
}
