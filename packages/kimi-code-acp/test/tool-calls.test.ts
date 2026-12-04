import { describe, expect, it } from 'vitest';

import { ToolCalls, resultContent } from '../src/tool-calls';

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
