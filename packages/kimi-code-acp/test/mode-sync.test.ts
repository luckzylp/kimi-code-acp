import { describe, expect, it } from 'vitest';

import type { Event, Session as KimiSession } from '@moonshot-ai/kimi-code-sdk';

import { SessionBridge, type SessionBridgeOptions } from '../src/session';

/**
 * The mode picker follows the engine (#5404). Plan mode is not only entered by
 * `session/set_mode`: approving a reviewed plan, a restored session that comes
 * back in Plan, or a slash command in another client all move it.
 */

type Listener = (event: Event) => void;

function bridgeWith(status: { planMode?: boolean; permission?: string }) {
  const listeners: Listener[] = [];
  const notifications: Array<Record<string, unknown>> = [];
  const current = { ...status };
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
    getStatus: () =>
      Promise.resolve({
        planMode: current.planMode ?? false,
        permission: current.permission ?? 'manual',
        contextTokens: 0,
        maxContextTokens: 100,
      }),
    prompt: () => Promise.resolve({ promptId: 'prompt_1', state: 'running', steered: false }),
    steer: () => Promise.resolve({ state: 'queued', steered: true }),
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
    current,
    emit: (event: Record<string, unknown>) => {
      for (const listener of [...listeners]) listener(event as unknown as Event);
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function modeUpdates(notifications: Array<Record<string, unknown>>) {
  return notifications
    .map((notification) => notification.update as Record<string, unknown>)
    .filter((update) => update['sessionUpdate'] === 'current_mode_update')
    .map((update) => update['currentModeId']);
}

describe('mode picker sync', () => {
  it('publishes Plan when the engine enters it on its own', async () => {
    const { bridge, emit, notifications, current } = bridgeWith({ planMode: false });
    bridge.primeMode('default');
    current.planMode = true;
    emit({ type: 'agent.status.updated', agentId: 'main', planMode: true });
    await sleep(10);
    expect(modeUpdates(notifications)).toEqual(['plan']);
  });

  it('publishes the permission mode when a slash command changed it', async () => {
    const { bridge, emit, notifications, current } = bridgeWith({ permission: 'manual' });
    bridge.primeMode('default');
    current.permission = 'yolo';
    emit({ type: 'agent.status.updated', agentId: 'main', permission: 'yolo' });
    await sleep(10);
    expect(modeUpdates(notifications)).toEqual(['yolo']);
  });

  it('does not repeat a mode the client already shows', async () => {
    const { bridge, emit, notifications } = bridgeWith({ planMode: false });
    bridge.primeMode('default');
    emit({ type: 'agent.status.updated', agentId: 'main', planMode: false, permission: 'manual' });
    await sleep(10);
    expect(modeUpdates(notifications)).toEqual([]);
  });

  it('ignores a status that carries no mode', async () => {
    const { bridge, emit, notifications } = bridgeWith({});
    bridge.primeMode('default');
    emit({ type: 'agent.status.updated', agentId: 'main', contextTokens: 12 });
    await sleep(10);
    expect(modeUpdates(notifications)).toEqual([]);
  });

  it('publishes once when the adapter itself sets the mode', async () => {
    const { bridge, notifications, current } = bridgeWith({ planMode: false });
    bridge.primeMode('default');
    current.planMode = true;
    await bridge.publishMode('plan');
    await bridge.publishMode('plan');
    expect(modeUpdates(notifications)).toEqual(['plan']);
  });
});
