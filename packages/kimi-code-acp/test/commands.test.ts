import { describe, expect, it } from 'vitest';

import {
  availableBuiltinCommands,
  expandPluginBody,
  parseSlashCommand,
  pluginSlashCommands,
  runBuiltinCommand,
} from '../src/commands';

describe('parseSlashCommand', () => {
  it('parses a name and its arguments', () => {
    expect(parseSlashCommand('/goal create ship it')).toEqual({ name: 'goal', args: 'create ship it' });
    expect(parseSlashCommand('/status')).toEqual({ name: 'status', args: '' });
    expect(parseSlashCommand('  /swarm on  ')).toEqual({ name: 'swarm', args: 'on' });
  });

  it('allows plugin command names with a colon', () => {
    expect(parseSlashCommand('/my-plugin:review the diff')).toEqual({
      name: 'my-plugin:review',
      args: 'the diff',
    });
  });

  it('leaves plain text and bare slashes alone', () => {
    expect(parseSlashCommand('hello /goal')).toBeNull();
    expect(parseSlashCommand('/')).toBeNull();
    expect(parseSlashCommand('')).toBeNull();
  });
});

describe('advertised commands', () => {
  it('covers the TUI features the adapter wires', () => {
    const names = availableBuiltinCommands().map((command) => command.name);
    for (const expected of [
      'goal',
      'swarm',
      'compact',
      'status',
      'usage',
      'title',
      'undo',
      'tasks',
      'mcp',
      'init',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('advertises argument hints where a command takes one', () => {
    const goal = availableBuiltinCommands().find((command) => command.name === 'goal');
    expect(goal?.input?.hint).toContain('objective');
  });
});

describe('expandPluginBody', () => {
  it('substitutes $ARGUMENTS when present', () => {
    expect(expandPluginBody('Review $ARGUMENTS carefully', 'the diff')).toBe(
      'Review the diff carefully',
    );
  });

  it('appends arguments otherwise', () => {
    expect(expandPluginBody('Review the code', 'src/app.ts')).toBe('Review the code\n\nsrc/app.ts');
    expect(expandPluginBody('Review the code', '')).toBe('Review the code');
  });
});


describe('pluginSlashCommands', () => {
  it('advertises plugin commands as pluginId:name with their bodies', async () => {
    const session = {
      listPluginCommands: async () => [
        { pluginId: 'my-plugin', name: 'review', description: 'Review it', body: 'BODY $ARGUMENTS', path: '/p/review.md' },
      ],
    } as never;
    const { advertised, bodies } = await pluginSlashCommands(session);
    expect(advertised).toEqual([{ name: 'my-plugin:review', description: 'Review it' }]);
    expect(bodies.get('my-plugin:review')).toBe('BODY $ARGUMENTS');
  });

  it('degrades to no commands when discovery fails', async () => {
    const session = {
      listPluginCommands: async () => {
        throw new Error('unavailable');
      },
    } as never;
    const { advertised, bodies } = await pluginSlashCommands(session);
    expect(advertised).toEqual([]);
    expect(bodies.size).toBe(0);
  });
});


describe('hidden commands', () => {
  it('does not advertise add-dir, model, effort or plugins but still runs them', async () => {
    const names = availableBuiltinCommands().map((command) => command.name);
    for (const hidden of ['add-dir']) {
      expect(names).not.toContain(hidden);
    }
    for (const gone of ['plan', 'yolo', 'auto', 'model', 'effort', 'plugins', 'permission', 'logout', 'help']) {
      expect(names).not.toContain(gone);
      await expect(runBuiltinCommand(gone, '', { sessionId: 's', session: {}, harness: {} } as never)).resolves.toBeNull();
    }
    const runtime = {
      sessionId: 's',
      session: { addAdditionalDir: async () => undefined },
      harness: {},
    } as never;
    await expect(runBuiltinCommand('add-dir', '', runtime)).resolves.toEqual({
      text: 'Usage: /add-dir <path>',
    });
  });
});

describe('/status', () => {
  const statusRuntime = (protocol: 1 | 2) =>
    ({
      sessionId: 's',
      session: {
        getStatus: async () => ({
          model: 'fake',
          thinkingEffort: 'medium',
          permission: 'auto',
          planMode: false,
          swarmMode: false,
          contextTokens: 10,
          maxContextTokens: 100,
        }),
      },
      harness: {},
      protocol,
    }) as never;

  it('reports which ACP version the connection serves', async () => {
    const one = await runBuiltinCommand('status', '', statusRuntime(1));
    expect(one?.text).toContain('Protocol: ACP v1');
    const two = await runBuiltinCommand('status', '', statusRuntime(2));
    expect(two?.text).toContain('Protocol: ACP v2 (draft)');
  });

  it('keeps naming the adapter and the session status', async () => {
    const reply = await runBuiltinCommand('status', '', statusRuntime(1));
    expect(reply?.text).toContain('Adapter: kimi-code-acp');
    expect(reply?.text).toContain('Context: 10 / 100 tokens (10%)');
  });
});

describe('/compact', () => {
  it('returns only after the engine finishes compacting', async () => {
    let finished = false;
    const runtime = {
      sessionId: 's',
      session: {},
      harness: {},
      compact: async (instruction) => {
        await Promise.resolve();
        finished = true;
        expect(instruction).toBe('summarize');
        return 'end_turn';
      },
    } as never;
    const reply = await runBuiltinCommand('compact', 'summarize', runtime);
    expect(finished).toBe(true);
    expect(reply).toEqual({});
  });

  it('answers a cancelled compaction as cancelled', async () => {
    const runtime = {
      sessionId: 's',
      session: {},
      harness: {},
      compact: async () => 'cancelled',
    } as never;
    await expect(runBuiltinCommand('compact', '', runtime)).resolves.toEqual({
      stopReason: 'cancelled',
    });
  });
});
