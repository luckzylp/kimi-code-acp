import { describe, expect, it } from 'vitest';

import type { Event, Session as KimiSession } from '@moonshot-ai/kimi-code-sdk';

import { retryDescription } from '../src/activity';
import { SessionBridge, type SessionBridgeOptions } from '../src/session';

/**
 * Model-retry progress (#5417). The engine backs off and retries a failed
 * model request; without an update the editor shows a turn that does nothing
 * for as long as the backoff lasts. A client that declares `notices` gets a
 * structured warning, any other gets one line in the transcript.
 */

type Listener = (event: Event) => void;

function bridgeWith(options: { notices?: boolean } = {}) {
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
    steer: (_input: unknown, opts?: { promptId?: string }) =>
      Promise.resolve({ promptId: opts?.promptId, state: 'queued', steered: true }),
    cancel: () => Promise.resolve(),
    pauseGoal: () => Promise.resolve({ goalId: 'g1', status: 'paused' }),
    stopBackgroundTask: () => Promise.resolve(),
  };
  const bridge = new SessionBridge({
    sessionId: 'session_test',
    session: session as unknown as KimiSession,
    shadowTerminals: false,
    holdForTaskResults: false,
    ...(options.notices === true ? { notices: true } : {}),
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

function retrying(overrides: Record<string, unknown> = {}) {
  return {
    type: 'turn.step.retrying',
    agentId: 'main',
    turnId: 1,
    step: 1,
    failedAttempt: 1,
    nextAttempt: 2,
    maxAttempts: 4,
    delayMs: 2_000,
    errorName: 'APIProviderRateLimitError',
    errorMessage: 'rate limited, please wait',
    ...overrides,
  };
}

function updatesOf(notifications: Array<Record<string, unknown>>) {
  return notifications.map((notification) => notification.update as Record<string, unknown>);
}

describe('retryDescription', () => {
  it('says when the next attempt comes and what failed', () => {
    expect(
      retryDescription({
        delayMs: 2_000,
        errorName: 'APIProviderRateLimitError',
        errorMessage: 'rate limited',
        statusCode: 429,
      }),
    ).toBe('in 2s · APIProviderRateLimitError · 429 · rate limited');
  });

  it('reads an immediate retry as immediate', () => {
    expect(retryDescription({ delayMs: 0, errorName: 'E', errorMessage: 'boom' })).toBe(
      'immediately · E · boom',
    );
  });

  it('flattens a multi-line provider message', () => {
    expect(retryDescription({ delayMs: 1_000, errorName: 'E', errorMessage: 'a\n\n  b\tc ' })).toBe(
      'in 1s · E · a b c',
    );
  });

  it('cuts a paragraph to one readable line', () => {
    const description = retryDescription({ delayMs: 1_000, errorName: 'E', errorMessage: 'x'.repeat(400) });
    expect(description.length).toBe(240);
    expect(description.endsWith('…')).toBe(true);
  });
});

describe('a retrying model request', () => {
  it('reaches a notice-capable client as a warning', async () => {
    const { bridge, emit, notifications } = bridgeWith({ notices: true });
    void bridge.prompt('do it');
    emit({ type: 'turn.started', agentId: 'main', turnId: 1, origin: { kind: 'user' } });
    emit(retrying());
    await bridge.flush();
    void bridge.prompt;
    const notice = updatesOf(notifications).find((update) => update['sessionUpdate'] === 'notice');
    expect(notice).toMatchObject({
      severity: 'warning',
      title: 'Model request failed; retrying (attempt 2)',
    });
    expect(String(notice?.['description'])).toContain('rate limited');
  });

  it('reaches any other client as one transcript line', async () => {
    const { bridge, emit, notifications } = bridgeWith();
    void bridge.prompt('do it');
    emit({ type: 'turn.started', agentId: 'main', turnId: 1, origin: { kind: 'user' } });
    emit(retrying());
    await bridge.flush();
    const line = updatesOf(notifications).find((update) => update['sessionUpdate'] === 'agent_message_chunk');
    expect(JSON.stringify(line)).toContain('retrying (attempt 2)');
  });

  it('stays quiet once the turn is over', async () => {
    const { bridge, emit, notifications } = bridgeWith({ notices: true });
    void bridge.prompt('do it');
    emit({ type: 'turn.started', agentId: 'main', turnId: 1, origin: { kind: 'user' } });
    emit({ type: 'turn.ended', agentId: 'main', turnId: 1, reason: 'completed' });
    await sleep(10);
    emit(retrying());
    await bridge.flush();
    expect(updatesOf(notifications).some((update) => update['sessionUpdate'] === 'notice')).toBe(false);
  });
});
