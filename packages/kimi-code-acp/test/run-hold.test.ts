import { describe, expect, it } from 'vitest';

import type { Event, Session as KimiSession } from '@moonshot-ai/kimi-code-sdk';

import { SessionBridge, type SessionBridgeOptions } from '../src/session';

/**
 * The run model around background work (ADR 0001, Decision 2).
 *
 * A foreground command that hits its timeout is moved to the background
 * instead of being killed. The prompt settles at that turn's end, so the
 * client can send; the task keeps running and reports later in an engine turn.
 * Cancel and close still stop the session's background tasks.
 */

type Listener = (event: Event) => void;

function fakeSession() {
  const listeners: Listener[] = [];
  const calls = { cancel: 0, paused: 0, stopped: [] as string[], prompts: 0, steers: [] as Array<string | undefined> };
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
    prompt: () => Promise.resolve({ promptId: `prompt_${calls.prompts += 1}`, state: 'running', steered: false }),
    steer: (_input: unknown, options?: { promptId?: string }) => {
      calls.steers.push(options?.promptId);
      return Promise.resolve({ promptId: options?.promptId, state: 'queued', steered: true });
    },
    cancel: () => {
      calls.cancel += 1;
      return Promise.resolve();
    },
    pauseGoal: () => {
      calls.paused += 1;
      return Promise.resolve({ goalId: 'g1', status: 'paused' });
    },
    stopBackgroundTask: (taskId: string) => {
      calls.stopped.push(taskId);
      return Promise.resolve();
    },
  };
  return {
    session,
    calls,
    emit: (event: Record<string, unknown>) => {
      for (const listener of [...listeners]) listener(event as unknown as Event);
    },
  };
}

function bridgeWith(sessionOverrides: Record<string, unknown> = {}) {
  const fake = fakeSession();
  Object.assign(fake.session, sessionOverrides);
  const notifications: Array<Record<string, unknown>> = [];
  const bridge = new SessionBridge({
    sessionId: 'session_test',
    session: fake.session as unknown as KimiSession,
    shadowTerminals: false,
    send: (notification) => {
      notifications.push(notification as unknown as Record<string, unknown>);
    },
  } satisfies SessionBridgeOptions);
  return { ...fake, bridge, notifications };
}

/** One foreground command that the engine moved to the background on timeout. */
function foregroundCommand(overrides: { runInBackground?: boolean } = {}) {
  const args = overrides.runInBackground === true
    ? { command: 'npm run dev', run_in_background: true, description: 'dev server' }
    : { command: 'make ci', timeout: 2 };
  return {
    started: {
      type: 'tool.call.started',
      agentId: 'main',
      turnId: 1,
      toolCallId: 'call_1',
      name: 'Bash',
      args,
      display: { kind: 'command', command: args.command },
    },
    taskStarted: {
      type: 'background.task.started',
      agentId: 'main',
      info: { taskId: 'call_1', kind: 'process', parentToolCallId: 'call_1', status: 'running' },
    },
    taskTerminated: {
      type: 'background.task.terminated',
      agentId: 'main',
      info: { taskId: 'call_1', kind: 'process', parentToolCallId: 'call_1', status: 'completed' },
    },
  };
}

function turnStarted(turnId = 1, origin: Record<string, unknown> = { kind: 'user' }, promptId?: string) {
  return { type: 'turn.started', agentId: 'main', turnId, origin, prompt: 'do it', ...(promptId === undefined ? {} : { promptId }) };
}

function turnEnded(turnId = 1, reason = 'completed') {
  return { type: 'turn.ended', agentId: 'main', turnId, reason };
}

