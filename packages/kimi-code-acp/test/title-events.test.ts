import { describe, expect, it } from 'vitest';

import type { Event, Session as KimiSession } from '@moonshot-ai/kimi-code-sdk';

import { SessionBridge, type SessionBridgeOptions } from '../src/session';

/**
 * A custom title is not only an adapter rename: the TUI and another client can
 * set one too. The bridge sees the engine's `session.meta.updated` and tells
 * the agent, so automatic generation stands down; an engine-generated title
 * (`isCustomTitle: false`) must not freeze it, because the managed path still
 * sanitizes and renames that answer.
 */
function bridgeWith(onUserTitle: () => void) {
  const listeners: Array<(event: Event) => void> = [];
  const session = {
    id: 'session_test',
    workDir: '/tmp',
    onEvent(listener: (event: Event) => void): () => void {
      listeners.push(listener);
      return () => undefined;
    },
  };
  const bridge = new SessionBridge({
    sessionId: 'session_test',
    session: session as unknown as KimiSession,
    shadowTerminals: false,
    onUserTitle,
    send: () => undefined,
  } satisfies SessionBridgeOptions);
  const emit = (event: Record<string, unknown>): void => {
    for (const listener of [...listeners]) listener(event as unknown as Event);
  };
  return { bridge, emit };
}

describe('session.meta.updated title events', () => {
  it('reports a title the user set, wherever it was set', () => {
    let userTitles = 0;
    const { emit } = bridgeWith(() => {
      userTitles += 1;
    });
    emit({
      type: 'session.meta.updated',
      title: 'My Own Title',
      patch: { title: 'My Own Title', isCustomTitle: true },
    });
    expect(userTitles).toBe(1);
  });

  it('does not treat the engine-generated title as a user title', () => {
    let userTitles = 0;
    const { emit } = bridgeWith(() => {
      userTitles += 1;
    });
    emit({
      type: 'session.meta.updated',
      title: 'Generated Title',
      patch: { title: 'Generated Title', isCustomTitle: false },
    });
    expect(userTitles).toBe(0);
  });
});
