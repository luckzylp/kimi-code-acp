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
  const calls = { cancel: 0, paused: 0, stopped: [] as string[], prompts: 0, steers: [] as Array<string | undefined>, compacts: 0, cancelCompactions: 0 };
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
    compact: () => {
      calls.compacts += 1;
      return Promise.resolve();
    },
    cancelCompaction: () => {
      calls.cancelCompactions += 1;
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

function bridgeWith(sessionOverrides: Record<string, unknown> = {}, bridgeOptions: Record<string, unknown> = {}) {
  const fake = fakeSession();
  Object.assign(fake.session, sessionOverrides);
  const notifications: Array<Record<string, unknown>> = [];
  const bridge = new SessionBridge({
    sessionId: 'session_test',
    session: fake.session as unknown as KimiSession,
    shadowTerminals: false,
    // Production v1 enables this; the default-off tests below exercise the
    // other arrangements explicitly.
    holdForTaskResults: false,
    ...bridgeOptions,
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

function promptSteered(promptId: string) {
  return { type: 'prompt.steered', agentId: 'main', messageId: promptId, promptIds: [promptId], content: [] };
}

function turnStarted(turnId = 1, origin: Record<string, unknown> = { kind: 'user' }, promptId?: string) {
  return { type: 'turn.started', agentId: 'main', turnId, origin, prompt: 'do it', ...(promptId === undefined ? {} : { promptId }) };
}

function turnEnded(turnId = 1, reason = 'completed') {
  return { type: 'turn.ended', agentId: 'main', turnId, reason };
}

/** The engine names the prompt behind a turn at its first step (`origin.kind` tells whose it is). */
function turnPrompt(turnId: number, origin: Record<string, unknown>, promptId = `prompt_${turnId}`) {
  return { type: 'turn.prompt', agentId: 'main', turnId, origin, promptId, input: [] };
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

  it('lets the result turn of a finished task run as an adopted turn', async () => {
    const { bridge, emit } = bridgeWith();
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    emit(command.taskTerminated);
    // The engine reports the result in a turn of its own; the prompt is
    // already answered, so the turn is adopted and keeps the session busy.
    emit(turnStarted(2, { kind: 'task', taskId: 'call_1', status: 'completed' }));
    await sleep(30);
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(true);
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
    const { bridge, emit, calls } = bridgeWith();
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
    emit(turnStarted(2, { kind: 'user' }, calls.steers[0]));
    emit(turnPrompt(2, { kind: 'user' }, calls.steers[0]));
    await sleep(10);
    expect(second.reason).toBeUndefined();
    emit(turnEnded(2));
    await sleep(10);
    expect(second.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
    // The command's result turn is adopted: busy while it runs, idle after.
    emit(command.taskTerminated);
    emit(turnStarted(3, { kind: 'task', taskId: 'call_1', status: 'completed' }));
    emit(turnPrompt(3, { kind: 'task', taskId: 'call_1' }));
    expect(bridge.isBusy()).toBe(true);
    emit(turnEnded(3));
    await bridge.flush();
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

  it('stops the turn of a cancelled run while its prompt submission is still pending', async () => {
    let finish!: () => void;
    let submittedId: string | undefined;
    const { bridge, emit, calls } = bridgeWith({
      prompt: (_input: unknown, options?: { promptId?: string }) => {
        submittedId = options?.promptId;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });
    const first = observe(bridge.prompt('do it') as Promise<string>);
    bridge.cancel();
    await sleep(5);
    expect(first.reason).toBe('cancelled');
    expect(typeof submittedId).toBe('string');
    emit(turnStarted(1, { kind: 'user' }, submittedId));
    await sleep(5);
    expect(calls.cancel).toBe(2);
    finish();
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

  it('stops only the cancelled prompt\'s turn among the turns that follow the cancel', async () => {
    let finish!: () => void;
    let submittedId: string | undefined;
    const { bridge, emit, calls } = bridgeWith({
      prompt: (_input: unknown, options?: { promptId?: string }) => {
        submittedId = options?.promptId;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });
    const first = observe(bridge.prompt('do it') as Promise<string>);
    bridge.cancel();
    await sleep(5);
    expect(first.reason).toBe('cancelled');
    // The cancelled prompt's turn starts after the cancel; it is the orphan.
    emit(turnStarted(1, { kind: 'user' }, submittedId));
    expect(calls.cancel).toBe(2);
    // Another unowned turn (an injected `_session/steering` message) is left
    // alone: its id is not the cancelled prompt's.
    emit(turnStarted(2, { kind: 'user' }, 'prompt_injected'));
    await sleep(5);
    expect(calls.cancel).toBe(2);
    finish();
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
    // An adopted engine turn is still running when the new prompt arrives, so
    // the prompt is steered behind it.
    emit(turnStarted(8, { kind: 'task', taskId: 'bash-1', status: 'completed' }, 'task:bash-1:completed'));
    const run = observe(bridge.steerAsRun('continue') as Promise<string>);
    await sleep(10);

    // The adopted turn's own prompt.completed settles the adopted run only.
    emit({ type: 'prompt.completed', agentId: 'main', promptId: 'task:bash-1:completed', reason: 'completed' });
    await sleep(5);
    expect(run.reason).toBeUndefined();

    // The old turn ending must not answer the new prompt either.
    emit(turnEnded(8));
    await sleep(5);
    expect(run.reason).toBeUndefined();

    // The new run's own turn settles it.
    emit(turnStarted(9, { kind: 'user' }));
    emit(turnPrompt(9, { kind: 'user' }));
    emit(turnEnded(9));
    await sleep(5);
    expect(run.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('settles a run on its own prompt.completed', async () => {
    const { bridge, emit } = bridgeWith();
    const run = observe(bridge.prompt('do it') as Promise<string>);
    await sleep(10);
    emit({ type: 'prompt.completed', agentId: 'main', promptId: 'prompt_1', reason: 'completed' });
    await sleep(5);
    expect(run.reason).toBe('end_turn');
  });

  it('settles a run from prompt.completed when the SDK prompt returns void', async () => {
    let finishPrompt!: () => void;
    let submittedId: string | undefined;
    const { bridge, emit } = bridgeWith({
      prompt: (_input: unknown, options?: { promptId?: string }) => {
        submittedId = options?.promptId;
        return new Promise<void>((resolve) => {
          finishPrompt = resolve;
        });
      },
    });
    const run = observe(bridge.prompt('do it') as Promise<string>);
    expect(typeof submittedId).toBe('string');
    emit({ type: 'prompt.completed', agentId: 'main', promptId: submittedId, reason: 'failed' });
    await sleep(5);
    expect(run.error).toBeDefined();
    expect(bridge.isBusy()).toBe(false);
    finishPrompt();
  });

  it('ends a run whose prompt.completed arrives before the engine accepts it', async () => {
    let finishPrompt!: () => void;
    let submittedId: string | undefined;
    const { bridge, emit } = bridgeWith({
      prompt: (_input: unknown, options?: { promptId?: string }) => {
        submittedId = options?.promptId;
        return new Promise<void>((resolve) => {
          finishPrompt = resolve;
        });
      },
    });
    const run = observe(bridge.prompt('do it') as Promise<string>);
    emit({ type: 'prompt.completed', agentId: 'main', promptId: submittedId, reason: 'completed' });
    await sleep(5);
    expect(run.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
    finishPrompt();
  });

  it('settles a goal run when the failed turn pauses the goal with a stale active snapshot', async () => {
    let enginePromptId = 'msg_engine';
    const { bridge, emit, calls, notifications } = bridgeWith({
      prompt: (_input: unknown, options?: { promptId?: string }) => {
        enginePromptId = options?.promptId ?? 'msg_engine';
        return Promise.resolve();
      },
    });
    const goal = observe(bridge.prompt('ship it', undefined, { goal: true }) as Promise<string>);
    emit(turnStarted(1, { kind: 'user' }, enginePromptId));
    emit(turnEnded(1, 'failed'));
    await sleep(5);
    expect(goal.error).toBeUndefined();
    expect(goal.reason).toBeUndefined();
    expect(calls.paused).toBe(0);
    emit({
      type: 'goal.updated',
      agentId: 'main',
      snapshot: {
        goalId: 'g1',
        status: 'active',
        objective: 'ship it',
        turnsUsed: 1,
        tokensUsed: 10,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      change: { kind: 'lifecycle', status: 'paused', reason: 'Paused after provider API error', actor: 'runtime' },
    });
    await sleep(5);
    expect(goal.error).toBeDefined();
    expect(bridge.isBusy()).toBe(false);
    await bridge.flush();
    const goalUpdate = notifications.find(
      (notification) => (notification.update as { toolCallId?: string }).toolCallId === 'goal:g1',
    );
    expect(JSON.stringify(goalUpdate)).toContain('Status: paused');
    expect(JSON.stringify(goalUpdate)).toContain('Reason: Paused after provider API error');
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

  it('waits for a cancel and its task stop before submitting the next prompt', async () => {
    let releaseCancel!: () => void;
    let releaseStop!: () => void;
    const order: string[] = [];
    let nextPromptId: string | undefined;
    const { bridge, emit } = bridgeWith(
      {
        cancel: () =>
          new Promise<void>((resolve) => {
            order.push('cancel');
            releaseCancel = resolve;
          }),
        stopBackgroundTask: (taskId: string) =>
          new Promise<void>((resolve) => {
            order.push(`stop:${taskId}`);
            releaseStop = resolve;
          }),
        prompt: (_input: unknown, options?: { promptId?: string }) => {
          order.push('prompt');
          nextPromptId = options?.promptId;
          return Promise.resolve({ promptId: options?.promptId, state: 'running', steered: false });
        },
      },
      { holdForTaskResults: true },
    );
    const command = foregroundCommand();
    const first = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    await sleep(10);
    expect(first.reason).toBe('end_turn');

    order.length = 0;
    bridge.cancel();
    const second = observe(bridge.prompt('next') as Promise<string>);
    await sleep(10);
    expect(order).not.toContain('prompt');
    releaseCancel();
    await sleep(10);
    expect(order).not.toContain('prompt');
    releaseStop();
    await sleep(10);
    // The engine's stop RPC can resolve before the termination event lands;
    // the prompt waits for the event, not just the RPC.
    expect(order).not.toContain('prompt');
    emit(command.taskTerminated);
    await sleep(10);
    expect(order).toContain('prompt');
    emit(turnStarted(2, { kind: 'user' }, nextPromptId));
    emit(turnEnded(2));
    await sleep(10);
    expect(second.reason).toBe('end_turn');
  });

  it('reads the task log before the terminal closes on termination', async () => {
    let output = 'first\n';
    const { bridge, emit, notifications } = bridgeWith(
      { getBackgroundTaskOutput: () => Promise.resolve(output) },
      { shadowTerminals: true },
    );
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit({ ...command.taskStarted, info: { ...command.taskStarted.info, parentToolCallId: 'call_1' } });
    emit(turnEnded());
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    output = 'first\nsecond\n';
    emit(command.taskTerminated);
    await sleep(10);
    await bridge.flush();
    const card = notifications
      .map((notification) => notification.update as Record<string, unknown>)
      .filter((update) => update['sessionUpdate'] === 'tool_call_update' && update['toolCallId'] === '1:call_1');
    const terminal = card
      .map(
        (update) =>
          ((update['_meta'] as Record<string, unknown> | undefined)?.['terminal_output'] as { data?: string } | undefined)
            ?.data ?? '',
      )
      .join('');
    expect(terminal).toBe('first\nsecond\n');
    expect(card.at(-1)?.['status']).toBe('completed');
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

  it('adopts an unowned result turn so the client sees a live run', async () => {
    const { bridge, emit, notifications } = bridgeWith();
    emit(turnStarted(1, { kind: 'task', taskId: 'call_1', status: 'completed' }, 'task:bash-1:completed'));
    // A v1 client only knows work is happening while a prompt is pending: the
    // adopted turn keeps the session busy for exactly its own duration.
    expect(bridge.isBusy()).toBe(true);
    // The note is written through the ordered outbox, asynchronously.
    await bridge.flush();
    expect(
      notifications.some(
        (notification) =>
          (notification.update as { sessionUpdate?: string }).sessionUpdate === 'user_message_chunk',
      ),
    ).toBe(true);
    emit(turnEnded(1));
    await sleep(5);
    expect(bridge.isBusy()).toBe(false);
  });

  it('settles an adopted turn when its prompt.completed is the only end event', async () => {
    const { bridge, emit } = bridgeWith();
    emit(turnStarted(1, { kind: 'task', taskId: 'call_1' }, 'task:bash-1:completed'));
    expect(bridge.isBusy()).toBe(true);
    emit({ type: 'prompt.completed', agentId: 'main', promptId: 'task:bash-1:completed', reason: 'completed' });
    await sleep(5);
    expect(bridge.isBusy()).toBe(false);
  });

  it('a prompt sent during an adopted turn is steered and settles with its own turn', async () => {
    const { bridge, emit, calls } = bridgeWith();
    emit(turnStarted(1, { kind: 'task', taskId: 'call_1' }, 'task:bash-1:completed'));
    const steered = observe(bridge.steerAsRun('continue') as Promise<string>);
    await sleep(5);
    expect(calls.steers.length).toBe(1);
    // The adopted turn ends: its run has no request, so the steered prompt
    // is promoted to own the next turn.
    emit(turnEnded(1));
    await sleep(5);
    expect(steered.reason).toBeUndefined();
    expect(bridge.isBusy()).toBe(true);
    emit(turnStarted(2, { kind: 'user' }));
    emit(turnPrompt(2, { kind: 'user' }));
    emit(turnEnded(2));
    await sleep(5);
    expect(steered.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('cancel during an adopted turn cancels the engine and settles busy', async () => {
    const { bridge, emit, calls } = bridgeWith();
    emit(turnStarted(1, { kind: 'task', taskId: 'call_1' }, 'task:bash-1:completed'));
    expect(bridge.isBusy()).toBe(true);
    bridge.cancel();
    await sleep(5);
    expect(calls.cancel).toBe(1);
    // The live turn answers the cancel itself.
    expect(bridge.isBusy()).toBe(true);
    emit(turnEnded(1, 'cancelled'));
    await sleep(5);
    expect(bridge.isBusy()).toBe(false);
  });

  it('does not adopt the orphan turn of a cancelled prompt', async () => {
    const { bridge, emit, calls, notifications } = bridgeWith();
    const first = observe(bridge.prompt('do it') as Promise<string>);
    await sleep(5);
    bridge.cancel();
    await sleep(5);
    expect(first.reason).toBe('cancelled');
    emit(turnStarted(1, { kind: 'user' }, 'prompt_1'));
    await sleep(5);
    expect(calls.cancel).toBe(2);
    emit(turnEnded(1, 'cancelled'));
    await sleep(5);
    expect(bridge.isBusy()).toBe(false);
    // No "continued on its own" note for a turn the cancel stopped.
    await bridge.flush();
    expect(
      notifications.filter(
        (notification) =>
          (notification.update as { sessionUpdate?: string }).sessionUpdate === 'user_message_chunk',
      ).length,
    ).toBe(0);
  });

  it('v1 settles at the turn while a background task keeps running', async () => {
    const { bridge, emit } = bridgeWith({}, { holdForTaskResults: true });
    const command = foregroundCommand({ runInBackground: true });
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    await bridge.flush();
    await sleep(10);
    // A watcher may never exit. Holding the v1 prompt for it leaves the editor
    // on Generating with Stop for good, so the run answers with its turn.
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);

    // Its result turn, when it does come, is adopted: busy while it runs, and
    // the answered prompt stays answered.
    emit(command.taskTerminated);
    emit(turnStarted(2, { kind: 'task', taskId: 'call_1', status: 'completed' }));
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(true);
    emit(turnEnded(2));
    await sleep(10);
    expect(bridge.isBusy()).toBe(false);
  });

  it('v1 settles the hold if the result turn never arrives', async () => {
    const { bridge, emit } = bridgeWith({}, { holdForTaskResults: true, followUpGraceMs: 5, taskNoticeGraceMs: 5 });
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    emit(command.taskTerminated);
    await sleep(40);
    expect(state.reason).toBe('end_turn');
  });

  it('v1 keeps a run open when an engine turn ends in front of its own', async () => {
    const { bridge, emit } = bridgeWith({}, { holdForTaskResults: true });
    const state = observe(bridge.prompt('do it') as Promise<string>);
    await sleep(5); // the engine accepted the prompt and named it prompt_1
    // The user typed the next request while the engine still owed a turn for a
    // task the previous cancel killed. That turn starts first — and its end
    // must not answer this prompt, or the editor goes idle while the request
    // the user typed has not run.
    emit(turnStarted(1, { kind: 'task', taskId: 'bash_1', status: 'killed' }, 'task:bash_1:killed'));
    emit(turnEnded(1));
    await sleep(20);
    expect(state.reason).toBeUndefined();
    expect(bridge.isBusy()).toBe(true);

    // Its own turn follows, and settles it.
    emit(turnStarted(2, { kind: 'user' }, 'prompt_1'));
    emit(turnEnded(2));
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('v1 settles if the queued prompt never gets a turn', async () => {
    const { bridge, emit } = bridgeWith({}, { holdForTaskResults: true, runTurnGraceMs: 5 });
    const state = observe(bridge.prompt('do it') as Promise<string>);
    await sleep(5);
    emit(turnStarted(1, { kind: 'cron_job', jobId: 'j1' }, 'cron:j1'));
    emit(turnEnded(1));
    await sleep(30);
    // Nothing followed: the prompt is answered rather than held forever.
    expect(state.reason).toBe('end_turn');
  });

  it('v1 treats a turn naming another prompt as one in front of the run', async () => {
    const { bridge, emit } = bridgeWith({}, { holdForTaskResults: true });
    const state = observe(bridge.prompt('do it') as Promise<string>);
    await sleep(5);
    // No origin to read, but the id names someone else's prompt.
    emit({ type: 'turn.started', agentId: 'main', turnId: 1, promptId: 'prompt_other' });
    emit(turnEnded(1));
    await sleep(20);
    expect(state.reason).toBeUndefined();
    emit(turnStarted(2, { kind: 'user' }, 'prompt_1'));
    emit(turnEnded(2));
    await sleep(10);
    expect(state.reason).toBe('end_turn');
  });

  it('answers at the turn end when the run already had its own turn', async () => {
    const { bridge, emit } = bridgeWith({}, { holdForTaskResults: true });
    const state = observe(bridge.prompt('do it') as Promise<string>);
    await sleep(5);
    emit(turnStarted(1, { kind: 'user' }, 'prompt_1'));
    emit(turnEnded(1));
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    // A later engine turn of a finished run is not the run's: it is adopted
    // (busy while it runs), never a reason to reopen the answered prompt.
    emit(turnStarted(2, { kind: 'task', taskId: 'bash_1', status: 'completed' }, 'task:bash_1:completed'));
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(true);
    emit(turnEnded(2));
    await sleep(10);
    expect(bridge.isBusy()).toBe(false);
  });

  it('v1 gives the hold to a steered prompt', async () => {
    const { bridge, emit, calls } = bridgeWith({}, { holdForTaskResults: true });
    const command = foregroundCommand();
    const first = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    // The task ended with the turn: its result turn is due, so the run waits.
    emit(command.taskTerminated);
    emit(turnEnded());
    await sleep(10);
    expect(first.reason).toBeUndefined();

    const second = observe(bridge.steerAsRun('and this too') as Promise<string>);
    emit(turnStarted(2, { kind: 'user' }, calls.steers[0]));
    emit(turnPrompt(2, { kind: 'user' }, calls.steers[0]));
    await sleep(10);
    expect(first.reason).toBe('end_turn');
    expect(second.reason).toBeUndefined();
    emit(turnEnded(2));
    await sleep(10);
    // The task's own hold went to the steered prompt; with nothing left to
    // report, that prompt answers at its turn like any other.
    expect(second.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('v1 cancel after the turn settled still stops the background task', async () => {
    const { bridge, emit, calls } = bridgeWith({}, { holdForTaskResults: true });
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    emit(turnEnded());
    await sleep(10);
    // The task keeps running, but it no longer owns the prompt; a cancel still
    // reaches it, because the session tracks the task, not the run.
    expect(state.reason).toBe('end_turn');
    bridge.cancel();
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    expect(calls.stopped).toEqual(['call_1']);
  });

  it('v1 holds when a task ends in the same tick as the turn', async () => {
    const { bridge, emit } = bridgeWith({}, { holdForTaskResults: true });
    const command = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit(command.started);
    emit(command.taskStarted);
    // The notice may arrive after turn.ended; the task-end flag alone holds.
    emit(command.taskTerminated);
    emit(turnEnded());
    await sleep(10);
    expect(state.reason).toBeUndefined();
    expect(bridge.isBusy()).toBe(true);

    // The engine's own prompt.completed arrives right after turn.ended; it
    // must not answer the run that is waiting for the task result.
    emit({ type: 'prompt.completed', agentId: 'main', promptId: 'prompt_1', reason: 'completed' });
    await sleep(10);
    expect(state.reason).toBeUndefined();

    emit(promptSteered('task:call_1:completed'));
    emit(turnStarted(2, { kind: 'task', taskId: 'call_1', status: 'completed' }, 'task:call_1:completed'));
    emit(turnPrompt(2, { kind: 'task', taskId: 'call_1' }, 'task:call_1:completed'));
    emit(turnEnded(2));
    await bridge.flush();
    await sleep(10);
    expect(state.reason).toBe('end_turn');
  });

  it('v1 holds through a task notice queued during an earlier result turn', async () => {
    const { bridge, emit } = bridgeWith({}, { holdForTaskResults: true, followUpGraceMs: 20 });
    const first = foregroundCommand();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted(1));
    emit(first.started);
    emit(first.taskStarted);
    // Ended with the turn: the run waits for the result turn it is owed.
    emit(first.taskTerminated);
    emit(promptSteered('task:call_1:completed'));
    emit(turnEnded(1));
    await sleep(10);
    expect(state.reason).toBeUndefined();

    // The first task reports: the engine starts a result turn for it.
    emit(turnStarted(2, { kind: 'task', taskId: 'call_1', status: 'completed' }, 'task:call_1:completed'));
    emit(turnPrompt(2, { kind: 'task', taskId: 'call_1' }, 'task:call_1:completed'));
    // A second task finishes while that result turn is still running; its
    // notice is queued for the next turn, so the run must survive this end.
    emit({
      type: 'tool.call.started',
      agentId: 'main',
      turnId: 2,
      toolCallId: 'call_2',
      name: 'Bash',
      args: { command: 'make ci', timeout: 2 },
      display: { kind: 'command', command: 'make ci' },
    });
    emit({ type: 'background.task.started', agentId: 'main', info: { taskId: 'call_2', kind: 'process', parentToolCallId: 'call_2', status: 'running' } });
    emit({ type: 'background.task.terminated', agentId: 'main', info: { taskId: 'call_2', kind: 'process', parentToolCallId: 'call_2', status: 'completed' } });
    emit(promptSteered('task:call_2:completed'));
    emit(turnEnded(2));
    await sleep(30);
    // An idle status between the turns must not settle the deferred run.
    emit({ type: 'event.session.status_changed', agentId: 'main', status: 'idle' });
    await sleep(10);
    expect(state.reason).toBeUndefined();

    emit(turnStarted(3, { kind: 'task', taskId: 'call_2', status: 'completed' }, 'task:call_2:completed'));
    emit(turnPrompt(3, { kind: 'task', taskId: 'call_2' }, 'task:call_2:completed'));
    emit(turnEnded(3));
    await bridge.flush();
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    expect(bridge.isBusy()).toBe(false);
  });

  it('v1 holds while a subagent is running', async () => {
    const { bridge, emit } = bridgeWith({}, { holdForTaskResults: true, followUpGraceMs: 5 });
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted(1));
    emit({ type: 'subagent.spawned', agentId: 'main', subagentId: 'sub_1', subagentName: 'helper' });
    emit(turnEnded(1));
    await sleep(10);
    expect(state.reason).toBeUndefined();

    emit({ type: 'subagent.completed', agentId: 'main', subagentId: 'sub_1', resultSummary: 'done' });
    await sleep(20);
    expect(state.reason).toBe('end_turn');
  });

  it('v1 holds while a compaction is running', async () => {
    const { bridge, emit } = bridgeWith({}, { holdForTaskResults: true, followUpGraceMs: 5 });
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted(1));
    emit({ type: 'compaction.started', agentId: 'main' });
    emit(turnEnded(1));
    await sleep(10);
    expect(state.reason).toBeUndefined();

    emit({ type: 'compaction.completed', agentId: 'main', result: { compactedCount: 1 } });
    await sleep(20);
    expect(state.reason).toBe('end_turn');
  });

  it('a /compact prompt stays open until the compaction completes', async () => {
    const { bridge, emit, notifications, calls } = bridgeWith();
    const state = observe(bridge.compact());
    expect(calls.compacts).toBe(1);

    emit({ type: 'compaction.started', agentId: 'main' });
    await sleep(10);
    expect(state.reason).toBeUndefined();
    expect(bridge.isBusy()).toBe(false);

    emit({ type: 'compaction.completed', agentId: 'main', result: { compactedCount: 1 } });
    await bridge.flush();
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    // The completion notice was written before the prompt answered.
    const completed = notifications.some((notification) =>
      JSON.stringify(notification).includes('Compaction completed.'),
    );
    expect(completed).toBe(true);
  });

  it('a cancel answers a waiting /compact prompt as cancelled', async () => {
    const { bridge, emit, calls } = bridgeWith();
    const state = observe(bridge.compact('summarize'));
    emit({ type: 'compaction.started', agentId: 'main' });

    bridge.cancel();
    await bridge.flush();
    await sleep(10);
    expect(state.reason).toBe('cancelled');
    expect(calls.cancelCompactions).toBe(1);
  });

  it('a compaction the engine refuses rejects the /compact prompt', async () => {
    const { bridge } = bridgeWith({
      compact: () => Promise.reject(new Error('compaction.unable')),
    });
    const state = observe(bridge.compact());
    await bridge.flush();
    await sleep(10);
    expect((state.error as Error | undefined)?.message).toBe('compaction.unable');
  });

  it('closes an in_progress plan item when the run ends', async () => {
    const { bridge, emit, notifications } = bridgeWith();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit({
      type: 'tool.call.started',
      agentId: 'main',
      turnId: 1,
      toolCallId: 'todo_1',
      name: 'TodoList',
      args: { todos: [
        { title: 'done step', status: 'done' },
        { title: 'current step', status: 'in_progress' },
        { title: 'later step', status: 'pending' },
      ] },
      display: { kind: 'todo_list', items: [
        { title: 'done step', status: 'done' },
        { title: 'current step', status: 'in_progress' },
        { title: 'later step', status: 'pending' },
      ] },
    });
    emit(turnEnded());
    await bridge.flush();
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    const plans = notifications
      .map((notification) => notification.update as { sessionUpdate?: string; entries?: Array<{ content: string; status: string }> })
      .filter((update) => update.sessionUpdate === 'plan');
    expect(plans.length).toBeGreaterThanOrEqual(2);
    expect(plans.at(-1)?.entries).toEqual([
      { content: 'done step', priority: 'medium', status: 'completed' },
      { content: 'current step', priority: 'medium', status: 'completed' },
      { content: 'later step', priority: 'medium', status: 'pending' },
    ]);
  });

  it('clears the plan when the todo list is emptied', async () => {
    const { bridge, emit, notifications } = bridgeWith();
    const state = observe(bridge.prompt('do it') as Promise<string>);
    emit(turnStarted());
    emit({
      type: 'tool.call.started',
      agentId: 'main',
      turnId: 1,
      toolCallId: 'todo_1',
      name: 'TodoList',
      args: { todos: [{ title: 'only step', status: 'in_progress' }] },
      display: { kind: 'todo_list', items: [{ title: 'only step', status: 'in_progress' }] },
    });
    emit({
      type: 'tool.call.started',
      agentId: 'main',
      turnId: 1,
      toolCallId: 'todo_2',
      name: 'TodoList',
      args: { todos: [] },
      display: { kind: 'todo_list', items: [] },
    });
    emit(turnEnded());
    await bridge.flush();
    await sleep(10);
    expect(state.reason).toBe('end_turn');
    const plans = notifications
      .map((notification) => notification.update as { sessionUpdate?: string; entries?: unknown[] })
      .filter((update) => update.sessionUpdate === 'plan');
    expect(plans.at(-1)?.entries).toEqual([]);
  });

});