/** The engine names the prompt behind a turn at its first step (`origin.kind` tells whose it is). */
function turnPrompt(turnId: number, origin: Record<string, unknown>) {
  return { type: 'turn.prompt', agentId: 'main', turnId, origin, promptId: `prompt_${turnId}`, input: [] };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Track a run's settlement without awaiting it. */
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

describe('a run and the background work its turn started', () => {
  it('settles at the turn when nothing outlives it', async () => {
    const { bridge, emit } = bridgeWith();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(turnEnded());
    await sleep(10);
    expect(state.reason).toBe('end_turn');
  });

  it('settles at the turn even while an auto-backgrounded command still runs', async () => {
    const { bridge, emit } = bridgeWith();
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    await sleep(10);
    // The command keeps running, but it no longer holds the prompt: its result
    // will arrive in an engine turn, and the client can send meanwhile.
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('does not reopen a settled run when the task ends', async () => {
    const { bridge, emit } = bridgeWith();
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    emit(command.taskTerminated);
    await sleep(40);
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('lets the result turn of a finished task run unowned', async () => {
    const { bridge, emit } = bridgeWith();
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    emit(command.taskTerminated);
    // The engine reports the result in a turn of its own; the prompt is
    // already answered, so this turn belongs to nobody.
    emit(turnStarted(2, { kind: 'task', taskId: 'call_1', status: 'completed' }));
    await sleep(30);
    expect(state.reason).toBe('end_turn');
    emit(turnEnded(2));
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('does not wait on a task the model launched in the background', async () => {
    const { bridge, emit } = bridgeWith();
    const command = foregroundCommand({ runInBackground: true });
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    await sleep(30);
    // The model gave the turn back on purpose: a dev server is not a wait.
    expect(state.reason).toBe('end_turn');
  });

  it('a cancelled turn stops the tasks it started', async () => {
    const { bridge, emit, calls } = bridgeWith();
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    bridge.cancel();
    emit(turnEnded(1, 'cancelled'));
    await sleep(10);
    expect(state.reason).toBe('cancelled');
    expect(calls.cancel).toBe(1);
    expect(calls.stopped).toEqual(['call_1']);
  });

  it('settles a cancelled turn without waiting for its tasks', async () => {
    const { bridge, emit } = bridgeWith();
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded(1, 'cancelled'));
    await sleep(10);
    expect(state.reason).toBe('cancelled');
  });

  it('settles the first prompt at its turn and runs the task result unowned', async () => {
    const { bridge, emit } = bridgeWith();
    const command = foregroundCommand();
    const first = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    await sleep(10);
    expect(first.reason).toBe('end_turn');
    // The user sends the next prompt while the task still runs; it is its own
    // turn, not part of the task's result turn.
    const second = observe(bridge.steerAsRun('and this too') as Promise<string>);
    emit(turnStarted(2, { kind: 'user' }));
    emit(turnPrompt(2, { kind: 'user' }));
    await sleep(10);
    expect(second.reason).toBeUndefined();
    emit(turnEnded(2));
    await sleep(10);
    expect(second.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
    // The command's result turn now belongs to nobody: an engine turn, not a run.
    emit(command.taskTerminated);
    emit(turnStarted(3, { kind: 'task', taskId: 'call_1', status: 'completed' }));
    emit(turnPrompt(3, { kind: 'task', taskId: 'call_1' }));
    emit(turnEnded(3));
    await sleep(10);
    expect(first.reason).toBe('end_turn');
    expect(second.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('does not hold the run behind a prompt steered during its turn', async () => {
    const { bridge, emit } = bridgeWith();
    const command = foregroundCommand();
    const first = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    // Steered while the model still works; the engine ends the turn at the step
    // boundary and runs the message as the next turn.
    const second = observe(bridge.steerAsRun('and this too') as Promise<string>);
    emit(turnEnded());
    await sleep(10);
    expect(first.reason).toBe('end_turn');
    expect(second.reason).toBeUndefined();
    emit(turnStarted(2, { kind: 'user' }));
    emit(turnPrompt(2, { kind: 'user' }));
    emit(turnEnded(2));
    await sleep(10);
    expect(second.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('a steered prompt that fails to submit leaves the settled run alone', async () => {
    const { bridge, emit } = bridgeWith({ steer: () => Promise.reject(new Error('session closed')) });
    const command = foregroundCommand();
    const first = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    await sleep(10);
    const second = observe(bridge.steerAsRun('and this too') as Promise<string>);
    await sleep(10);
    expect(second.error).toBeInstanceOf(Error);
    expect(first.reason).toBe('end_turn');
    emit(command.taskTerminated);
    await sleep(20);
    expect(first.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('settles a cancel that no turn will ever answer', async () => {
    const { bridge, emit } = bridgeWith();
    const first = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    const second = observe(bridge.steerAsRun('and this too') as Promise<string>);
    // The turn ends `completed`, so the steered run is promoted to lead the
    // next turn — which the cancel then stops before it ever starts.
    emit(turnEnded());
    await sleep(5);
    bridge.cancel();
    await sleep(10);
    expect(second.reason).toBe('cancelled');
    expect(first.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('stops the turn of a run cancelled before that turn started', async () => {
    const { bridge, emit, calls } = bridgeWith();
    const first = observe(bridge.prompt('do it') as Promise<string>);
    await sleep(5); // the engine accepted the prompt and named it
    expect(calls.prompts).toBe(1);
    // The engine cannot cancel a prompt with no active turn, so the answer is
    // ours to give and the turn is ours to stop once it starts, matched by id.
    bridge.cancel();
    await sleep(5);
    expect(first.reason).toBe('cancelled');
    expect(calls.cancel).toBe(1);
    emit(turnStarted(1, { kind: 'user' }, 'prompt_1'));
    emit(turnEnded(1, 'cancelled'));
    await sleep(5);
    expect(calls.cancel).toBe(2);
    expect(first.reason).toBe('cancelled');
    expect(bridge.isBusy()).toBe(false);
  });

  it('decides a turn that started before the cancelled run\'s id was known', async () => {
    let accept!: (value: { promptId: string }) => void;
    const { bridge, emit, calls } = bridgeWith({
      prompt: () =>
        new Promise<{ promptId: string }>((resolve) => {
          accept = resolve;
        }),
    });
    const first = observe(bridge.prompt('do it') as Promise<string>);
    bridge.cancel();
    await sleep(5);
    expect(first.reason).toBe('cancelled');
    emit(turnStarted(1, { kind: 'user' }, 'prompt_late'));
    expect(calls.cancel).toBe(1); // not known yet whose turn this is
    accept({ promptId: 'prompt_late' });
    await sleep(5);
    expect(calls.cancel).toBe(2);
  });

  it('stops a steered prompt\'s turn that the engine keeps for after the cancel', async () => {
    const { bridge, emit, calls } = bridgeWith();
    const first = observe(bridge.prompt('do it') as Promise<string>);
    await sleep(5);
    emit(turnStarted(1, { kind: 'user' }, 'prompt_1'));
    const second = observe(bridge.steerAsRun('and this too') as Promise<string>);
    const steeredId = calls.steers[0];
    expect(typeof steeredId).toBe('string');
    // The user cancels: the active turn ends cancelled and the steered run is
    // answered cancelled here — but the engine still runs the steered prompt as
    // the next turn. That turn belongs to nobody now, and must be stopped.
    bridge.cancel();
    emit(turnEnded(1, 'cancelled'));
    await sleep(5);
    expect(first.reason).toBe('cancelled');
    expect(second.reason).toBe('cancelled');
    expect(calls.cancel).toBe(1); // only the user's cancel so far
    emit(turnStarted(2, { kind: 'user' }, steeredId));
    await sleep(5);
    expect(calls.cancel).toBe(2);
    emit(turnEnded(2, 'cancelled'));
    expect(bridge.isBusy()).toBe(false);
  });

  it('does not treat a turn of a run that merely finished as an orphan', async () => {
    let accept!: (value: { promptId: string }) => void;
    const { bridge, emit, calls } = bridgeWith({
      prompt: () =>
        new Promise<{ promptId: string }>((resolve) => {
          accept = resolve;
        }),
    });
    const first = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted(1, { kind: 'user' }, 'prompt_done'));
    emit(turnEnded(1));
    await sleep(5);
    expect(first.reason).toBe('end_turn');
    // The engine acknowledges a prompt the turn already finished: that is not a
    // cancel, so its id must not be remembered as one.
    accept({ promptId: 'prompt_done' });
    await sleep(5);
    emit(turnStarted(2, { kind: 'user' }, 'prompt_done'));
    await sleep(5);
    expect(calls.cancel).toBe(0);
  });

  it('keeps every turn that starts while the cancelled id is unknown, and stops the right one', async () => {
    let accept!: (value: { promptId: string }) => void;
    const { bridge, emit, calls } = bridgeWith({
      prompt: () =>
        new Promise<{ promptId: string }>((resolve) => {
          accept = resolve;
        }),
    });
    const first = observe(bridge.prompt('do it') as Promise<string>);
    bridge.cancel();
    await sleep(5);
    expect(first.reason).toBe('cancelled');
    // The cancelled prompt's turn starts, then another unowned turn does (an
    // injected `_session/steering` message). Neither id is known to be the
    // cancelled one yet, so both are kept; the first of them is the orphan.
    emit(turnStarted(1, { kind: 'user' }, 'prompt_cancelled'));
    emit(turnStarted(2, { kind: 'user' }, 'prompt_injected'));
    expect(calls.cancel).toBe(1);
    accept({ promptId: 'prompt_cancelled' });
    await sleep(5);
    expect(calls.cancel).toBe(2);
    // The injected turn is not the cancelled one: a second id arriving must not
    // stop it, and the remembered set is cleared once the id is resolved.
    emit(turnStarted(3, { kind: 'user' }, 'prompt_injected'));
    await sleep(5);
    expect(calls.cancel).toBe(2);
  });

  it('leaves a user turn alone that no cancelled run owns', async () => {
    const { bridge, emit, calls } = bridgeWith();
    const first = observe(bridge.prompt('do it') as Promise<string>);
    await sleep(5);
    bridge.cancel();
    await sleep(5);
    // `_session/steering` into an idle session starts a user turn with no run.
    emit(turnStarted(1, { kind: 'user' }, 'injected_by_client'));
    await sleep(5);
    expect(calls.cancel).toBe(1);
    // A task's result turn reuses a prompt id only by coincidence of naming:
    // an engine-started turn is never a cancelled prompt's.
    emit(turnStarted(2, { kind: 'task', taskId: 'bash_1', status: 'completed' }));
    await sleep(5);
    expect(calls.cancel).toBe(1);
    expect(first.reason).toBe('cancelled');
  });

  it('holds a goal run across its turns until the goal stops', async () => {
    const { bridge, emit } = bridgeWith();
    // The objective itself is the goal's first turn, run under the goal's run.
    const goal = observe(bridge.prompt('ship it', undefined, { goal: true }) as Promise<string>);
    await sleep(5);
    // Each turn ends; the goal keeps going, so the run must not.
    emit(turnStarted(1, { kind: 'user' }, 'prompt_1'));
    emit(turnEnded(1));
    await sleep(5);
    expect(goal.reason).toBeUndefined();
    expect(bridge.isBusy()).toBe(true);
    emit(turnStarted(2, { kind: 'system_trigger', name: 'goal_continuation' }));
    emit(turnEnded(2));
    await sleep(5);
    expect(goal.reason).toBeUndefined();
    // The goal completes: the run that was waiting for it settles.
    emit({
      type: 'goal.updated',
      agentId: 'main',
      snapshot: {
        goalId: 'g1',
        status: 'complete',
        objective: 'ship it',
        turnsUsed: 2,
        tokensUsed: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    await sleep(5);
    expect(goal.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('cancelling a goal run pauses the goal and settles cancelled', async () => {
    const { bridge, emit, calls } = bridgeWith();
    const goal = observe(bridge.prompt('ship it', undefined, { goal: true }) as Promise<string>);
    await sleep(5);
    emit(turnStarted(1, { kind: 'user' }, 'prompt_1'));
    emit(turnEnded(1));
    await sleep(5);
    bridge.cancel();
    await sleep(5);
    expect(goal.reason).toBe('cancelled');
    expect(calls.paused).toBe(1);
    expect(bridge.isBusy()).toBe(false);
  });

  it('ignores the tasks of child agents and of a settled run', async () => {
    const { bridge, emit } = bridgeWith();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit({ ...foregroundCommand().taskStarted, agentId: 'child' });
    emit(turnEnded());
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    // A task that starts after the run settled cannot reopen it.
    emit(foregroundCommand().taskStarted);
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });
  it('does not let an old turn or another prompt settle a newer run', async () => {
    const { bridge, emit } = bridgeWith();
    // The previous turn is still ending when the new prompt is submitted.
    emit(turnStarted(8));
    const run = observe(bridge.prompt('continue') as Promise<string>);
    await sleep(10);

    // A background task's prompt.completed can land in the same tick; it does
    // not own this run.
    emit({ type: 'prompt.completed', agentId: 'main', promptId: 'task:bash-1:completed', reason: 'completed' });
    await sleep(5);
    expect(run.reason).toBeUndefined();

    // The old turn ending must not answer the new prompt either.
    emit(turnEnded(8));
    await sleep(5);
    expect(run.reason).toBeUndefined();

    // The new run's own turn settles it.
    emit(turnEnded(9));
    await sleep(5);
    expect(run.reason).toBe('end_turn');
  });

  it('settles a run on its own prompt.completed', async () => {
    const { bridge, emit } = bridgeWith();
    const run = observe(bridge.prompt('do it') as Promise<string>);
    await sleep(10);
    emit({ type: 'prompt.completed', agentId: 'main', promptId: 'prompt_1', reason: 'completed' });
    await sleep(5);
    expect(run.reason).toBe('end_turn');
  });

  it('stops a background task when cancel arrives after its prompt settled', async () => {
    const { bridge, emit, calls } = bridgeWith();
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);

    bridge.cancel();
    await sleep(10);
    expect(calls.stopped).toEqual(['call_1']);
  });

  it('does not settle a goal run when its background task ends', async () => {
    const { bridge, emit } = bridgeWith();
    const command = foregroundCommand();
    const goal = observe(bridge.prompt('ship it', undefined, { goal: true }) as Promise<string>);
    await sleep(5);
    emit(turnStarted(1, { kind: 'user' }, 'prompt_1'));
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded(1));
    await sleep(10);
    expect(goal.reason).toBeUndefined();

    emit(command.taskTerminated);
    await sleep(20);
    expect(goal.reason).toBeUndefined();

    emit({
      type: 'goal.updated',
      agentId: 'main',
      snapshot: {
        goalId: 'g1',
        status: 'complete',
        objective: 'ship it',
        turnsUsed: 1,
        tokensUsed: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    await sleep(5);
    expect(goal.reason).toBe('end_turn');
  });

  it('reports a live turn during an unowned result turn', async () => {
    const { bridge, emit } = bridgeWith();
    emit(turnStarted(1, { kind: 'task', taskId: 'call_1' }));
    expect(bridge.hasLiveTurn()).toBe(true);
    expect(bridge.isBusy()).toBe(false);
    emit(turnEnded(1));
    expect(bridge.hasLiveTurn()).toBe(false);
  });

});
