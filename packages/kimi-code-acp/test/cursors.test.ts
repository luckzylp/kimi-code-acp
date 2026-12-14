import { describe, expect, it } from 'vitest';

import type { Event, Session as KimiSession } from '@moonshot-ai/kimi-code-sdk';

import { SessionBridge, type SessionBridgeOptions } from '../src/session';

/**
 * Rewind cursors against the event order of engine 2.10.
 *
 * 2.10 forwards `prompt.submitted` and `prompt.aborted` to the SDK host (2.9
 * dropped both), so a user prompt is now reported once when the engine accepts
 * it and again, as `turn.prompt`, when its turn begins. The first report is not
 * a rewind anchor: the prompt may still be queued, or be aborted before its
 * turn starts.
 */

type Listener = (event: Event) => void;

function bridgeWith(
  options: { cursors?: boolean; rewind?: boolean } = {},
) {
  const { cursors = true, rewind = false } = options;
  const listeners: Listener[] = [];
  const promptIds: string[] = [];
  const session = {
    id: 'session_test',
    workDir: '/tmp',
    onEvent(listener: Listener): () => void {
      listeners.push(listener);
      return () => undefined;
    },
    prompt: () => {
      const promptId = promptIds.shift() ?? 'prompt_unnamed';
      return Promise.resolve({ promptId, state: 'running', steered: false });
    },
    cancel: () => Promise.resolve(),
  };
  const notifications: Array<Record<string, unknown>> = [];
  const bridge = new SessionBridge({
    sessionId: 'session_test',
    session: session as unknown as KimiSession,
    shadowTerminals: false,
    holdForTaskResults: false,
    cursors,
    rewind,
    send: (notification) => {
      notifications.push(notification as unknown as Record<string, unknown>);
    },
  } satisfies SessionBridgeOptions);
  return {
    bridge,
    notifications,
    emit: (event: Record<string, unknown>) => {
      for (const listener of [...listeners]) listener(event as unknown as Event);
    },
    nameNextPrompt: (promptId: string) => promptIds.push(promptId),
  };
}

const submitted = (promptId: string) => ({
  type: 'prompt.submitted',
  agentId: 'main',
  promptId,
  userMessageId: promptId,
  status: 'running',
  content: [],
  origin: { kind: 'user' },
  createdAt: '2026-12-10T00:00:00.000Z',
});

const aborted = (promptId: string) => ({
  type: 'prompt.aborted',
  agentId: 'main',
  promptId,
  abortedAt: '2026-12-10T00:00:01.000Z',
});

const turnPrompt = (turnId: number, promptId: string) => ({
  type: 'turn.prompt',
  agentId: 'main',
  turnId,
  promptId,
  origin: { kind: 'user' },
  input: [],
});

const turnStarted = (turnId: number, promptId: string) => ({
  type: 'turn.started',
  agentId: 'main',
  turnId,
  promptId,
  origin: { kind: 'user' },
  prompt: 'do it',
});

const assistantDelta = (turnId: number, delta: string) => ({
  type: 'assistant.delta',
  agentId: 'main',
  turnId,
  delta,
});

const turnEnded = (turnId: number, reason = 'completed') => ({
  type: 'turn.ended',
  agentId: 'main',
  turnId,
  reason,
});

/** One answered user turn, in the order engine 2.10 reports it. */
async function runTurn(
  ctx: ReturnType<typeof bridgeWith>,
  turnId: number,
  promptId: string,
): Promise<string> {
  ctx.nameNextPrompt(promptId);
  const run = ctx.bridge.prompt('do it') as Promise<string>;
  ctx.emit(submitted(promptId));
  ctx.emit(turnPrompt(turnId, promptId));
  ctx.emit(turnStarted(turnId, promptId));
  ctx.emit(assistantDelta(turnId, 'answer'));
  ctx.emit(turnEnded(turnId));
  const reason = await run;
  await ctx.bridge.flush();
  return reason;
}

function cursorUpdates(ctx: ReturnType<typeof bridgeWith>) {
  return ctx.notifications
    .map((notification) => notification['update'] as Record<string, unknown>)
    .filter((update) => update['sessionUpdate'] === 'cursor_update');
}

