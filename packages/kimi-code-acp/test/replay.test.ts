import { describe, expect, it } from 'vitest';

import { projectReplay, recordsFromContextHistory, type ReplayRecord } from '../src/replay';

/**
 * `session/load` replay (#5510, #5617): the stored context is the engine's
 * prompt text, not what the client showed. A resumed thread must read the same
 * way it did live — what the user typed as they typed it, and the turn that
 * failed as a turn that failed.
 */

const SESSION = 'session_test';
/** This file: a real readable path, so a location check exercises the file test. */
const HERE = import.meta.filename;

function userMessage(overrides: Record<string, unknown>) {
  return { type: 'message', turnId: 1, message: { role: 'user', content: [], ...overrides } };
}

function updates(records: ReplayRecord[]) {
  return projectReplay(SESSION, records).map((notification) => notification.update as Record<string, unknown>);
}

function chunks(records: ReplayRecord[]) {
  return updates(records)
    .filter((update) => update['sessionUpdate'] === 'user_message_chunk')
    .map((update) => (update['content'] as { text?: string } | undefined)?.text ?? '');
}

describe('a replayed user turn', () => {
  it('keeps what the user typed', () => {
    const records = [userMessage({ content: [{ type: 'text', text: 'fix the parser' }], origin: { kind: 'user' } })];
    expect(chunks(records)).toEqual(['fix the parser']);
  });

  it('drops a folded-in reminder', () => {
    const records = [
      userMessage({
        content: [
          { type: 'text', text: '<system-reminder>today is Tuesday</system-reminder>fix the parser' },
        ],
        origin: { kind: 'user' },
      }),
    ];
    expect(chunks(records)).toEqual(['fix the parser']);
  });

  it('drops a reminder that was never typed', () => {
    const records = [
      userMessage({
        content: [{ type: 'text', text: 'the permission mode changed' }],
        origin: { kind: 'injection', variant: 'permission_mode' },
      }),
    ];
    expect(chunks(records)).toEqual([]);
  });

  it('drops a hook part but keeps the prompt', () => {
    const records = [
      userMessage({
        content: [
          { type: 'text', text: '<rules>no force pushes</rules>', meta: { source: 'user prompt submit hook' } },
          { type: 'text', text: 'fix the parser' },
        ],
        origin: { kind: 'user' },
      }),
    ];
    expect(chunks(records)).toEqual(['fix the parser']);
  });
});

describe('a replayed slash command', () => {
  it('reads a skill back as the $ command the user typed', () => {
    const records = [
      userMessage({
        content: [
          { type: 'text', text: 'Bundled skill body: # Long instructions\nDo the thing.' },
          { type: 'text', text: 'the src/parser.ts file' },
        ],
        origin: {
          kind: 'skill_activation',
          activationId: 'a1',
          skillName: 'simplify',
          trigger: 'user-slash',
          skillArgs: 'src/parser.ts',
        },
      }),
    ];
    expect(chunks(records)).toEqual(['$simplify the src/parser.ts file']);
  });

  it('keeps the arguments when the user attached nothing', () => {
    const records = [
      userMessage({
        content: [{ type: 'text', text: 'skill body' }],
        origin: { kind: 'skill_activation', skillName: 'review', trigger: 'user-slash', skillArgs: 'all' },
      }),
    ];
    expect(chunks(records)).toEqual(['$review all']);
  });

  it('drops a skill the model activated on its own', () => {
    const records = [
      userMessage({
        content: [{ type: 'text', text: 'skill body' }],
        origin: { kind: 'skill_activation', skillName: 'review', trigger: 'model-tool' },
      }),
    ];
    expect(chunks(records)).toEqual([]);
  });

  it('reads a plugin command with its arguments', () => {
    const records = [
      userMessage({
        content: [{ type: 'text', text: 'plugin body' }],
        origin: { kind: 'plugin_command', pluginId: 'deploy', commandName: 'staging', commandArgs: 'now' },
      }),
    ];
    expect(chunks(records)).toEqual(['/deploy:staging now']);
  });
});

