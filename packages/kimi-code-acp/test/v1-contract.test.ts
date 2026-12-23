import { describe, expect, it } from 'vitest';

import { goalCard, notice, planNotification, subagentCard, subagentUpdate } from '../src/activity';
import { initializeResponse } from '../src/agent';
import { quotaPools } from '../src/quota';
import { readClientCapabilities } from '../src/capabilities';
import { VERSION } from '../src/version';

type Schema = { safeParse: (value: unknown) => { success: boolean; error?: { issues: unknown } } };

const zod = (await import(
  new URL(
    '../node_modules/@agentclientprotocol/sdk/dist/v1/unstable/schema/zod.gen.js',
    import.meta.url,
  ).href
)) as Record<string, Schema>;

const SESSION = 'session_test';

function expectValid(schema: Schema, value: unknown, label: string): void {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${label} is invalid: ${JSON.stringify(parsed.error?.issues).slice(0, 800)}`);
  }
}

const updates: Array<[string, Record<string, unknown>]> = [
  ['user_message_chunk', { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } }],
  ['agent_message_chunk', { sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: { type: 'text', text: 'hi' } }],
  ['agent_thought_chunk', { sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: 'hm' } }],
  [
    'tool_call',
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
  ],
  [
    'tool_call_update',
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: '0:1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'hi\n' } }],
      rawOutput: 'hi\n',
      _meta: { terminal_exit: { terminal_id: '0:1', exit_code: 0, signal: null } },
    },
  ],
  ['plan', { sessionUpdate: 'plan', entries: [{ content: 'step', priority: 'medium', status: 'pending' }] }],
  [
    'available_commands_update',
    {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'goal', description: 'Goal', input: { hint: '<objective>' } }],
    },
  ],
  [
    'config_option_update',
    {
      sessionUpdate: 'config_option_update',
      configOptions: [
        {
          type: 'select',
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'fake',
          options: [{ value: 'fake', name: 'fake' }],
        },
      ],
    },
  ],
  ['session_info_update', { sessionUpdate: 'session_info_update', title: 'A title' }],
  ['usage_update', { sessionUpdate: 'usage_update', used: 10, size: 100 }],
  [
    'subagent_update',
    {
      sessionUpdate: 'subagent_update',
      sessionId: 'subagent:parent:agent-0',
      title: 'coder',
      description: 'probe child',
      state: { state: 'running' },
    },
  ],
  [
    'compaction_update',
    { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'in_progress' },
  ],
  [
    'notice',
    { sessionUpdate: 'notice', severity: 'warning', title: 'Command failed', description: 'boom' },
  ],
  [
    'cursor_update',
    {
      sessionUpdate: 'cursor_update',
      cursorId: 'before:m1',
      anchor: { type: 'user_message', messageId: 'm1', position: 'before' },
      capabilities: { fork: {}, rewind: {} },
    },
  ],
  [
    'cursor_update (fork only, no session.rewind)',
    {
      sessionUpdate: 'cursor_update',
      cursorId: 'before:m1',
      anchor: { type: 'user_message', messageId: 'm1', position: 'before' },
      capabilities: { fork: {} },
    },
  ],
  ['session_rewound', { sessionUpdate: 'session_rewound', cursorId: 'before:m1' }],
  [
    'prompt_suggestions_update',
    {
      sessionUpdate: 'prompt_suggestions_update',
      suggestions: [{ prompt: [{ type: 'text', text: 'run the tests' }] }],
    },
  ],
];

describe('v1 wire contract', () => {
  it('initialize response matches the v1 schema', () => {
    expectValid(zod['zInitializeResponse'], initializeResponse(), 'initialize');
  });

  it('advertises a terminal auth method only when the client supports one', () => {
    const bare = initializeResponse();
    expect(bare.agentInfo).toEqual({ name: 'Kimi Code', title: 'Kimi Code', version: VERSION });
    expect(bare.authMethods).toEqual([]);

    const terminal = initializeResponse(readClientCapabilities({ auth: { terminal: true } }));
    expect(terminal.authMethods).toEqual([
      expect.objectContaining({ id: 'login', type: 'terminal' }),
    ]);
    expectValid(zod['zInitializeResponse'], terminal, 'initialize (terminal auth)');
  });

  it('advertises the session capabilities the adapter implements', () => {
    const capabilities = initializeResponse().agentCapabilities?.sessionCapabilities;
    // Zed passes every workspace root only when this is advertised; without it
    // it shows the "doesn't support multi-root workspaces" callout.
    expect(capabilities?.additionalDirectories).toEqual({});
    expect(capabilities?.list).toEqual({});
    expect(capabilities?.fork).toEqual({});
  });

  it('the quota snapshot matches the v1 schema', () => {
    const empty = { pools: [] };
    expectValid(zod['zQuotaStatusResponse'], empty, 'quota/status (no managed account)');
    const pools = quotaPools({
      kind: 'ok',
      quota: {
        usages: { limit5h: { usedRatio: 0.25 }, limit7d: { usedRatio: 0.9, resetAt: '2026-12-12T00:00:00Z' } },
        extraUsage: {
          balanceCents: 1250,
          totalCents: 5000,
          monthlyChargeLimitEnabled: true,
          monthlyChargeLimitCents: 2000,
          monthlyUsedCents: 500,
          currency: 'USD',
        },
      },
    });
    expectValid(zod['zQuotaStatusResponse'], { pools }, 'quota/status (managed account)');
  });

  it('providers/list response matches the v1 schema', () => {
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

  it('the session/rewind request and response match the v1 schema', () => {
    expectValid(
      zod['zRewindSessionRequest'],
      { sessionId: SESSION, cursorId: 'before:m1' },
      'session/rewind',
    );
    // The response carries no history: the client learned it from the
    // `session_rewound` update it already applied.
    expectValid(zod['zRewindSessionResponse'], {}, 'session/rewind response');
  });

  it('reads the rewind capability the client declared', () => {
    expect(readClientCapabilities({ session: { cursors: {}, rewind: {} } })).toMatchObject({
      cursors: true,
      rewind: true,
    });
    // Declaring cursors alone is not declaring rewind: the cursor may not
    // advertise it then.
    expect(readClientCapabilities({ session: { cursors: {} } }).rewind).toBe(false);
  });

  it('every projected session update matches the v1 schema', () => {
    for (const [label, update] of updates) {
      expectValid(zod['zSessionUpdate'], update, label);
    }
  });

  it('activity projections match the v1 schema', () => {
    const projected = [
      planNotification(SESSION, [
        { title: 'one', status: 'done' },
        { title: 'two', status: 'in_progress' },
        { title: 'three', status: 'pending' },
      ]),
      goalCard(SESSION, {
        goalId: 'g1',
        objective: 'ship it',
        status: 'active',
        turnsUsed: 2,
        tokensUsed: 100,
        wallClockMs: 1000,
        budget: { remainingTurns: 8, remainingTokens: 1000, remainingWallClockMs: null, overBudget: false },
      }),
      subagentCard(SESSION, { subagentId: 's1', subagentName: 'reviewer', description: 'review', swarmIndex: 0 }),
      subagentUpdate(SESSION, 's1', 'completed', 'done'),
      notice(SESSION, 'compaction complete'),
    ];
    for (const notification of projected) {
      if (notification === null) throw new Error('projection was empty');
      expectValid(zod['zSessionUpdate'], notification.update, String(notification.update.sessionUpdate));
    }
  });
});