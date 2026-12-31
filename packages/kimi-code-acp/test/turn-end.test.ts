import { describe, expect, it } from 'vitest';

import { RequestError } from '@agentclientprotocol/sdk/unstable';
import type { Event, Session as KimiSession } from '@moonshot-ai/kimi-code-sdk';

import { SessionBridge, type SessionBridgeOptions } from '../src/session';
import { answerForTurnEnd } from '../src/turn-end';

/**
 * A turn that fails answers `session/prompt` with the reason instead of a
 * silent `end_turn` (#5357): the editor shows a rejected model request, an
 * expired sign-in or a step limit, and a turn the user cancelled still reads
 * as cancelled rather than an error.
 */

type Listener = (event: Event) => void;

function bridgeWith() {
  const listeners: Listener[] = [];
  const notifications: Array<Record<string, unknown>> = [];
  const session = {
    id: 'session_test',
    workDir: '/tmp',
    onEvent(listener: Listener): () => void {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index !== -1) listeners.splice(index, 1);
      };
    },
    prompt: () => Promise.resolve({ promptId: 'prompt_1', state: 'running', steered: false }),
    steer: (_input: unknown, options?: { promptId?: string }) =>
      Promise.resolve({ promptId: options?.promptId, state: 'queued', steered: true }),
    cancel: () => Promise.resolve(),
    pauseGoal: () => Promise.resolve({ goalId: 'g1', status: 'paused' }),
    stopBackgroundTask: () => Promise.resolve(),
  };
  const bridge = new SessionBridge({
    sessionId: 'session_test',
    session: session as unknown as KimiSession,
    shadowTerminals: false,
    holdForTaskResults: false,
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
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function observe(run: Promise<string>) {
  const state: { reason?: string; error?: unknown } = {};
  void run.then(
    (reason) => {
      state.reason = reason;
    },
    (error: unknown) => {
      state.error = error;
    },
  );
  return state;
}

function turnEnded(reason: string, error?: Record<string, unknown>) {
  return { type: 'turn.ended', agentId: 'main', turnId: 1, reason, ...(error === undefined ? {} : { error }) };
}

describe('answerForTurnEnd', () => {
  it('answers a completed turn with end_turn', () => {
    expect(answerForTurnEnd('completed', undefined)).toEqual({ stopReason: 'end_turn' });
  });

  it('answers a reply cut off by the output limit with max_tokens', () => {
    expect(answerForTurnEnd('completed', undefined, false, true)).toEqual({ stopReason: 'max_tokens' });
  });

  it('answers a cancelled turn with cancelled', () => {
    expect(answerForTurnEnd('cancelled', undefined)).toEqual({ stopReason: 'cancelled' });
  });

  it('keeps a refused response a refusal, not an error', () => {
    expect(answerForTurnEnd('failed', { code: 'provider.filtered' })).toEqual({ stopReason: 'refusal' });
  });

  it('does not turn a cancel into an error', () => {
    expect(answerForTurnEnd('failed', { code: 'loop.aborted' }, true)).toEqual({ stopReason: 'cancelled' });
  });

  it('answers an auth failure with authRequired', () => {
    const answer = answerForTurnEnd('failed', { code: 'provider.auth_error', message: 'token expired' });
    expect('error' in answer).toBe(true);
    if (!('error' in answer)) return;
    expect(answer.error.code).toBe(-32000);
    expect(answer.error.message).toContain('token expired');
  });

  it('answers any other failure with an internal error carrying the engine code', () => {
    const answer = answerForTurnEnd('failed', { code: 'loop.max_steps_exceeded', message: 'step limit' });
    expect('error' in answer).toBe(true);
    if (!('error' in answer)) return;
    expect(answer.error.code).toBe(-32603);
    expect(answer.error.message).toBe('step limit');
    expect(answer.error.data).toEqual({ code: 'loop.max_steps_exceeded' });
  });

  it('names a failure the engine sent no message for', () => {
    const answer = answerForTurnEnd('failed', { code: 'loop.max_steps_exceeded' });
    if (!('error' in answer)) throw new Error('expected an error answer');
    expect(answer.error.message).toBeTruthy();
  });
});

describe('a failed turn answers its prompt', () => {
  it('rejects with an internal error instead of end_turn', async () => {
    const { bridge, emit } = bridgeWith();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit({ type: 'turn.started', agentId: 'main', turnId: 1, origin: { kind: 'user' } });
    emit(turnEnded('failed', { code: 'provider.request_rejected', message: 'model request rejected' }));
    await sleep(10);
    expect(state.reason).toBeUndefined();
    expect(state.error).toBeInstanceOf(RequestError);
    const error = state.error as RequestError;
    expect(error.code).toBe(-32603);
    expect(error.message).toBe('model request rejected');
    expect(error.data).toEqual({ code: 'provider.request_rejected' });
  });

  it('rejects an expired sign-in with authRequired', async () => {
    const { bridge, emit } = bridgeWith();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit({ type: 'turn.started', agentId: 'main', turnId: 1, origin: { kind: 'user' } });
    emit(turnEnded('failed', { code: 'auth.token_missing', message: 'sign in again' }));
    await sleep(10);
    expect((state.error as RequestError).code).toBe(-32000);
  });

  it('resolves a filtered response as a refusal', async () => {
    const { bridge, emit } = bridgeWith();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit({ type: 'turn.started', agentId: 'main', turnId: 1, origin: { kind: 'user' } });
    emit(turnEnded('failed', { code: 'provider.filtered', message: 'blocked' }));
    await sleep(10);
    expect(state.reason).toBe('refusal');
  });

  it('keeps a cancelled prompt cancelled when the engine reports the teardown as failed', async () => {
    const { bridge, emit } = bridgeWith();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit({ type: 'turn.started', agentId: 'main', turnId: 1, origin: { kind: 'user' } });
    bridge.cancel();
    emit(turnEnded('failed', { code: 'loop.aborted', message: 'aborted' }));
    await sleep(10);
    expect(state.reason).toBe('cancelled');
    expect(state.error).toBeUndefined();
  });

  it('reports a truncated step as max_tokens at turn end', async () => {
    const { bridge, emit } = bridgeWith();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit({ type: 'turn.started', agentId: 'main', turnId: 1, origin: { kind: 'user' } });
    emit({ type: 'turn.step.completed', agentId: 'main', turnId: 1, step: 0, finishReason: 'truncated' });
    emit(turnEnded('completed'));
    await sleep(10);
    expect(state.reason).toBe('max_tokens');
    expect(state.error).toBeUndefined();
  });

  it('leaves the plan open when the turn failed', async () => {
    const { bridge, emit, notifications } = bridgeWith();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit({ type: 'turn.started', agentId: 'main', turnId: 1, origin: { kind: 'user' } });
    emit({
      type: 'tool.call.started',
      agentId: 'main',
      turnId: 1,
      toolCallId: 'todo_1',
      name: 'TodoList',
      args: { todos: [{ title: 'current step', status: 'in_progress' }] },
      display: { kind: 'todo_list', items: [{ title: 'current step', status: 'in_progress' }] },
    });
    emit(turnEnded('failed', { code: 'loop.max_steps_exceeded', message: 'step limit' }));
    await bridge.flush();
    await sleep(10);
    expect(state.error).toBeDefined();
    // The plan card is not closed: the turn did not finish what it listed.
    const plans = notifications
      .map((notification) => notification.update as { sessionUpdate?: string; entries?: Array<{ status: string }> })
      .filter((update) => update.sessionUpdate === 'plan');
    expect(plans.at(-1)?.entries?.map((entry) => entry.status)).toEqual(['in_progress']);
  });
});