describe('a replayed shell command', () => {
  it('reads the command line as the user typed it', () => {
    const records = [
      userMessage({
        content: [{ type: 'text', text: '<bash-input>\ngit status\n</bash-input>' }],
        origin: { kind: 'shell_command', phase: 'input' },
      }),
    ];
    expect(chunks(records)).toEqual(['$ git status\n\n']);
  });

  it('runs its output as a code block, not as a wall of tags', () => {
    const records = [
      userMessage({
        content: [
          { type: 'text', text: '<bash-stdout>clean tree</bash-stdout><bash-stderr></bash-stderr>' },
        ],
        origin: { kind: 'shell_command', phase: 'output' },
      }),
    ];
    expect(chunks(records)).toEqual(['```\nclean tree\n```\n\n']);
  });

  it('widens the fence past a backtick run in the output', () => {
    const records = [
      userMessage({
        content: [{ type: 'text', text: '<bash-stdout>a ``` b</bash-stdout><bash-stderr></bash-stderr>' }],
        origin: { kind: 'shell_command', phase: 'output' },
      }),
    ];
    expect(chunks(records)).toEqual(['````\na ``` b\n````\n\n']);
  });
});

describe('a replayed turn outcome', () => {
  it('shows a turn that failed', () => {
    const records = [
      { type: 'message', turnId: 1, message: { role: 'user', content: [{ type: 'text', text: 'go' }], origin: { kind: 'user' } } },
      { type: 'turn_ended', turnId: 1, reason: 'failed', error: { code: 'provider.auth_error', message: 'token expired' } },
    ];
    const texts = updates(records)
      .filter((update) => update['sessionUpdate'] === 'agent_message_chunk')
      .map((update) => (update['content'] as { text?: string } | undefined)?.text ?? '');
    expect(texts).toEqual(['[kimi-code] The turn failed: token expired']);
  });

  it('shows a turn the user stopped', () => {
    const texts = updates([{ type: 'turn_ended', turnId: 1, reason: 'cancelled' }])
      .filter((update) => update['sessionUpdate'] === 'agent_message_chunk')
      .map((update) => (update['content'] as { text?: string } | undefined)?.text ?? '');
    expect(texts).toEqual(['[kimi-code] The turn was stopped.']);
  });

  it('says nothing about a turn that completed', () => {
    expect(updates([{ type: 'turn_ended', turnId: 1, reason: 'completed' }])).toEqual([]);
  });
});

describe('a replayed tool call', () => {
  it('carries the location of the file it touched', () => {
    const records = [
      {
        type: 'message',
        turnId: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'reading' }],
          toolCalls: [{ id: 'call_1', name: 'Read', arguments: JSON.stringify({ file_path: HERE }) }],
        },
      },
    ];
    const card = updates(records).find((update) => update['sessionUpdate'] === 'tool_call');
    expect(card?.['locations']).toEqual([{ path: HERE }]);
    expect(card?.['rawInput']).toEqual({ file_path: HERE });
  });

  it('resolves a relative path against the session directory', () => {
    const cwd = HERE.slice(0, HERE.lastIndexOf('/'));
    const records = [
      {
        type: 'message',
        turnId: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'reading' }],
          toolCalls: [{ id: 'call_1', name: 'Read', arguments: JSON.stringify({ file_path: 'replay.test.ts' }) }],
        },
      },
    ];
    const card = projectReplay(SESSION, records, { cwd })
      .map((notification) => notification.update as Record<string, unknown>)
      .find((update) => update['sessionUpdate'] === 'tool_call');
    expect(card?.['locations']).toEqual([{ path: HERE }]);
  });

  it('names no location without a session directory', () => {
    const records = [
      {
        type: 'message',
        turnId: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'reading' }],
          toolCalls: [{ id: 'call_1', name: 'Read', arguments: JSON.stringify({ file_path: 'replay.test.ts' }) }],
        },
      },
    ];
    const card = updates(records).find((update) => update['sessionUpdate'] === 'tool_call');
    expect(card?.['locations']).toBeUndefined();
  });
});

