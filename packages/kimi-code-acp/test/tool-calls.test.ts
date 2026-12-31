import { describe, expect, it } from 'vitest';

import { ToolCalls, resultContent, toolCallLocations, toolKind, trimLeadingSurrogate } from '../src/tool-calls';

describe('resultContent', () => {
  it('fences a command result so it reads as code, like the command does', () => {
    const [content] = resultContent('src/a.ts\nsrc/b.ts', { codeBlock: true });
    expect(content).toEqual({
      type: 'content',
      content: { type: 'text', text: '```\nsrc/a.ts\nsrc/b.ts\n```' },
    });
  });

  it('widens the fence past a backtick run in the output', () => {
    const [content] = resultContent('echo ``` inside', { codeBlock: true });
    expect(content).toEqual({
      type: 'content',
      content: { type: 'text', text: '````\necho ``` inside\n````' },
    });
  });

  it('keeps a non-command result as prose', () => {
    const [content] = resultContent('plain text');
    expect(content).toEqual({ type: 'content', content: { type: 'text', text: 'plain text' } });
  });

  it('renders a multi-part result with its image block instead of JSON', () => {
    const content = resultContent(
      [
        { type: 'text', text: 'screenshot:' },
        { type: 'image_url', imageUrl: { url: 'data:image/png;base64,AAAA' } },
      ],
      { images: new Map([['data:image/png;base64,AAAA', { mimeType: 'image/png', data: 'AAAA' }]]) },
    );
    expect(content).toEqual([
      { type: 'content', content: { type: 'text', text: 'screenshot:' } },
      { type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'AAAA' } },
    ]);
  });

  it('does not cut a surrogate pair off the start of a truncated result', () => {
    expect(trimLeadingSurrogate('\ude00ok')).toBe('ok');
    expect(trimLeadingSurrogate('ok')).toBe('ok');
  });
});

describe('toolKind and locations', () => {
  it('classifies searches, fetches and plan switching like the official server', () => {
    expect(toolKind('Glob')).toBe('search');
    expect(toolKind('Grep')).toBe('search');
    expect(toolKind('FetchURL')).toBe('fetch');
    expect(toolKind('ExitPlanMode')).toBe('switch_mode');
    expect(toolKind('Read')).toBe('read');
  });

  it('opens a Read at the line the model started reading from', () => {
    const locations = toolCallLocations(
      { file_path: import.meta.filename, line_offset: 12 },
      undefined,
      import.meta.dirname,
      'Read',
    );
    expect(locations).toEqual([{ path: import.meta.filename, line: 12 }]);
  });

  it('keeps the diff on a completed edit card', () => {
    const emitted: Array<{ update: { status?: string; content?: unknown[] } }> = [];
    const calls = new ToolCalls({
      sessionId: 'session_test',
      cwd: () => import.meta.dirname,
      shadowTerminals: false,
      emit: (notification) => emitted.push(notification as never),
    });
    calls.started({
      turnId: 1,
      toolCallId: 'call_edit',
      name: 'Edit',
      args: { file_path: 'tool-calls.test.ts', old_string: 'a', new_string: 'b' },
      display: { kind: 'diff', path: 'tool-calls.test.ts', before: 'a', after: 'b' },
    } as never);
    calls.result({
      turnId: 1,
      toolCallId: 'call_edit',
      isError: false,
      output: 'edited',
    } as never);
    const completed = emitted.at(-1)!;
    expect(completed.update.status).toBe('completed');
    expect(completed.update.content?.[0]).toEqual({
      type: 'diff',
      path: 'tool-calls.test.ts',
      oldText: 'a',
      newText: 'b',
    });
  });
});