describe('rewind cursors', () => {
  it('announce one cursor for a prompt the engine reports at submission and again at its turn', async () => {
    const ctx = bridgeWith();
    await runTurn(ctx, 1, 'msg_1');
    await runTurn(ctx, 2, 'msg_2');

    const cursors = cursorUpdates(ctx);
    expect(cursors).toHaveLength(1);
    expect(cursors[0]?.['cursorId']).toBe('before:msg_2');
    // Anchored after the answer the client already holds, not before a message
    // the v1 client never echoes.
    expect(cursors[0]?.['anchor']).toMatchObject({
      type: 'agent_message',
      position: 'after',
    });
    expect(cursors[0]?.['capabilities']).toEqual({ fork: {} });
    expect(ctx.bridge.userMessageCount()).toBe(2);
    expect(ctx.bridge.rewindIndex('before:msg_2')).toBe(1);
    expect(ctx.bridge.forkTurnIndex('before:msg_2')).toBe(1);
  });

  it('offer rewind on a cursor only to a client that declared session.rewind', async () => {
    const gated = bridgeWith();
    await runTurn(gated, 1, 'msg_1');
    await runTurn(gated, 2, 'msg_2');
    expect(cursorUpdates(gated)[0]?.['capabilities']).toEqual({ fork: {} });

    const rewinding = bridgeWith({ rewind: true });
    await runTurn(rewinding, 1, 'msg_1');
    await runTurn(rewinding, 2, 'msg_2');
    expect(cursorUpdates(rewinding)[0]?.['capabilities']).toEqual({ fork: {}, rewind: {} });
  });

  it('report a rewind to a client that declared session.rewind', async () => {
    const ctx = bridgeWith({ rewind: true });
    await runTurn(ctx, 1, 'msg_1');
    await ctx.bridge.publishRewind('before:msg_1');

    const rewound = ctx.notifications
      .map((notification) => notification['update'] as Record<string, unknown>)
      .filter((update) => update['sessionUpdate'] === 'session_rewound');
    expect(rewound).toEqual([{ sessionUpdate: 'session_rewound', cursorId: 'before:msg_1' }]);
  });

  it('send no session_rewound to a client that did not declare it', async () => {
    const ctx = bridgeWith();
    await runTurn(ctx, 1, 'msg_1');
    await ctx.bridge.publishRewind('before:msg_1');
    expect(
      ctx.notifications.some(
        (notification) =>
          (notification['update'] as Record<string, unknown>)['sessionUpdate'] === 'session_rewound',
      ),
    ).toBe(false);
  });

  it('wait for a cancelled run to stop before a rewind continues', async () => {
    const ctx = bridgeWith({ rewind: true });
    await runTurn(ctx, 1, 'msg_1');
    ctx.nameNextPrompt('msg_2');
    const run = ctx.bridge.prompt('do it') as Promise<string>;
    ctx.emit(submitted('msg_2'));
    ctx.emit(turnPrompt(2, 'msg_2'));
    ctx.emit(turnStarted(2, 'msg_2'));
    expect(ctx.bridge.isBusy()).toBe(true);
    expect(await ctx.bridge.waitUntilIdle(20)).toBe(false);

    ctx.bridge.cancel();
    // The engine answers the cancel at its step boundary; the run settles then.
    ctx.emit(turnEnded(2, 'cancelled'));
    expect(await ctx.bridge.waitUntilIdle(1_000)).toBe(true);
    expect(await run).toBe('cancelled');
  });

  it('keep announcing every later prompt when no answer precedes it', async () => {
    const ctx = bridgeWith();
    await runTurn(ctx, 1, 'msg_1');
    await runTurn(ctx, 2, 'msg_2');
    await runTurn(ctx, 3, 'msg_3');
    expect(cursorUpdates(ctx).map((update) => update['cursorId'])).toEqual(['before:msg_2', 'before:msg_3']);
  });

  it('do not count a prompt the engine aborted before its turn', async () => {
    const ctx = bridgeWith();
    await runTurn(ctx, 1, 'msg_1');
    // Accepted, then cancelled while still queued: no turn, nothing to undo.
    ctx.emit(submitted('msg_2'));
    ctx.emit(aborted('msg_2'));
    await runTurn(ctx, 2, 'msg_3');

    expect(cursorUpdates(ctx).map((update) => update['cursorId'])).toEqual(['before:msg_3']);
    expect(ctx.bridge.userMessageCount()).toBe(2);
    // Dropping the last message is one undo step, not two.
    expect(ctx.bridge.rewindIndex('before:msg_3')).toBe(1);
    expect(ctx.bridge.forkTurnIndex('before:msg_3')).toBe(1);
  });

  it('are recorded for rewind but not announced without the cursors capability', async () => {
    const ctx = bridgeWith({ cursors: false });
    await runTurn(ctx, 1, 'msg_1');
    await runTurn(ctx, 2, 'msg_2');
    expect(cursorUpdates(ctx)).toHaveLength(0);
    expect(ctx.bridge.userMessageCount()).toBe(2);
    expect(ctx.bridge.rewindIndex('before:msg_2')).toBe(1);
  });
});
