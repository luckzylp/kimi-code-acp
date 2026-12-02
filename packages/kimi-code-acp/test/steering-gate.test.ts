import { describe, expect, it } from 'vitest';

import type { Event, Session as KimiSession } from '@moonshot-ai/kimi-code-sdk';

import { SessionBridge, type SessionBridgeOptions } from '../src/session';

/**
 * Steering must wait for an open user dialog. Injecting a message while the
 * user is answering a question or a permission prompt would move the turn on
 * before the answer arrives.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function bridgeWith() {
  const notifications: unknown[] = [];
  const calls = { steers: 0, cancel: 0 };
  const session = {
    id: 'session_test',
    workDir: '/tmp',
    onEvent(_listener: (event: Event) => void): () => void {
      return () => undefined;
    },
    prompt: () => Promise.resolve({ promptId: 'prompt_1', state: 'running', steered: false }),
    steer: () => {
      calls.steers += 1;
      return Promise.resolve({ promptId: 'prompt_1', state: 'queued', steered: true });
    },
    cancel: () => {
      calls.cancel += 1;
      return Promise.resolve();
    },
    stopBackgroundTask: () => Promise.resolve(),
  };
  const bridge = new SessionBridge({
    sessionId: 'session_test',
    session: session as unknown as KimiSession,
    shadowTerminals: false,
    holdForTaskResults: false,
    send: (notification) => {
      notifications.push(notification);
    },
  } satisfies SessionBridgeOptions);
  return { bridge, calls };
}

function observe(run: Promise<string>) {
  const state: { reason?: string } = {};
  void run.then((reason) => {
    state.reason = reason;
  });
  return state;
}

describe('steering and an open user dialog', () => {
  it('defers a steer until the dialog closes', async () => {
    const { bridge, calls } = bridgeWith();
    const end = bridge.beginUserInput();
    const pending = bridge.steer([{ type: 'text', text: 'later' }] as never);
    await sleep(10);
    expect(calls.steers).toBe(0);
    end();
    await pending;
    expect(calls.steers).toBe(1);
  });

  it('defers a steered prompt until the dialog closes', async () => {
    const { bridge, calls } = bridgeWith();
    const end = bridge.beginUserInput();
    const run = bridge.steerAsRun('later') as Promise<string>;
    await sleep(10);
    expect(calls.steers).toBe(0);
    end();
    await sleep(10);
    expect(calls.steers).toBe(1);
    // The run stays pending until its turn, so settle it to keep the test tidy.
    bridge.cancel();
    await run.catch(() => undefined);
  });

  it('drops a steered prompt that was cancelled while the dialog was open', async () => {
    const { bridge, calls } = bridgeWith();
    const end = bridge.beginUserInput();
    const state = observe(bridge.steerAsRun('later') as Promise<string>);
    bridge.cancel();
    end();
    await sleep(10);
    expect(state.reason).toBe('cancelled');
    expect(calls.steers).toBe(0);
  });

  it('waits for every open dialog before injecting', async () => {
    const { bridge, calls } = bridgeWith();
    const first = bridge.beginUserInput();
    const second = bridge.beginUserInput();
    const pending = bridge.steer([{ type: 'text', text: 'later' }] as never);
    first();
    await sleep(10);
    expect(calls.steers).toBe(0);
    second();
    await pending;
    expect(calls.steers).toBe(1);
  });
});