describe('settleTurn', () => {
  it('closes a call whose turn ended without a result', () => {
    const emitted: unknown[] = [];
    const calls = new ToolCalls({
      sessionId: 'session_test',
      cwd: () => '/tmp',
      shadowTerminals: false,
      emit: (notification) => emitted.push(notification),
    });
    calls.started({
      turnId: 7,
      toolCallId: 'call_1',
      name: 'Bash',
      args: { command: 'sleep 1000' },
      description: 'Running: sleep 1000',
      display: { kind: 'command', command: 'sleep 1000', cwd: '/tmp' },
    } as never);
    calls.settleTurn(7, 'failed');
    const update = emitted.at(-1) as { update: { sessionUpdate: string; toolCallId: string; status: string } };
    expect(update.update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: '7:call_1',
      status: 'failed',
    });
    calls.settleTurn(7, 'failed');
    expect(emitted).toHaveLength(2);
  });

  it('keeps the command in an execute title', () => {
    const emitted: Array<{ update: { title?: string; content?: unknown[] } }> = [];
    const calls = new ToolCalls({
      sessionId: 'session_test',
      cwd: () => '/tmp',
      shadowTerminals: false,
      emit: (notification) => emitted.push(notification as never),
    });
    calls.started({
      turnId: 1,
      toolCallId: 'call_2',
      name: 'Bash',
      args: { command: 'cd /data/project/VeryLongDirectoryName && ls -la' },
      description: 'Running: cd /data/project/VeryLongDirectoryName && ls -la',
      display: {
        kind: 'command',
        command: 'cd /data/project/VeryLongDirectoryName && ls -la',
        cwd: '/tmp',
      },
    } as never);
    const card = emitted[0] as { update: { title: string; content: Array<{ content?: { text?: string } }> } };
    expect(card.update.title).toBe('cd /data/project/VeryLongDirectoryName && ls -la');
    expect(JSON.stringify(card.update.content)).toContain('ls -la');
  });
});

describe('pendingCall', () => {
  it('carries the whole command and the directory it runs in', () => {
    const emitted: unknown[] = [];
    const calls = new ToolCalls({
      sessionId: 'session_test',
      cwd: () => '/tmp',
      shadowTerminals: false,
      emit: (notification) => emitted.push(notification),
    });
    calls.started({
      turnId: 1,
      toolCallId: 'call_1',
      name: 'Bash',
      args: { command: 'rm -rf build && npm run build', timeout: 60 },
      display: { kind: 'command', command: 'rm -rf build && npm run build', cwd: '/data/project/app' },
    } as never);
    const pending = calls.pendingCall('call_1');
    const texts = (pending?.content ?? [])
      .map((entry) => (entry.type === 'content' ? entry.content.text : ''))
      .join('\n');
    // Not a truncated title: the command and its directory both reach the user.
    expect(texts).toContain('rm -rf build && npm run build');
    expect(texts).toContain('Working directory\n/data/project/app');
  });

  it('names the file an edit touches', () => {
    const emitted: unknown[] = [];
    const calls = new ToolCalls({
      sessionId: 'session_test',
      cwd: () => import.meta.dirname,
      shadowTerminals: false,
      emit: (notification) => emitted.push(notification),
    });
    calls.started({
      turnId: 1,
      toolCallId: 'call_2',
      name: 'Edit',
      args: { file_path: 'tool-calls.test.ts', old_string: 'a', new_string: 'b' },
      display: { kind: 'diff', path: 'tool-calls.test.ts', before: 'a', after: 'b' },
    } as never);
    const pending = calls.pendingCall('call_2');
    expect(pending?.locations).toEqual([{ path: `${import.meta.dirname}/tool-calls.test.ts` }]);
    expect(pending?.content?.[0]).toMatchObject({ type: 'diff', path: 'tool-calls.test.ts' });
  });
});

