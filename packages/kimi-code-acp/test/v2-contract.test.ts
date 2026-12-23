import { describe, expect, it } from 'vitest';

import { readV2Capabilities } from '../src/capabilities';
import { quotaPools } from '../src/quota';
import { initializeResponse } from '../src/v2';
import { stateUpdate, toV2ConfigOptions, toV2Updates } from '../src/v2-updates';
import { VERSION } from '../src/version';

type Schema = { safeParse: (value: unknown) => { success: boolean; error?: { issues: unknown } } };

const zod = (await import(
  new URL(
    '../node_modules/@agentclientprotocol/sdk/dist/v2/unstable/schema/zod.gen.js',
    import.meta.url,
  ).href
)) as Record<string, Schema>;

function expectValid(schema: Schema, value: unknown, label: string): void {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${label} is invalid: ${JSON.stringify(parsed.error?.issues).slice(0, 800)}`);
  }
}

const SESSION = 'session_test';

function note(update: Record<string, unknown>): { sessionId: string; update: Record<string, unknown> } {
  return { sessionId: SESSION, update };
}

const v1ConfigOption = {
  type: 'select',
  id: 'model',
  name: 'Model',
  category: 'model',
  currentValue: 'fake',
  options: [{ value: 'fake', name: 'fake', description: 'the fake model' }],
};

const v1GroupedConfigOption = {
  type: 'select',
  id: 'model',
  name: 'Model',
  category: 'model',
  currentValue: 'fake',
  options: [
    {
      group: 'other',
      name: 'other',
      options: [{ value: 'fake', name: 'fake' }],
    },
  ],
};

const v1Notifications: Record<string, unknown>[] = [
  { sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'text', text: 'hello' } },
  { sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: { type: 'text', text: 'hi' } },
  { sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: 'hm' } },
  {
    sessionUpdate: 'tool_call',
    toolCallId: '0:1',
    title: 'Running: echo hi',
    kind: 'execute',
    status: 'pending',
    content: [
      { type: 'content', content: { type: 'text', text: '{"command":"echo hi"}' } },
      { type: 'diff', path: '/tmp/a.ts', oldText: 'a', newText: 'b' },
      { type: 'terminal', terminalId: '0:1' },
    ],
    locations: [{ path: '/tmp/a.ts', line: 1 }],
    rawInput: { command: 'echo hi' },
    _meta: { terminal_info: { terminal_id: '0:1', cwd: '/tmp' } },
  },
  {
    sessionUpdate: 'tool_call_update',
    toolCallId: '0:1',
    status: 'in_progress',
    _meta: { terminal_output: { terminal_id: '0:1', data: 'hi\n' } },
  },
  {
    sessionUpdate: 'tool_call_update',
    toolCallId: '0:1',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'hi\n' } }],
    rawOutput: 'hi\n',
    _meta: { terminal_exit: { terminal_id: '0:1', exit_code: 0, signal: null } },
  },
  {
    sessionUpdate: 'plan',
    entries: [
      { content: 'step one', priority: 'medium', status: 'completed' },
      { content: 'step two', priority: 'medium', status: 'in_progress' },
    ],
  },
  {
    sessionUpdate: 'available_commands_update',
    availableCommands: [{ name: 'goal', description: 'Goal', input: { hint: '<objective>' } }],
  },
  { sessionUpdate: 'config_option_update', configOptions: [v1ConfigOption] },
  { sessionUpdate: 'session_info_update', title: 'A title' },
  { sessionUpdate: 'usage_update', used: 1200, size: 200000 },
  {
    sessionUpdate: 'cursor_update',
    cursorId: 'before:m1',
    anchor: { type: 'user_message', messageId: 'm1', position: 'before' },
    capabilities: { fork: {}, rewind: {} },
  },
  { sessionUpdate: 'session_rewound', cursorId: 'before:m1' },
];

describe('v2 wire contract', () => {
  it('initialize response matches the v2 schema', () => {
    expectValid(zod['zInitializeResponse'], initializeResponse(), 'initialize');
    expect(initializeResponse().info).toEqual({ name: 'Kimi Code', title: 'Kimi Code', version: VERSION });
  });

  it('advertises a terminal auth method only when the client supports one', () => {
    expect(initializeResponse().authMethods).toEqual([]);

    const terminal = initializeResponse(readV2Capabilities({ auth: { terminal: true } }));
    expect(terminal.authMethods).toEqual([
      expect.objectContaining({ methodId: 'login', type: 'terminal' }),
    ]);
    expectValid(zod['zInitializeResponse'], terminal, 'initialize (terminal auth)');
  });

  it('new session and prompt responses match the v2 schema', () => {
    expectValid(
      zod['zNewSessionResponse'],
      {
        sessionId: SESSION,
        configOptions: toV2ConfigOptions([v1ConfigOption]),
      },
      'session/new',
    );
    expectValid(zod['zSetSessionConfigOptionResponse'], {
      configOptions: toV2ConfigOptions([v1ConfigOption]),
    }, 'set_config_option');
    expectValid(zod['zPromptResponse'], { messageId: 'message_test' }, 'prompt');
  });

  it('the quota snapshot matches the v2 schema', () => {
    expectValid(zod['zQuotaStatusResponse'], { pools: [] }, 'quota/status (no managed account)');
    const pools = quotaPools({
      kind: 'ok',
      quota: {
        usages: { limit5h: { usedRatio: 0.25 }, monthTotal: { usedRatio: 1.2, resetAt: '2027-01-01T00:00:00Z' } },
        extraUsage: null,
      },
    });
    expectValid(zod['zQuotaStatusResponse'], { pools }, 'quota/status (managed account)');
  });

  it('providers/list response matches the v2 schema', () => {
    expectValid(
      zod['zListProvidersResponse'],
      {
        providers: [
          {
            providerId: 'smitai',
            supported: ['openai'],
            required: false,
            current: { apiType: 'openai', baseUrl: 'https://api.example.test/v1' },
          },
        ],
      },
      'providers/list',
    );
  });

  it('every config option matches the v2 schema', () => {
    for (const option of toV2ConfigOptions([v1ConfigOption, v1GroupedConfigOption])) {
      expectValid(zod['zSessionConfigOption'], option, 'config option');
    }
    const [grouped] = toV2ConfigOptions([v1GroupedConfigOption]);
    expect((grouped?.['options'] as Record<string, unknown>[])[0]).toMatchObject({
      groupId: 'other',
      name: 'other',
    });
  });

  it('every translated session update matches the v2 schema', () => {
    for (const notification of v1Notifications) {
      const translated = toV2Updates(note(notification) as never);
      expect(translated.length).toBeGreaterThan(0);
      for (const update of translated) {
        expectValid(zod['zSessionUpdate'], update, String(notification['sessionUpdate']));
      }
    }
  });

  it('notices, compactions and suggestions translate to v2 updates', () => {
    const translated = [
      ...toV2Updates(
        note({ sessionUpdate: 'notice', severity: 'warning', title: 'Command failed', description: 'x' }) as never,
      ),
      ...toV2Updates(note({ sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'in_progress' }) as never),
      ...toV2Updates(
        note({
          sessionUpdate: 'prompt_suggestions_update',
          suggestions: [{ prompt: [{ type: 'text', text: 'next' }] }],
        }) as never,
      ),
    ];
    expect(translated.length).toBe(3);
    for (const update of translated) {
      expectValid(zod['zSessionUpdate'], update, String(update.sessionUpdate));
    }
  });

  it('the session/rewind request and response match the v2 schema', () => {
    expectValid(
      zod['zRewindSessionRequest'],
      { sessionId: SESSION, cursorId: 'before:m1' },
      'session/rewind',
    );
    expectValid(zod['zRewindSessionResponse'], {}, 'session/rewind response');
  });

  it('reads the rewind capability the client declared', () => {
    expect(readV2Capabilities({ session: { cursors: {}, rewind: {} } })).toMatchObject({
      cursors: true,
      rewind: true,
    });
    expect(readV2Capabilities({ session: {} }).rewind).toBe(false);
  });

  it('state updates match the v2 schema', () => {
    for (const value of ['running', 'idle', 'requires_action'] as const) {
      expectValid(zod['zSessionUpdate'], stateUpdate(value), `state ${value}`);
    }
  });
});