describe('recordsFromContextHistory', () => {
  it('keeps conversation messages, numbers user turns and skips system/partial entries', () => {
    const records = recordsFromContextHistory([
      { role: 'system', content: [{ type: 'text', text: 'rules' }] },
      { role: 'user', id: 'u1', content: [{ type: 'text', text: 'first' }], origin: { kind: 'user' } },
      { role: 'assistant', id: 'a1', content: [{ type: 'text', text: 'answer' }], toolCalls: [] },
      { role: 'assistant', id: 'a2', partial: true, content: [{ type: 'text', text: 'stream' }], toolCalls: [] },
      { role: 'user', id: 'u2', content: [{ type: 'text', text: 'second' }], origin: { kind: 'user' } },
    ]);
    expect(records.map((record) => record.turnId)).toEqual([1, undefined, 2]);
    expect(records).toHaveLength(3);
    expect(chunks(records)).toEqual(['first', 'second']);
  });
});

describe('a replayed tool call and its content', () => {
  it('restores the card title, the edit diff and a failed status for an unanswered call', () => {
    const records = [
      {
        type: 'message',
        turnId: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'editing' }],
          toolCalls: [
            {
              id: 'call_edit',
              name: 'Edit',
              arguments: JSON.stringify({ file_path: HERE, old_string: 'a', new_string: 'b' }),
            },
          ],
        },
      },
      { type: 'message', message: { role: 'tool', toolCallId: 'call_edit', content: [{ type: 'text', text: 'ok' }] } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'running' }],
          toolCalls: [{ id: 'call_open', name: 'Bash', arguments: JSON.stringify({ command: 'sleep 5' }) }],
        },
      },
    ];
    const all = updates(records);
    const editCard = all.find((update) => update['sessionUpdate'] === 'tool_call' && update['toolCallId'] === '1:call_edit');
    expect(editCard?.['title']).toBe(`Editing ${HERE}`);
    expect((editCard?.['content'] as Array<{ type: string }>)[0]?.type).toBe('diff');
    const editResult = all.find(
      (update) => update['sessionUpdate'] === 'tool_call_update' && update['toolCallId'] === '1:call_edit',
    );
    expect(editResult?.['status']).toBe('completed');
    expect((editResult?.['content'] as Array<{ type: string }>)[0]?.type).toBe('diff');
    const openCard = all.find((update) => update['sessionUpdate'] === 'tool_call' && update['toolCallId'] === '2:call_open');
    expect(openCard?.['title']).toBe('Running: sleep 5');
    const openUpdate = all.find(
      (update) => update['sessionUpdate'] === 'tool_call_update' && update['toolCallId'] === '2:call_open',
    );
    expect(openUpdate?.['status']).toBe('failed');
  });

  it('keeps separate text pieces on their own lines and mentions as blocks', () => {
    const records = [
      userMessage({
        content: [
          { type: 'text', text: 'first line' },
          { type: 'text', text: 'second line' },
          { type: 'text', text: '<resource_link uri="file:///tmp/a.ts" name="a.ts" />' },
        ],
        origin: { kind: 'user' },
      }),
    ];
    const chunks = updates(records).filter((update) => update['sessionUpdate'] === 'user_message_chunk');
    expect(chunks.map((update) => (update['content'] as { text?: string }).text)).toEqual([
      'first line',
      '\nsecond line',
      undefined,
    ]);
    expect(chunks[2]?.['content']).toEqual({ type: 'resource_link', uri: 'file:///tmp/a.ts', name: 'a.ts' });
  });

  it('shows a replayed image from the context images', () => {
    const url = 'data:image/png;base64,AAAA';
    const records = [
      userMessage({
        content: [
          { type: 'text', text: 'look:' },
          { type: 'image_url', imageUrl: { url } },
        ],
        origin: { kind: 'user' },
      }),
    ];
    const notifications = projectReplay(SESSION, records, {
      images: new Map([[url, { mimeType: 'image/png', data: 'AAAA' }]]),
    });
    const images = notifications
      .map((notification) => notification.update as Record<string, unknown>)
      .filter((update) => update['sessionUpdate'] === 'user_message_chunk')
      .map((update) => update['content'])
      .filter((content) => (content as { type?: string }).type === 'image');
    expect(images).toEqual([{ type: 'image', mimeType: 'image/png', data: 'AAAA' }]);
  });
});