describe('detached background tasks', () => {
  function harness() {
    const emitted: Array<{ update: Record<string, unknown> }> = [];
    const calls = new ToolCalls({
      sessionId: 'session_test',
      cwd: () => '/tmp',
      shadowTerminals: true,
      emit: (notification) => emitted.push(notification as never),
    });
    return { calls, emitted };
  }

  function startBash(calls: ToolCalls, turnId = 1, toolCallId = 'call_bash') {
    calls.started({
      turnId,
      toolCallId,
      name: 'Bash',
      args: { command: 'sleep 5; echo LATE' },
      description: 'Running: sleep 5; echo LATE',
      display: { kind: 'command', command: 'sleep 5; echo LATE', cwd: '/tmp' },
    } as never);
  }

  it('keeps the card open when the tool ends with a detach acknowledgment', () => {
    const { calls, emitted } = harness();
    startBash(calls);
    calls.updated({
      turnId: 1,
      toolCallId: 'call_bash',
      taskId: 'task_1',
      detached: true,
      status: 'aborted',
      fields: {},
      output: { offset: 0, text: 'building...\n' },
    } as never);
    calls.result({ turnId: 1, toolCallId: 'call_bash', output: 'Moved to the background.' } as never);

    const updates = emitted.map((entry) => entry.update);
    const terminalExits = updates.filter((update) => (update._meta as Record<string, unknown> | undefined)?.['terminal_exit'] !== undefined);
    expect(terminalExits).toHaveLength(0);
    expect(updates.at(-1)?.['status']).toBe('in_progress');
    // The output streamed before the detach stays on the terminal.
    const output = updates
      .map((update) => ((update._meta as Record<string, unknown> | undefined)?.['terminal_output'] as { data?: string } | undefined)?.data ?? '')
      .join('');
    expect(output).toContain('building...');
  });

  it('closes the card with the task exit code, not the detach default', () => {
    const { calls, emitted } = harness();
    startBash(calls);
    calls.updated({ turnId: 1, toolCallId: 'call_bash', taskId: 'task_1', detached: true, status: 'aborted', fields: {} } as never);
    calls.result({ turnId: 1, toolCallId: 'call_bash', output: 'Moved to the background.' } as never);
    calls.finishTask('task_1', { status: 'completed', exitCode: 0 });
    const last = emitted.at(-1)?.update as { status: string; _meta?: { terminal_exit?: { exit_code?: number } } };
    expect(last.status).toBe('completed');
    expect(last._meta?.terminal_exit?.exit_code).toBe(0);
    // A killed task is a failure even when no exit code was reported.
    const killed = harness();
    startBash(killed.calls);
    killed.calls.updated({ turnId: 1, toolCallId: 'call_bash', taskId: 'task_2', detached: true, status: 'aborted', fields: {} } as never);
    killed.calls.result({ turnId: 1, toolCallId: 'call_bash', output: 'Moved to the background.' } as never);
    killed.calls.finishTask('task_2', { status: 'killed' });
    const final = killed.emitted.at(-1)?.update as { status: string; _meta?: { terminal_exit?: { exit_code?: number } } };
    expect(final.status).toBe('failed');
    expect(final._meta?.terminal_exit?.exit_code).toBe(1);
  });

  it('does not settle a task-bound card when its turn ends', () => {
    const { calls, emitted } = harness();
    startBash(calls);
    calls.updated({ turnId: 1, toolCallId: 'call_bash', taskId: 'task_1', detached: true, status: 'aborted', fields: {} } as never);
    calls.result({ turnId: 1, toolCallId: 'call_bash', output: 'Moved to the background.' } as never);
    const before = emitted.length;
    calls.settleTurn(1, 'completed');
    expect(emitted).toHaveLength(before);
  });

  it('streams a detached task log past the output the card already holds', () => {
    const { calls, emitted } = harness();
    startBash(calls);
    calls.updated({
      turnId: 1,
      toolCallId: 'call_bash',
      taskId: 'task_1',
      detached: true,
      status: 'aborted',
      fields: {},
      output: { offset: 0, text: 'first\n' },
    } as never);
    calls.result({ turnId: 1, toolCallId: 'call_bash', output: 'Moved to the background.' } as never);
    calls.streamTaskOutput('task_1', 'first\nsecond\n');
    calls.streamTaskOutput('task_1', 'first\nsecond\n');
    calls.finishTask('task_1', { status: 'completed', exitCode: 0 });
    const output = emitted
      .map((entry) => entry.update)
      .map(
        (update) =>
          ((update._meta as Record<string, unknown> | undefined)?.['terminal_output'] as { data?: string } | undefined)
            ?.data ?? '',
      )
      .join('');
    expect(output).toBe('first\nsecond\n');
  });

  it('ignores a late update after the card is finished', () => {
    const { calls, emitted } = harness();
    startBash(calls);
    calls.result({ turnId: 1, toolCallId: 'call_bash', output: 'done', isError: false } as never);
    const finished = emitted.length;
    calls.updated({ turnId: 1, toolCallId: 'call_bash', taskId: '', detached: false, status: 'success', fields: {} } as never);
    calls.result({ turnId: 1, toolCallId: 'call_bash', output: 'again', isError: true } as never);
    expect(emitted).toHaveLength(finished);
  });

  it('keys cards by turn, so a reused provider id cannot cross turns', () => {
    const { calls, emitted } = harness();
    startBash(calls, 9, 'call_0');
    startBash(calls, 10, 'call_0');
    calls.result({ turnId: 9, toolCallId: 'call_0', output: 'nine', isError: false } as never);
    const done = emitted
      .map((entry) => entry.update)
      .filter((update) => update['status'] === 'completed')
      .map((update) => update['toolCallId']);
    expect(done).toEqual(['9:call_0']);
    calls.result({ turnId: 10, toolCallId: 'call_0', output: 'ten', isError: false } as never);
    expect(
      emitted.map((entry) => entry.update).filter((update) => update['status'] === 'completed').map((update) => update['toolCallId']),
    ).toEqual(['9:call_0', '10:call_0']);
  });
});
