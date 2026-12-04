import { describe, expect, it } from 'vitest';

import { ToolCalls } from '../src/tool-calls';

/**
 * A card with no display terminal streams its output while the tool runs
 * (#5525). Before this, a client without editor terminals saw a long command's
 * output only when the command ended — the one moment it is least useful.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function callsWith(options: { shadowTerminals?: boolean } = {}) {
  const emitted: Array<Record<string, unknown>> = [];
  const calls = new ToolCalls({
    sessionId: 'session_test',
    cwd: () => '/tmp',
    shadowTerminals: options.shadowTerminals ?? false,
    emit: (notification) => emitted.push(notification as unknown as Record<string, unknown>),
  });
  return { calls, emitted };
}

function start(calls: ToolCalls, overrides: Record<string, unknown> = {}) {
  calls.started({
    turnId: 1,
    toolCallId: 'call_1',
    name: 'Bash',
    args: { command: 'npm run build' },
    display: { kind: 'command', command: 'npm run build', cwd: '/tmp' },
    ...overrides,
  } as never);
}

function updated(calls: ToolCalls, offset: number, text: string) {
  calls.updated({
    turnId: 1,
    toolCallId: 'call_1',
    name: 'Bash',
    status: 'running',
    fields: {},
    output: { offset, text },
  } as never);
}

function contentUpdates(emitted: Array<Record<string, unknown>>) {
  return emitted
    .map((notification) => notification.update as { sessionUpdate?: string; content?: Array<{ content?: { text?: string } }> })
    .filter((update) => update.sessionUpdate === 'tool_call_update' && update.content !== undefined)
    .map((update) => update.content?.map((entry) => entry.content?.text ?? '').join('') ?? '');
}

describe('live tool output', () => {
  it('sends the first chunk immediately and further chunks at most every 250 ms', async () => {
    const { calls, emitted } = callsWith();
    start(calls);
    updated(calls, 0, 'step 1\n');
    expect(contentUpdates(emitted)).toEqual(['step 1\n']);
    updated(calls, 7, 'step 2\n');
    updated(calls, 14, 'step 3\n');
    // Coalesced: the interval has not elapsed yet.
    expect(contentUpdates(emitted)).toEqual(['step 1\n']);
    await sleep(300);
    expect(contentUpdates(emitted).at(-1)).toBe('step 1\nstep 2\nstep 3\n');
    calls.dispose();
  });

  it('keeps the card on the terminal when the client has one', async () => {
    const { calls, emitted } = callsWith({ shadowTerminals: true });
    start(calls);
    updated(calls, 0, 'compiling\n');
    calls.updated({
      turnId: 1,
      toolCallId: 'call_1',
      name: 'Bash',
      status: 'running',
      fields: {},
      output: { offset: 10, text: 'linking\n' },
    } as never);
    await sleep(80);
    const texts = contentUpdates(emitted);
    expect(texts).toEqual([]);
    // The terminal stream carries it instead.
    const terminal = emitted
      .map((notification) => notification.update as { _meta?: Record<string, unknown> })
      .filter((update) => update._meta?.['terminal_output'] !== undefined);
    expect(terminal.length).toBeGreaterThan(0);
    calls.dispose();
  });

  it('ignores a chunk that arrives out of order', () => {
    const { calls, emitted } = callsWith();
    start(calls);
    updated(calls, 0, 'aaaa');
    updated(calls, 99, 'wrong\n');
    expect(contentUpdates(emitted)).toEqual(['aaaa']);
    calls.dispose();
  });

  it('bounds the stream to the latest 50,000 characters', async () => {
    const { calls, emitted } = callsWith();
    start(calls);
    const big = 'x'.repeat(30_000);
    updated(calls, 0, big);
    updated(calls, Buffer.byteLength(big), big);
    await sleep(300);
    const latest = contentUpdates(emitted).at(-1) ?? '';
    expect(latest.startsWith('[…truncated]\n')).toBe(true);
    expect(latest.length).toBeLessThanOrEqual(50_000 + '[…truncated]\n'.length);
    // The tail is what survives: the newest output is the useful part.
    expect(latest.endsWith(big)).toBe(true);
    calls.dispose();
  });

  it('stops streaming once the result replaces the card', async () => {
    const { calls, emitted } = callsWith();
    start(calls);
    updated(calls, 0, 'partial\n');
    calls.result({
      turnId: 1,
      toolCallId: 'call_1',
      name: 'Bash',
      output: 'partial\nfinal\n',
      isError: false,
    } as never);
    const before = contentUpdates(emitted).length;
    calls.updated({
      turnId: 1,
      toolCallId: 'call_1',
      name: 'Bash',
      status: 'running',
      fields: {},
      output: { offset: 8, text: 'late\n' },
    } as never);
    await sleep(300);
    expect(contentUpdates(emitted).length).toBe(before);
    expect(contentUpdates(emitted).at(-1)).toContain('final');
  });
});
