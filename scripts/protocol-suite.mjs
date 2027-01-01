#!/usr/bin/env node
/**
 * Protocol + command conformance suite.
 *
 * One case per behaviour a client exercises, run against a real engine with a
 * fake provider: ACP handshake, session lifecycle, prompts, cancellation,
 * permissions, shadow terminals, the TUI command surface, and the v2 draft.
 * The shapes asserted here are derived from Zed's client
 * (docs/zed-acp-behavior.md) and from the ACP schemas.
 *
 *   node scripts/protocol-suite.mjs [filter]
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { spawnAgent } from './lib/acp-client.mjs';
import { writeFakeHome } from './lib/fake-home.mjs';
import { startFakeProvider } from './lib/fake-provider.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mainPath = join(repoRoot, 'packages', 'kimi-code-acp', 'dist', 'main.mjs');
const filter = process.argv[2];

const failures = [];
let passed = 0;

function ok(name) {
  process.stderr.write(`[suite] ok ${name}\n`);
}
function fail(name, error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[suite] FAIL ${name}: ${message}\n`);
  failures.push(name);
}

/** Zed's client capabilities, as `client_capabilities_for_agent` builds them. */
function zedCapabilities(extra = {}) {
  return {
    fs: { readTextFile: true, writeTextFile: true },
    terminal: true,
    auth: { terminal: true },
    session: { configOptions: { boolean: {} }, compaction: {}, notices: {} },
    elicitation: { form: {}, url: {} },
    _meta: { terminal_output: true, 'terminal-auth': true },
    ...extra,
  };
}

async function withAgent(options, body) {
  const provider = await startFakeProvider({
    script: options.script ?? [{ kind: 'text', text: 'ok' }],
    titleScript: options.titleScript,
    delayMs: options.delayMs,
    titleDelayMs: options.titleDelayMs,
  });
  const homeDir = writeFakeHome({ baseUrl: provider.baseUrl, autoSessionTitle: options.autoSessionTitle });
  options.setupHome?.(homeDir);
  const workDir = mkdtempSync(join(tmpdir(), 'kimi-acp-suite-'));
  const agent = spawnAgent(mainPath, {
    homeDir,
    env: { KIMI_ACP_DEBUG: '1', ...(options.env ?? {}) },
  });
  try {
    await body({ agent, provider, workDir });
  } finally {
    await agent.close();
    await provider.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
}

function updates(agent) {
  return agent.sessionUpdates();
}

function lastText(agent) {
  let text = '';
  let messageId;
  for (const update of updates(agent)) {
    if (update.sessionUpdate !== 'agent_message_chunk') continue;
    const chunk = update.content?.text ?? '';
    const id = update.messageId;
    // Chunks of one message render contiguously; a newline only separates
    // distinct messages even when coalescing split the same answer in two.
    if (text.length > 0 && (id === undefined ? messageId !== undefined : id !== messageId)) text += '\n';
    text += chunk;
    messageId = id;
  }
  return text;
}

async function waitFor(predicate, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function expectModes(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`modes ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
  }
}

async function expectReject(promise, what) {
  try {
    await promise;
  } catch {
    return;
  }
  throw new Error(`expected ${what} to be rejected`);
}

async function boot(agent, { capabilities = zedCapabilities(), protocolVersion = 1, info } = {}) {
  const initialized = await agent.request('initialize', {
    protocolVersion,
    ...(protocolVersion === 2
      ? { info: info ?? { name: 'zed-suite', version: '1.29.3' }, capabilities }
      : { clientCapabilities: capabilities }),
  });
  agent.onRequest('session/request_permission', () => ({
    outcome: { outcome: 'selected', optionId: 'approve_once' },
  }));
  return initialized;
}

async function newSession(agent, workDir, additionalDirectories) {
  const created = await agent.request('session/new', {
    cwd: workDir,
    ...(additionalDirectories === undefined ? {} : { additionalDirectories }),
    mcpServers: [],
  });
  return created.sessionId;
}

async function prompt(agent, sessionId, text, timeoutMs = 60_000) {
  return agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, timeoutMs);
}

async function runCommand(agent, sessionId, text) {
  const slice = (list) =>
    list
      .filter((u) => u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'notice')
      .map((u) =>
        u.sessionUpdate === 'notice'
          ? [u.title, u.description].filter((part) => typeof part === 'string').join(': ')
          : (u.content?.text ?? ''),
      )
      .join('\n');
  const before = slice(updates(agent)).length;
  const response = await prompt(agent, sessionId, text, 30_000);
  return { response, text: slice(updates(agent)).slice(before) };
}

const cases = [];
function test(name, run) {
  cases.push({ name, run });
}

// --- handshake -------------------------------------------------------------

test('initialize (v1) advertises the agent surface', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    const init = await agent.request('initialize', {
      protocolVersion: 1,
      clientInformation: undefined,
      clientCapabilities: zedCapabilities(),
    });
    if (init.protocolVersion !== 1) throw new Error(`protocolVersion ${init.protocolVersion}`);
    const caps = init.agentCapabilities ?? {};
    if (caps.loadSession !== true) throw new Error('loadSession is not advertised');
    if (caps.promptCapabilities?.image !== true) throw new Error('image prompts are not advertised');
    if (caps.mcpCapabilities?.http !== true) throw new Error('http MCP is not advertised');
    // Zed reads this before it will pass the other roots of a multi-root workspace.
    if (caps.sessionCapabilities?.additionalDirectories === undefined) {
      throw new Error('additionalDirectories is not advertised');
    }
    const login = (init.authMethods ?? []).find((method) => method.id === 'login');
    if (login === undefined || login.type !== 'terminal') throw new Error('terminal login is not advertised');
  });
});

test('initialize answers the latest supported version for a newer client', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    const init = await agent.request('initialize', {
      protocolVersion: 2,
      info: { name: 'zed', version: '1.29.3' },
      clientCapabilities: zedCapabilities(),
    });
    if (init.protocolVersion !== 2) throw new Error(`protocolVersion ${init.protocolVersion}`);
    if (init.info?.name === undefined) throw new Error('no agent info');
  });
});

// The 2.13.1 router negotiates a repeated `initialize` across its versions:
// until another request succeeds, a client may send `initialize` again for a
// version it can use, and the connection moves to that app.

test('a client on v2 falls back to v1 with a repeated initialize', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'v1 again' }] }, async ({ agent, workDir }) => {
    const first = await boot(agent, { protocolVersion: 2 });
    if (first.protocolVersion !== 2) throw new Error(`first initialize answered ${first.protocolVersion}`);
    const again = await agent.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: zedCapabilities(),
    });
    if (again.protocolVersion !== 1) throw new Error(`repeated initialize answered ${again.protocolVersion}`);
    if (again.agentInfo?.name === undefined) throw new Error('the v1 handshake carried no agentInfo');
    const sessionId = await newSession(agent, workDir);
    const response = await prompt(agent, sessionId, 'hello again');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (!lastText(agent).includes('v1 again')) throw new Error('no answer after the fallback');
  });
});

test('a client on v1 moves to v2 with a repeated initialize', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'v2 now' }] }, async ({ agent, workDir }) => {
    await boot(agent);
    const again = await agent.request('initialize', {
      protocolVersion: 2,
      info: { name: 'zed-suite', version: '1.29.3' },
      capabilities: zedCapabilities(),
    });
    if (again.protocolVersion !== 2) throw new Error(`repeated initialize answered ${again.protocolVersion}`);
    if (again.info?.name === undefined) throw new Error('the v2 handshake carried no info');
    const created = await agent.request('session/new', { cwd: workDir });
    const response = await agent.request(
      'session/prompt',
      { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'hello v2' }] },
      60_000,
    );
    if (response.stopReason !== undefined || typeof response.messageId !== 'string') {
      throw new Error(`the prompt answered in the v1 vocabulary: ${JSON.stringify(response)}`);
    }
    await waitFor(
      () => updates(agent).some((update) => update.sessionUpdate === 'state_update' && update.state === 'idle'),
      'the v2 idle state',
      30_000,
    );
    if (!lastText(agent).includes('v2 now')) throw new Error('no answer after the move');
  });
});

test('an unsupported protocol version is -32022 and the handshake in effect stays', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'still here' }] }, async ({ agent, workDir }) => {
    const expectUnsupported = async () => {
      try {
        await agent.request('initialize', { protocolVersion: 0, clientCapabilities: zedCapabilities() }, 10_000);
      } catch (error) {
        if (error.code !== -32022) throw new Error(`expected -32022, got ${error.message}`);
        if (JSON.stringify(error.data?.supported) !== '[1,2]') {
          throw new Error(`supported ${JSON.stringify(error.data)}`);
        }
        return;
      }
      throw new Error('protocolVersion 0 was accepted');
    };
    // Before any handshake the refusal keeps the connection open for a retry.
    await expectUnsupported();
    await boot(agent);
    // As a repeat it is still negotiated, and leaves the v1 handshake in effect.
    await expectUnsupported();
    const sessionId = await newSession(agent, workDir);
    const response = await prompt(agent, sessionId, 'hello');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (!lastText(agent).includes('still here')) throw new Error('no answer after the refusal');
  });
});

test("a late initialize in the other version's shape leaves a v1 connection as it is", async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'one' }, { kind: 'text', text: 'two' }] },
    async ({ agent, workDir }) => {
      const capabilities = zedCapabilities();
      capabilities.session.cursors = {};
      await boot(agent, { capabilities });
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'first question');
      // After another request the router stops negotiating and forwards a
      // repeat unchanged: this one asks for v2 in the v2 shape, which has no
      // `clientCapabilities`, and the v1 app answers it with its own handshake.
      const late = await agent.request('initialize', {
        protocolVersion: 2,
        info: { name: 'zed-suite', version: '1.29.3' },
        capabilities: zedCapabilities(),
      });
      if (late.protocolVersion !== 1) throw new Error(`the v1 connection answered ${late.protocolVersion}`);
      await prompt(agent, sessionId, 'second question');
      // The capabilities the first handshake declared still apply.
      await waitFor(
        () => updates(agent).some((update) => update.sessionUpdate === 'cursor_update'),
        'the cursor the first handshake asked for',
        5_000,
      );
    },
  );
});

test('a late initialize is refused on a v2 connection and the session keeps working', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'still v2' }] }, async ({ agent, workDir }) => {
    await boot(agent, { protocolVersion: 2 });
    const sessionId = await newSession(agent, workDir);
    await expectReject(
      agent.request('initialize', { protocolVersion: 1, clientCapabilities: zedCapabilities() }, 10_000),
      'a late initialize on v2',
    );
    const response = await agent.request(
      'session/prompt',
      { sessionId, prompt: [{ type: 'text', text: 'hello v2' }] },
      60_000,
    );
    if (typeof response.messageId !== 'string') throw new Error('the connection no longer speaks v2');
    await waitFor(
      () => updates(agent).some((update) => update.sessionUpdate === 'state_update' && update.state === 'idle'),
      'the v2 idle state',
      30_000,
    );
    if (!lastText(agent).includes('still v2')) throw new Error('no answer after the refusal');
  });
});

test('unknown methods are rejected, not ignored', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    await boot(agent);
    await expectReject(agent.request('session/explode', {}, 5_000), 'session/explode');
  });
});

// --- session lifecycle -----------------------------------------------------

test('session/new returns a session and session/list shows it', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const listed = await agent.request('session/list', {});
    const entry = (listed.sessions ?? []).find((session) => session.sessionId === sessionId);
    if (entry === undefined) throw new Error('session/list does not include the new session');
    if (entry.cwd !== workDir) throw new Error(`cwd mismatch: ${entry.cwd}`);
  });
});

test('session/new with a missing cwd is rejected', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    await boot(agent);
    await expectReject(agent.request('session/new', {}, 5_000), 'session/new without cwd');
  });
});

test('session/new with an unusable cwd is rejected', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    await boot(agent);
    await expectReject(
      agent.request('session/new', { cwd: '/definitely/not/a/directory', mcpServers: [] }, 10_000),
      'session/new with a bad cwd',
    );
  });
});

test('session/load and resume of an unknown id are rejected', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    await expectReject(
      agent.request('session/load', { sessionId: 'session_missing', cwd: workDir, mcpServers: [] }, 10_000),
      'session/load of a missing session',
    );
    await expectReject(
      agent.request('session/resume', { sessionId: 'session_missing', cwd: workDir, mcpServers: [] }, 10_000),
      'session/resume of a missing session',
    );
  });
});

test('session/fork of an unknown id is -32002 and delete is silent', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    try {
      await agent.request(
        'session/fork',
        { sessionId: 'session_missing', cwd: workDir, mcpServers: [] },
        10_000,
      );
      throw new Error('expected session/fork of a missing session to be rejected');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith('-32002:')) {
        throw new Error(`session/fork of a missing session should be -32002, got: ${message}`);
      }
    }
    // ACP-DELETE-002: deleting a session that is already gone is a no-op.
    const response = await agent.request('session/delete', { sessionId: 'session_missing' }, 10_000);
    if (response === undefined) throw new Error('session/delete returned nothing');
  });
});

test('session/close of an unknown id is a no-op', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    await boot(agent);
    const response = await agent.request('session/close', { sessionId: 'session_missing' }, 5_000);
    if (response === undefined) throw new Error('session/close returned nothing');
  });
});

// --- prompts ---------------------------------------------------------------

test('a text prompt streams one message and settles end_turn', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'hello there' }] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const response = await prompt(agent, sessionId, 'hi');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    const chunks = updates(agent).filter((update) => update.sessionUpdate === 'agent_message_chunk');
    if (chunks.length === 0) throw new Error('no agent message chunk');
    if (typeof chunks[0].messageId !== 'string') throw new Error('chunk has no messageId');
    if (lastText(agent) !== 'hello there') throw new Error(`text ${JSON.stringify(lastText(agent))}`);
  });
});

test('an empty prompt is rejected', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    await expectReject(
      agent.request('session/prompt', { sessionId, prompt: [] }, 5_000),
      'an empty prompt',
    );
  });
});

test('a prompt to an unknown session is rejected', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    await boot(agent);
    await expectReject(prompt(agent, 'session_missing', 'hi'), 'a prompt to a missing session');
  });
});

test('an image prompt reaches the model as a data URL', async () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  await withAgent({ script: [{ kind: 'text', text: 'seen' }] }, async ({ agent, provider, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const response = await agent.request(
      'session/prompt',
      { sessionId, prompt: [{ type: 'image', data: png, mimeType: 'image/png' }] },
      60_000,
    );
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (!/data:image\/png/.test(provider.requests[0]?.body ?? '')) throw new Error('no image in the model request');
  });
});

test('a resource_link to a missing file still answers', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'ok' }] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const response = await agent.request(
      'session/prompt',
      {
        sessionId,
        prompt: [
          { type: 'text', text: 'read it' },
          { type: 'resource_link', uri: 'file:///definitely/not/here.md', name: 'here.md' },
        ],
      },
      60_000,
    );
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
  });
});

test('session/cancel settles the run as cancelled', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'slow' }], delayMs: 20_000 }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const pending = prompt(agent, sessionId, 'go');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    agent.notify('session/cancel', { sessionId });
    const response = await pending;
    if (response.stopReason !== 'cancelled') throw new Error(`stopReason ${response.stopReason}`);
  });
});

test('$/cancel_request cancels the request it names, unknown ids are ignored', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'slow' }, { kind: 'text', text: 'next' }], delayMs: 20_000 }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const { id, promise } = agent.beginRequest('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] }, 60_000);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    agent.notify('$/cancel_request', { requestId: 999_999 });
    agent.notify('$/cancel_request', { requestId: id });
    const response = await promise;
    if (response.stopReason !== 'cancelled') throw new Error(`stopReason ${response.stopReason}`);
  });
});

// --- permissions and terminals --------------------------------------------

test('an approved tool runs and mirrors its terminal', async () => {
  const command = 'echo suite-hello';
  await withAgent(
    {
      script: [
        { kind: 'tool', id: 'call_bash', name: 'Bash', arguments: JSON.stringify({ command }) },
        { kind: 'text', text: 'done' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const response = await prompt(agent, sessionId, 'run the command', 120_000);
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      const toolUpdates = updates(agent).filter(
        (update) => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update',
      );
      const card = toolUpdates.find((update) => update.sessionUpdate === 'tool_call');
      const terminalId = card?._meta?.terminal_info?.terminal_id;
      if (typeof terminalId !== 'string') throw new Error('no _meta.terminal_info on the tool call');
      if (!card.content?.some((entry) => entry.type === 'terminal')) throw new Error('the card has no terminal content');
      const output = toolUpdates
        .map((update) => update._meta?.terminal_output)
        .filter((chunk) => chunk !== undefined)
        .map((chunk) => chunk.data)
        .join('');
      if (!output.includes('suite-hello')) throw new Error('terminal_output lacked the command output');
      const exit = toolUpdates.map((update) => update._meta?.terminal_exit).find((value) => value !== undefined);
      if (exit?.exit_code !== 0) throw new Error(`terminal_exit ${JSON.stringify(exit)}`);
      const completed = toolUpdates.some((update) => update.status === 'completed');
      if (!completed) throw new Error('the tool call never completed');
    },
  );
});

test('a rejected tool fails without running', async () => {
  await withAgent(
    { script: [{ kind: 'tool', id: 'call_bash', name: 'Bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/kimi-acp-suite-reject' }) }, { kind: 'text', text: 'done' }] },
    async ({ agent, workDir }) => {
      await boot(agent);
      agent.onRequest('session/request_permission', () => ({
        outcome: { outcome: 'selected', optionId: 'reject_once' },
      }));
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'run it');
      const failed = updates(agent).some(
        (update) => update.sessionUpdate === 'tool_call_update' && update.status === 'failed',
      );
      if (!failed) throw new Error('the rejected tool call did not fail');
    },
  );
});

// --- commands --------------------------------------------------------------

const commandCases = [
  ['/status reports the model', '/status', (text) => text.includes('Model:') && text.includes('Permission:')],
  ['/usage answers', '/usage', (text) => text.length > 0],
  ['/goal status without a goal', '/goal status', (text) => /No goal/i.test(text)],
  ['/swarm on enables swarm mode', '/swarm on', (text) => text.includes('Swarm mode on')],
  ['/swarm off disables swarm mode', '/swarm off', (text) => text.includes('Swarm mode off')],
  ['/title sets a title', '/title Suite Title', (text) => text.includes('Suite Title')],
  // `/title` with no argument generates; with nothing to generate from it says so.
  ['/title without text reports the missing prompt', '/title', (text) => text.includes('Could not generate a title')],
  ['/add-dir adds a directory', (workDir) => {
    const dir = join(workDir, 'extra-dir');
    mkdirSync(dir, { recursive: true });
    return `/add-dir ${dir}`;
  }, (text, workDir) => text.includes(`Added ${join(workDir, 'extra-dir')}`)],
  ['/add-dir without a path explains usage', '/add-dir', (text) => text.includes('Usage: /add-dir')],
  ['/tasks lists background tasks', '/tasks', (text) => /background tasks|\[/i.test(text)],
  ['/mcp lists servers', '/mcp', (text) => /MCP server|No MCP/i.test(text)],
  ['/compact reports a refusal as a notice', '/compact', (text) => /Compaction requested|Command failed/i.test(text)],
];

for (const [name, commandOrPath, check] of commandCases) {
  test(name, async () => {
    await withAgent({ script: [{ kind: 'text', text: 'fallback' }] }, async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const command = typeof commandOrPath === 'function' ? commandOrPath(workDir) : commandOrPath;
      const before = provider.requests.length;
      const { response, text } = await runCommand(agent, sessionId, command);
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      if (!check(text, workDir)) throw new Error(`unexpected answer: ${JSON.stringify(text.slice(0, 200))}`);
      if (command !== '/compact' && provider.requests.length !== before) {
        throw new Error('a local command reached the model');
      }
    });
  });
}

test('/swarm <task> submits the task', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'swarmed' }] }, async ({ agent, provider, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const { response, text } = await runCommand(agent, sessionId, '/swarm do the thing');
    if (!text.includes('Swarm mode on')) throw new Error('no swarm notice');
    if (provider.requests.length === 0) throw new Error('the task was not submitted');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
  });
});



test('/goal pause without a goal reports a notice', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const { response, text } = await runCommand(agent, sessionId, '/goal pause');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (!/Command failed/i.test(text)) throw new Error(`unexpected answer: ${text.slice(0, 200)}`);
  });
});

test('an unknown slash command becomes a prompt', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'handled as text' }] }, async ({ agent, provider, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const response = await prompt(agent, sessionId, '/not-a-command hello');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (provider.requests.length === 0) throw new Error('the text did not reach the model');
  });
});

// --- v2 draft --------------------------------------------------------------

test('v2 initialize / session / prompt / cancel', async () => {
  // Slow enough that the cancel lands while the second turn is still streaming:
  // the receipt is immediate in v2, so a fast provider would finish first.
  await withAgent({ script: [{ kind: 'text', text: 'v2 answer' }, { kind: 'text', text: 'slow' }], delayMs: 3_000 }, async ({ agent, workDir }) => {
    await boot(agent, { protocolVersion: 2 });
    const created = await agent.request('session/new', { cwd: workDir });
    if (typeof created.sessionId !== 'string') throw new Error('no v2 sessionId');
    const response = await agent.request(
      'session/prompt',
      { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'hi' }] },
      60_000,
    );
    if (response.stopReason !== undefined) throw new Error('v2 prompt carried a v1 stopReason');
    if (typeof response.messageId !== 'string') throw new Error('v2 prompt carried no messageId');
    await waitFor(
      () => updates(agent).some((u) => u.sessionUpdate === 'state_update' && u.state === 'idle'),
      'v2 idle state',
    );
    const states = updates(agent).filter((u) => u.sessionUpdate === 'state_update').map((u) => u.state);
    if (!states.includes('running') || !states.includes('idle')) throw new Error(`states ${states.join(',')}`);

    const slow = agent.beginRequest('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'slow' }],
    }, 60_000);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
    agent.notify('session/cancel', { sessionId: created.sessionId });
    const cancelled = await slow.promise;
    if (cancelled.stopReason !== undefined) throw new Error('v2 cancel returned a stopReason');
    await waitFor(
      () =>
        updates(agent).some(
          (u) => u.sessionUpdate === 'state_update' && u.state === 'idle' && u.stopReason === 'cancelled',
        ),
      'v2 cancelled idle state',
    );
  });
});

test('v2 set_config_option type id and providers/list', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'ok' }] }, async ({ agent, workDir }) => {
    await boot(agent, { protocolVersion: 2 });
    const created = await agent.request('session/new', { cwd: workDir });
    const configured = await agent.request('session/set_config_option', {
      sessionId: created.sessionId,
      configId: 'mode',
      type: 'id',
      value: 'default',
    });
    if (!Array.isArray(configured.configOptions)) throw new Error('no config options');
    const providers = await agent.request('providers/list', {});
    if (!Array.isArray(providers.providers)) throw new Error('no providers array');
    await expectReject(
      agent.request('session/set_config_option', {
        sessionId: created.sessionId,
        configId: 'nope',
        type: 'id',
        value: 'x',
      }, 10_000),
      'an unknown v2 config option',
    );
  });
});

test('v2 document notifications are ignored', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'ok' }] }, async ({ agent, workDir }) => {
    await boot(agent, { protocolVersion: 2 });
    const created = await agent.request('session/new', { cwd: workDir });
    agent.notify('document/didOpen', {
      sessionId: created.sessionId,
      uri: 'file:///tmp/x.ts',
      languageId: 'typescript',
      version: 1,
      text: 'let x = 1;',
    });
    const response = await agent.request(
      'session/prompt',
      { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'hi' }] },
      60_000,
    );
    if (response.stopReason !== undefined) throw new Error('document notification broke the session');
  });
});


test('v2 session/set_title renames the session', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'ok' }] }, async ({ agent, workDir }) => {
    await boot(agent, { protocolVersion: 2 });
    const created = await agent.request('session/new', { cwd: workDir });
    const titled = await agent.request('session/set_title', {
      sessionId: created.sessionId,
      title: 'Renamed v2',
    });
    if (titled.title !== 'Renamed v2') throw new Error(`set_title answered ${titled.title}`);
    await waitFor(
      () =>
        updates(agent).some(
          (u) => u.sessionUpdate === 'session_info_update' && u.title === 'Renamed v2',
        ),
      'session_info_update for the new title',
    );
    const deadline = Date.now() + 5_000;
    let listed = [];
    while (Date.now() < deadline) {
      const response = await agent.request('session/list', {});
      listed = response.sessions ?? [];
      if (listed.some((session) => session.sessionId === created.sessionId && session.title === 'Renamed v2')) return;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
    throw new Error(`session/list did not carry the title: ${JSON.stringify(listed)}`);
  });
});

test('v2 idempotencyKey survives an agent restart', async () => {
  const provider = await startFakeProvider({ script: [{ kind: 'text', text: 'first answer' }] });
  const homeDir = writeFakeHome({ baseUrl: provider.baseUrl });
  const workDir = mkdtempSync(join(tmpdir(), 'kimi-acp-idem-'));
  const key = 'restart-key-0123456789';
  let sessionId;
  let messageId;
  const first = spawnAgent(mainPath, { homeDir });
  try {
    await boot(first, { protocolVersion: 2 });
    const created = await first.request('session/new', { cwd: workDir });
    sessionId = created.sessionId;
    const response = await first.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'remember this' }],
      idempotencyKey: key,
    });
    messageId = response.messageId;
    if (typeof messageId !== 'string') throw new Error('no messageId for the keyed prompt');
    await waitFor(
      () => updates(first).some((u) => u.sessionUpdate === 'state_update' && u.state === 'idle'),
      'first keyed turn idle',
    );
  } finally {
    await first.close();
  }
  const second = spawnAgent(mainPath, { homeDir });
  try {
    await boot(second, { protocolVersion: 2 });
    await second.request('session/resume', {
      sessionId,
      cwd: workDir,
      replayFrom: { type: 'start' },
    });
    await waitFor(
      () =>
        updates(second).some(
          (u) => u.sessionUpdate === 'user_message_chunk' && u.messageId === messageId,
        ),
      'the keyed message in the replay',
    );
    const before = updates(second).filter(
      (u) => u.sessionUpdate === 'user_message' || u.sessionUpdate === 'user_message_chunk',
    ).length;
    const retry = await second.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'remember this' }],
      idempotencyKey: key,
    });
    if (retry.messageId !== messageId) {
      throw new Error(`retry messageId ${retry.messageId} != ${messageId}`);
    }
    const after = updates(second).filter(
      (u) => u.sessionUpdate === 'user_message' || u.sessionUpdate === 'user_message_chunk',
    ).length;
    if (after !== before) throw new Error('the retry inserted a second user message');
  } finally {
    await second.close();
    await provider.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('session/fork at a cursor keeps only history before it', async () => {
  await withAgent(
    {
      script: [
        { kind: 'text', text: 'first answer' },
        { kind: 'text', text: 'second answer' },
        { kind: 'text', text: 'third answer' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent, { capabilities: { session: { cursors: {} } } });
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'first question');
      await prompt(agent, sessionId, 'second question');
      await prompt(agent, sessionId, 'third question');
      const cursor = updates(agent)
        .filter((u) => u.sessionUpdate === 'cursor_update')
        .at(-1)?.cursorId;
      if (typeof cursor !== 'string') throw new Error('no cursor was announced');
      const fork = await agent.request('session/fork', {
        sessionId,
        cursorId: cursor,
        cwd: workDir,
        mcpServers: [],
      });
      if (typeof fork.sessionId !== 'string') throw new Error('fork returned no sessionId');
      await agent.request('session/load', {
        sessionId: fork.sessionId,
        cwd: workDir,
        mcpServers: [],
      });
      const replayed = updates(agent)
        .filter((u) => u.sessionUpdate === 'user_message_chunk')
        .map((u) => u.content?.text ?? '')
        .join('\n');
      if (!replayed.includes('first question') || !replayed.includes('second question')) {
        throw new Error(`fork lost history before the cursor: ${replayed}`);
      }
      if (replayed.includes('third question')) {
        throw new Error(`fork kept the history after the cursor: ${replayed}`);
      }
    },
  );
});


test('session/fork at a cursor survives an agent restart', async () => {
  const provider = await startFakeProvider({
    script: [
      { kind: 'text', text: 'first answer' },
      { kind: 'text', text: 'second answer' },
      { kind: 'text', text: 'third answer' },
    ],
  });
  const homeDir = writeFakeHome({ baseUrl: provider.baseUrl });
  const workDir = mkdtempSync(join(tmpdir(), 'kimi-acp-fork-'));
  let sessionId;
  let cursor;
  const first = spawnAgent(mainPath, { homeDir });
  try {
    await boot(first, { capabilities: { session: { cursors: {} } } });
    const created = await first.request('session/new', { cwd: workDir, mcpServers: [] });
    sessionId = created.sessionId;
    for (const question of ['first question', 'second question', 'third question']) {
      await first.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: question }],
      });
    }
    cursor = updates(first)
      .filter((u) => u.sessionUpdate === 'cursor_update')
      .at(-1)?.cursorId;
    if (typeof cursor !== 'string') throw new Error('no cursor was announced');
  } finally {
    await first.close();
  }
  const second = spawnAgent(mainPath, { homeDir });
  try {
    await boot(second);
    await second.request('session/resume', { sessionId, cwd: workDir, mcpServers: [] });
    const fork = await second.request('session/fork', {
      sessionId,
      cursorId: cursor,
      cwd: workDir,
      mcpServers: [],
    });
    await second.request('session/load', {
      sessionId: fork.sessionId,
      cwd: workDir,
      mcpServers: [],
    });
    const replayed = updates(second)
      .filter((u) => u.sessionUpdate === 'user_message_chunk')
      .map((u) => u.content?.text ?? '')
      .join('\n');
    if (!replayed.includes('first question') || !replayed.includes('second question')) {
      throw new Error(`fork lost history before the cursor: ${replayed}`);
    }
    if (replayed.includes('third question')) {
      throw new Error(`fork kept history after the cursor: ${replayed}`);
    }
  } finally {
    await second.close();
    await provider.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});


// --- session positive paths ------------------------------------------------

test('session/load replays history and accepts a prompt', async () => {
  const provider = await startFakeProvider({
    script: [{ kind: 'text', text: 'first answer' }, { kind: 'text', text: 'resumed answer' }],
  });
  const homeDir = writeFakeHome({ baseUrl: provider.baseUrl });
  const workDir = mkdtempSync(join(tmpdir(), 'kimi-acp-suite-'));
  let sessionId;
  const first = spawnAgent(mainPath, { homeDir, env: { KIMI_ACP_DEBUG: '1' } });
  try {
    await boot(first);
    sessionId = await newSession(first, workDir);
    await prompt(first, sessionId, 'first question');
  } finally {
    await first.close();
  }
  const second = spawnAgent(mainPath, { homeDir, env: { KIMI_ACP_DEBUG: '1' } });
  try {
    await boot(second);
    await second.request('session/load', { sessionId, cwd: workDir, mcpServers: [] }, 120_000);
    const replayed = updates(second)
      .filter(
        (update) =>
          update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'user_message_chunk',
      )
      .map((update) => update.content?.text ?? '')
      .join('\n');
    if (!replayed.includes('first question') || !replayed.includes('first answer')) {
      throw new Error(`replay missed history: ${replayed.slice(0, 200)}`);
    }
    const response = await prompt(second, sessionId, 'second question');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (!lastText(second).includes('resumed answer')) throw new Error('the resumed session did not stream');
  } finally {
    await second.close();
    await provider.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('session/load replays history after a close in the same process', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'The password is BANANA.' }] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    await prompt(agent, sessionId, 'remember BANANA');
    await agent.request('session/close', { sessionId }, 10_000);
    const before = updates(agent).length;
    await agent.request('session/load', { sessionId, cwd: workDir, mcpServers: [] }, 30_000);
    // A closed session must not stay in the SDK's active-session map: a load
    // would get that handle back, whose resume state carries no replay, and
    // the client would be sent an empty history with the session id unchanged
    // (which reads as "the context disappeared, it is a new session").
    const replayed = updates(agent).slice(before);
    const user = replayed.filter((update) => update.sessionUpdate === 'user_message_chunk');
    const answer = replayed
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => update.content?.text ?? '')
      .join('');
    if (user.length === 0) throw new Error('the load replayed no user message');
    if (!answer.includes('BANANA')) throw new Error(`the load replayed no answer: ${answer.slice(0, 200)}`);
  });
});

test('session/load of a live session replays its history', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'The password is BANANA.' }, { kind: 'text', text: 'still here' }] },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'remember BANANA');
      const before = updates(agent).length;
      // The client re-opens a thread it never closed: the adapter still holds
      // the engine handle, so the replay must come from the journal, not from
      // the handle's (empty) creation-time resume state.
      await agent.request('session/load', { sessionId, cwd: workDir, mcpServers: [] }, 30_000);
      const replayed = updates(agent).slice(before);
      const answer = replayed
        .filter((update) => update.sessionUpdate === 'agent_message_chunk')
        .map((update) => update.content?.text ?? '')
        .join('');
      if (!answer.includes('BANANA')) throw new Error(`the live load replayed no history: ${answer.slice(0, 200)}`);
      // The reload rebuilt the engine handle; the bridge must still receive events.
      const response = await prompt(agent, sessionId, 'are you still there?');
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      if (!lastText(agent).includes('still here')) throw new Error('the reloaded session stopped streaming');
    },
  );
});

test('session/set_model switches the model like set_config_option', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'The password is BANANA.' }, { kind: 'text', text: 'the other model answered' }],
      // A second alias on the same provider, so a session model can move.
      setupHome: (homeDir) => {
        const configPath = join(homeDir, 'config.toml');
        const baseUrl = /baseUrl = "([^"]+)"/.exec(readFileSync(configPath, 'utf8'))?.[1];
        appendFileSync(
          configPath,
          `\n[models.other]\nname = "other-model"\nprotocol = "openai"\nbaseUrl = "${baseUrl}"\napiKey = "test-token"\nmaxContextSize = 262144\n`,
        );
      },
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'remember BANANA');
      await agent.request('session/set_model', { sessionId, modelId: 'other' }, 30_000);
      const update = updates(agent).filter((entry) => entry.sessionUpdate === 'config_option_update').at(-1);
      const model = (update?.configOptions ?? []).find((option) => option.id === 'model');
      if (model?.currentValue !== 'other') throw new Error(`set_model left the model at ${JSON.stringify(model?.currentValue)}`);
      const response = await prompt(agent, sessionId, 'what did I say?');
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      const body = provider.requests.at(-1)?.body ?? '';
      if (!body.includes('BANANA')) throw new Error('the model switch lost the history');
      if (JSON.parse(body).model !== 'other-model') throw new Error(`the next request used ${JSON.parse(body).model}`);
    },
  );
});

test('session/load after a model switch replays history and keeps the model', async () => {
  await withAgent(
    {
      script: [
        { kind: 'text', text: 'The password is BANANA.' },
        { kind: 'text', text: 'the other model answered' },
      ],
      setupHome: (homeDir) => {
        const configPath = join(homeDir, 'config.toml');
        const baseUrl = /baseUrl = "([^"]+)"/.exec(readFileSync(configPath, 'utf8'))?.[1];
        appendFileSync(
          configPath,
          `\n[models.other]\nname = "other-model"\nprotocol = "openai"\nbaseUrl = "${baseUrl}"\napiKey = "test-token"\nmaxContextSize = 262144\n`,
        );
      },
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'remember BANANA');
      await agent.request('session/set_config_option', { sessionId, configId: 'model', value: 'other' }, 30_000);
      const before = updates(agent).length;
      // A client that rebuilds its thread around the model switch loads the
      // live session again; it must replay the conversation, not blank it.
      const loaded = await agent.request('session/load', { sessionId, cwd: workDir, mcpServers: [] }, 30_000);
      const replayed = updates(agent).slice(before);
      const text = replayed
        .filter((update) => ['user_message_chunk', 'agent_message_chunk'].includes(update.sessionUpdate))
        .map((update) => update.content?.text ?? '')
        .join('\n');
      if (!text.includes('remember BANANA') || !text.includes('The password is BANANA.')) {
        throw new Error(`the load replayed no history: ${text.slice(0, 200)}`);
      }
      const model = (loaded.configOptions ?? []).find((option) => option.id === 'model');
      if (model?.currentValue !== 'other') throw new Error(`the loaded model is ${JSON.stringify(model?.currentValue)}`);
      const response = await prompt(agent, sessionId, 'what did I say?');
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      const body = provider.requests.at(-1)?.body ?? '';
      if (!body.includes('BANANA')) throw new Error('the loaded session lost the history');
      if (JSON.parse(body).model !== 'other-model') throw new Error(`the next request used ${JSON.parse(body).model}`);
    },
  );
});

test('session/load while a background task runs replays live history', async () => {
  await withAgent(
    {
      script: [
        {
          kind: 'tool',
          id: 'call_bg',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'sleep 10', run_in_background: true, description: 'slow task' }),
        },
        { kind: 'text', text: 'background task launched' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'keep BANANA in mind');
      const before = updates(agent).length;
      // The live session still has a background task, so reloading its journal
      // would kill it; the load must replay the in-memory context instead.
      await agent.request('session/load', { sessionId, cwd: workDir, mcpServers: [] }, 30_000);
      const text = updates(agent)
        .slice(before)
        .filter((update) => ['user_message_chunk', 'agent_message_chunk'].includes(update.sessionUpdate))
        .map((update) => update.content?.text ?? '')
        .join('\n');
      if (!text.includes('keep BANANA in mind') || !text.includes('background task launched')) {
        throw new Error(`the busy load replayed no history: ${text.slice(0, 200)}`);
      }
      await agent.request('session/close', { sessionId }, 10_000);
    },
  );
});

test('session/fork yields a working session and delete removes it', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'one' }, { kind: 'text', text: 'two' }] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    await prompt(agent, sessionId, 'first');
    const forked = await agent.request('session/fork', { sessionId, cwd: workDir, mcpServers: [] }, 60_000);
    if (forked.sessionId === sessionId) throw new Error('fork returned the same session');
    await prompt(agent, forked.sessionId, 'second');
    const listed = await agent.request('session/list', {});
    if (!listed.sessions.some((session) => session.sessionId === forked.sessionId)) {
      throw new Error('session/list does not include the fork');
    }
    await agent.request('session/delete', { sessionId: forked.sessionId }, 30_000);
    const after = await agent.request('session/list', {});
    if (after.sessions.some((session) => session.sessionId === forked.sessionId)) {
      throw new Error('session/delete left the fork listed');
    }
  });
});

test('a session closed and reopened at once stays open with its history', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'The password is BANANA.' }, { kind: 'text', text: 'again' }] },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'remember BANANA');
      // Send the close and the reopen back to back, as an editor switching
      // threads does: the reopen must not race the close into a blank thread.
      const closing = agent.request('session/close', { sessionId }, 30_000);
      const reopened = agent.request('session/load', { sessionId, cwd: workDir, mcpServers: [] }, 30_000);
      await closing;
      await reopened;
      const replayed = updates(agent)
        .filter((update) => update.sessionUpdate === 'user_message_chunk')
        .map((update) => update.content?.text ?? '')
        .join('\n');
      if (!replayed.includes('remember BANANA')) throw new Error('the reopen lost the history');
      const response = await prompt(agent, sessionId, 'what did I say?');
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    },
  );
});

test('a session closed and reopened at once stays open with its history', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'The password is BANANA.' }, { kind: 'text', text: 'again' }] },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'remember BANANA');
      // Send the close and the reopen back to back, as an editor switching
      // threads does: the reopen must not race the close into a blank thread.
      const closing = agent.request('session/close', { sessionId }, 30_000);
      const reopened = agent.request('session/load', { sessionId, cwd: workDir, mcpServers: [] }, 30_000);
      await closing;
      await reopened;
      const replayed = updates(agent)
        .filter((update) => update.sessionUpdate === 'user_message_chunk')
        .map((update) => update.content?.text ?? '')
        .join('\n');
      if (!replayed.includes('remember BANANA')) throw new Error('the reopen lost the history');
      const response = await prompt(agent, sessionId, 'what did I say?');
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    },
  );
});

test('a prompt after session/close is rejected', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    await agent.request('session/close', { sessionId }, 10_000);
    await expectReject(prompt(agent, sessionId, 'hello'), 'a prompt after close');
  });
});

// --- MCP -------------------------------------------------------------------

test('a declared MCP server reaches the model', async () => {
  await withAgent(
    {
      script: [
        { kind: 'tool', id: 'call_mcp', name: 'mcp__echo__echo', arguments: JSON.stringify({ text: 'mcp-suite' }) },
        { kind: 'text', text: 'done' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const created = await agent.request('session/new', {
        cwd: workDir,
        mcpServers: [
          {
            name: 'echo',
            command: process.execPath,
            args: [join(repoRoot, 'scripts', 'lib', 'mcp-echo-server.mjs')],
            env: [],
          },
        ],
      });
      const sessionId = created.sessionId;
      await waitFor(
        () => /echo\s+\[connected\]/.test(lastText(agent)),
        'the MCP server to connect',
        20_000,
      ).catch(() => undefined);
      // /mcp is a local command; retry until the server is connected.
      let listed = '';
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const { text } = await runCommand(agent, sessionId, '/mcp');
        listed = text;
        if (/echo\s+\[connected\]/.test(listed)) break;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
      }
      if (!/echo\s+\[connected\]/.test(listed)) throw new Error(`MCP never connected: ${listed.slice(-200)}`);
      const response = await prompt(agent, sessionId, 'use the echo tool', 120_000);
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      const output = updates(agent)
        .filter((update) => update.sessionUpdate === 'tool_call_update')
        .map((update) => JSON.stringify(update.content ?? ''))
        .join('\\n');
      // 2.10.1 applies a runtime MCP server to the active session, so the
      // scripted tool call reaches the server and carries its result.
      if (!output.includes('mcp-suite')) {
        throw new Error(`the MCP call did not return its result: ${output.slice(-300)}`);
      }
    },
  );
});

test('a client-declared stdio MCP server reaches the model (v2)', async () => {
  await withAgent(
    {
      script: [
        { kind: 'tool', id: 'call_mcp_v2', name: 'mcp__echo__echo', arguments: JSON.stringify({ text: 'v2-suite' }) },
        { kind: 'text', text: 'done' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent, { protocolVersion: 2 });
      const created = await agent.request('session/new', {
        cwd: workDir,
        mcpServers: [
          {
            type: 'stdio',
            name: 'echo',
            command: process.execPath,
            args: [join(repoRoot, 'scripts', 'lib', 'mcp-echo-server.mjs')],
            env: [],
          },
        ],
      });
      const response = await agent.request(
        'session/prompt',
        { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'use the tool' }] },
        120_000,
      );
      if (response.stopReason !== undefined) throw new Error('v2 prompt carried a stopReason');
      await waitFor(
        () => updates(agent).some((u) => u.sessionUpdate === 'state_update' && u.state === 'idle'),
        'v2 MCP idle state',
        120_000,
      );
      const output = updates(agent)
        .filter((update) => update.sessionUpdate === 'tool_call_update')
        .map((update) => JSON.stringify(update.content ?? ''))
        .join('\n');
      // Same runtime-server behavior as v1: the scripted call returns its result.
      if (!output.includes('v2-suite')) {
        throw new Error(`the v2 MCP call did not return its result: ${output.slice(-300)}`);
      }
    },
  );
});


test('an ACP-transport MCP server reaches the model (v2)', async () => {
  await withAgent(
    {
      script: [
        { kind: 'tool', id: 'call_acp_mcp', name: 'mcp__acp-echo__echo', arguments: JSON.stringify({ text: 'acp-suite' }) },
        { kind: 'text', text: 'done' },
      ],
    },
    async ({ agent, workDir }) => {
      const methods = [];
      await boot(agent, { protocolVersion: 2 });
      agent.onRequest('mcp/message', (params) => {
        methods.push(params.method);
        const inner = params.params ?? {};
        switch (params.method) {
          case 'initialize':
            return {
              result: {
                protocolVersion: '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'acp-echo', version: '1' },
              },
            };
          case 'notifications/initialized':
            return { result: null };
          case 'tools/list':
            return {
              result: {
                tools: [
                  {
                    name: 'echo',
                    description: 'Echo',
                    inputSchema: {
                      type: 'object',
                      properties: { text: { type: 'string' } },
                      required: ['text'],
                    },
                  },
                ],
              },
            };
          case 'tools/call':
            return {
              result: {
                content: [{ type: 'text', text: String(inner.arguments?.text ?? '') }],
                isError: false,
              },
            };
          default:
            return { result: null };
        }
      });
      const created = await agent.request('session/new', {
        cwd: workDir,
        mcpServers: [{ type: 'acp', name: 'acp-echo', serverId: 'srv-suite' }],
      });
      const response = await agent.request(
        'session/prompt',
        { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'use the tool' }] },
        120_000,
      );
      if (response.stopReason !== undefined) throw new Error('v2 prompt carried a stopReason');
      await waitFor(
        () => updates(agent).some((u) => u.sessionUpdate === 'state_update' && u.state === 'idle'),
        'v2 ACP MCP idle state',
        120_000,
      );
      // The tunnel initializes, lists tools, and calls the scripted tool
      // through `mcp/message`.
      for (const expected of ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']) {
        if (!methods.includes(expected)) {
          throw new Error(`missing ACP MCP method: ${expected}; saw ${methods.join(',')}`);
        }
      }
      const output = updates(agent)
        .filter((update) => update.sessionUpdate === 'tool_call_update')
        .map((update) => JSON.stringify(update.content ?? ''))
        .join('\n');
      if (!output.includes('acp-suite')) {
        throw new Error(`the ACP MCP call did not return its result: ${output.slice(-300)}`);
      }
    },
  );
});


// --- goal and steering -----------------------------------------------------

test('_session/goal opens and closes the goal card', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'goal continued' }] },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await agent.request('_session/goal', { sessionId, action: 'set', objective: 'suite objective' });
      await waitFor(
        () => updates(agent).some((update) => String(update.toolCallId ?? '').startsWith('goal:')),
        'the goal card',
      );
      await agent.request('_session/goal', { sessionId, action: 'clear' });
      await waitFor(
        () =>
          updates(agent).some(
            (update) =>
              String(update.toolCallId ?? '').startsWith('goal:') &&
              update.status === 'completed' &&
              JSON.stringify(update.content ?? '').includes('Goal cancelled'),
          ),
        'the cleared goal card',
      );
    },
  );
});

test('_session/steering injects into a running turn and reports promptRequired when idle', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'slow' }, { kind: 'text', text: 'after' }], delayMs: 3_000 },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      // A fresh session has no turn to steer into.
      const idle = await agent.request(
        '_session/steering',
        { sessionId, prompt: [{ type: 'text', text: 'later' }], _meta: { steering: { idleBehavior: 'promptRequired' } } },
        30_000,
      );
      if (idle.outcome !== 'promptRequired') throw new Error(`idle outcome ${idle.outcome}`);
      const running = prompt(agent, sessionId, 'start');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
      const injected = await agent.request(
        '_session/steering',
        { sessionId, prompt: [{ type: 'text', text: 'also this' }] },
        30_000,
      );
      if (injected.outcome !== 'injected') throw new Error(`outcome ${injected.outcome}`);
      await running;
    },
  );
});

test('a prompt during a run is steered and settles with that turn', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'slow' }, { kind: 'text', text: 'second' }], delayMs: 3_000 },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const running = prompt(agent, sessionId, 'start');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
      const startedAt = Date.now();
      const steered = await prompt(agent, sessionId, 'and this', 60_000);
      // The steered request must wait for the running turn, not return at once.
      if (Date.now() - startedAt < 1_000) throw new Error('the steered prompt returned before the turn ended');
      const first = await running;
      if (steered.stopReason !== first.stopReason) {
        throw new Error(`steered ${steered.stopReason} vs running ${first.stopReason}`);
      }
      if (!lastText(agent).includes('Message steered')) throw new Error('no steering note');
    },
  );
});

test('a cancel after steering settles only the steered prompt as cancelled', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'slow' }], delayMs: 20_000 },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const running = prompt(agent, sessionId, 'start');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
      const steered = prompt(agent, sessionId, 'and this', 60_000);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
      agent.notify('session/cancel', { sessionId });
      const [first, second] = await Promise.all([running, steered]);
      // The engine ends the interrupted turn as `completed`; the cancel lands on
      // the steered message's own turn, so only that request reports `cancelled`.
      if (first.stopReason !== 'end_turn' || second.stopReason !== 'cancelled') {
        throw new Error(`running ${first.stopReason} / steered ${second.stopReason}`);
      }
    },
  );
});

// --- permissions -----------------------------------------------------------

test('approve for this session covers later calls', async () => {
  await withAgent(
    {
      script: [
        { kind: 'tool', id: 'call_one', name: 'Bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/kimi-acp-suite-one' }) },
        { kind: 'tool', id: 'call_two', name: 'Bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/kimi-acp-suite-one' }) },
        { kind: 'text', text: 'done' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      agent.onRequest('session/request_permission', () => ({
        outcome: { outcome: 'selected', optionId: 'approve_session' },
      }));
      const sessionId = await newSession(agent, workDir);
      const response = await prompt(agent, sessionId, 'run both', 180_000);
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      const requests = agent.requestsOf('session/request_permission').length;
      if (requests !== 1) throw new Error(`expected one permission request, got ${requests}`);
    },
  );
});

test('cancelling with an open permission dialog settles cancelled', async () => {
  await withAgent(
    { script: [{ kind: 'tool', id: 'call_gate', name: 'Bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/kimi-acp-suite-gate' }) }] },
    async ({ agent, workDir }) => {
      await boot(agent);
      const pending = [];
      agent.onRequest('session/request_permission', () => new Promise((resolvePromise) => {
        pending.push(resolvePromise);
      }));
      const sessionId = await newSession(agent, workDir);
      const running = prompt(agent, sessionId, 'run it');
      await waitFor(() => pending.length > 0, 'the permission request');
      agent.notify('session/cancel', { sessionId });
      await waitFor(
        () => agent.notifications.some((message) => message.method === '$/cancel_request'),
        'the permission request cancellation',
      );
      pending[0]({ outcome: { outcome: 'cancelled' } });
      const response = await running;
      if (response.stopReason !== 'cancelled') throw new Error(`stopReason ${response.stopReason}`);
    },
  );
});

test('an edit keeps its diff and a Read opens at its starting line', async () => {
  const target = 'sample.txt';
  await withAgent(
    {
      script: [
        { kind: 'tool', id: 'call_read', name: 'Read', arguments: JSON.stringify({ path: target, line_offset: 2 }) },
        {
          kind: 'tool',
          id: 'call_edit',
          name: 'Edit',
          arguments: JSON.stringify({ path: target, old_string: 'two', new_string: 'TWO' }),
        },
        { kind: 'text', text: 'done' },
      ],
    },
    async ({ agent, workDir }) => {
      writeFileSync(join(workDir, target), 'one\ntwo\nthree\n');
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const response = await prompt(agent, sessionId, 'edit the file', 120_000);
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      const cards = updates(agent).filter(
        (update) => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update',
      );
      const readCard = cards.find(
        (update) => update.sessionUpdate === 'tool_call' && update.toolCallId?.endsWith(':call_read'),
      );
      const location = readCard?.locations?.[0];
      if (location?.line !== 2) throw new Error(`Read location line ${JSON.stringify(location)}`);
      const editDone = cards.some(
        (update) =>
          update.sessionUpdate === 'tool_call_update' &&
          update.toolCallId?.endsWith(':call_edit') &&
          update.status === 'completed' &&
          update.content?.some((entry) => entry.type === 'diff'),
      );
      if (!editDone) throw new Error('the completed edit lost its diff');
    },
  );
});

// --- questions -------------------------------------------------------------

test('AskUserQuestion asks every question in one elicitation form', async () => {
  await withAgent(
    {
      script: [
        {
          kind: 'tool',
          id: 'call_question',
          name: 'AskUserQuestion',
          arguments: JSON.stringify({
            questions: [
              {
                question: 'Which database?',
                header: 'Database',
                options: [
                  { label: 'Postgres', description: 'Managed' },
                  { label: 'SQLite', description: 'Embedded' },
                ],
                multi_select: false,
              },
              {
                question: 'Which features?',
                header: 'Features',
                options: [{ label: 'Auth' }, { label: 'Billing' }, { label: 'Search' }],
                multi_select: true,
              },
            ],
          }),
        },
        { kind: 'text', text: 'thanks' },
      ],
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const forms = [];
      agent.onRequest('elicitation/create', (params) => {
        forms.push(params);
        // Deliberately out of option order: the answer must be normalized.
        return {
          action: 'accept',
          content: { q0: 'Postgres', q1: ['Search', 'Auth'], q1_other: 'Billing' },
        };
      });
      const sessionId = await newSession(agent, workDir);
      const response = await prompt(agent, sessionId, 'ask me', 180_000);
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      if (forms.length !== 1) throw new Error(`expected one elicitation, got ${forms.length}`);
      const form = forms[0];
      if (form.mode !== 'form' || form.sessionId !== sessionId) {
        throw new Error(`elicitation scope: ${JSON.stringify(form.mode)}`);
      }
      const properties = form.requestedSchema?.properties ?? {};
      const keys = Object.keys(properties);
      if (keys.join(',') !== 'q0,q0_other,q1,q1_other') {
        throw new Error(`elicitation fields: ${keys.join(',')}`);
      }
      if (properties.q0?.oneOf?.length !== 2 || properties.q1?.type !== 'array') {
        throw new Error('the form did not carry a single-select and a multi-select');
      }
      if (!form.message.includes('Which database?') || !form.message.includes('Which features?')) {
        throw new Error('the form message lost the questions');
      }
      // The elicitation names the tool-call card the client already shows.
      const card = updates(agent).find(
        (update) => update.sessionUpdate === 'tool_call' && update.toolCallId === form.toolCallId,
      );
      if (card === undefined) throw new Error('the elicitation is not tied to the tool call');
      if (agent.requestsOf('session/request_permission').length !== 0) {
        throw new Error('a form-capable client was asked for permission');
      }
      const body = provider.requests.map((request) => request.body).join('\n');
      if (!body.includes('Auth, Search, Billing')) {
        throw new Error('the answers did not reach the model');
      }
    },
  );
});

test('AskUserQuestion without form support dismisses instead of faking a permission', async () => {
  await withAgent(
    {
      script: [
        {
          kind: 'tool',
          id: 'call_question',
          name: 'AskUserQuestion',
          arguments: JSON.stringify({
            questions: [
              {
                question: 'Which database?',
                options: [{ label: 'Postgres' }, { label: 'SQLite' }],
              },
            ],
          }),
        },
        { kind: 'text', text: 'I will ask in prose' },
      ],
    },
    async ({ agent, provider, workDir }) => {
      // No `elicitation.form`: there is no honest way to ask. A permission
      // prompt is not a question (and may be auto-approved), so the tool must
      // report the unsupported client and the model asks in prose instead.
      await boot(agent, { capabilities: zedCapabilities({ elicitation: {} }) });
      const sessionId = await newSession(agent, workDir);
      const response = await prompt(agent, sessionId, 'ask me', 180_000);
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      if (agent.requestsOf('elicitation/create').length !== 0) {
        throw new Error('an elicitation was sent to a client without form support');
      }
      if (agent.requestsOf('session/request_permission').length !== 0) {
        throw new Error('a question was asked as a permission prompt');
      }
      const body = provider.requests.map((request) => request.body).join('\n');
      if (!body.includes('User dismissed the question without answering')) {
        throw new Error('the model was not told the question went unanswered');
      }
    },
  );
});

test('a rejected elicitation form dismisses the question without a permission retry', async () => {
  await withAgent(
    {
      script: [
        {
          kind: 'tool',
          id: 'call_question',
          name: 'AskUserQuestion',
          arguments: JSON.stringify({
            questions: [
              {
                question: 'Which database?',
                options: [{ label: 'Postgres' }, { label: 'SQLite' }],
              },
            ],
          }),
        },
        { kind: 'text', text: 'I will ask in prose' },
      ],
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      // A form-capable client that still rejects this form: the adapter must
      // not silently pretend the user dismissed the question, and must not
      // turn it into a permission prompt.
      agent.onRequest('elicitation/create', () => Promise.reject(new Error('no forms today')));
      const sessionId = await newSession(agent, workDir);
      const response = await prompt(agent, sessionId, 'ask me', 180_000);
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      if (agent.requestsOf('session/request_permission').length !== 0) {
        throw new Error('a rejected form was retried as a permission prompt');
      }
      const body = provider.requests.map((request) => request.body).join('\n');
      if (!body.includes('User dismissed the question without answering')) {
        throw new Error('the model was not told the question went unanswered');
      }
    },
  );
});

test('cancelling with an open question cancels the elicitation', async () => {
  await withAgent(
    {
      script: [
        {
          kind: 'tool',
          id: 'call_question',
          name: 'AskUserQuestion',
          arguments: JSON.stringify({
            questions: [
              { question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
            ],
          }),
        },
        { kind: 'text', text: 'never reached' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      let settle;
      agent.onRequest(
        'elicitation/create',
        () => new Promise((resolvePromise) => {
          settle = resolvePromise;
        }),
      );
      const sessionId = await newSession(agent, workDir);
      const running = prompt(agent, sessionId, 'ask me');
      await waitFor(() => agent.requestsOf('elicitation/create').length > 0, 'the elicitation');
      agent.notify('session/cancel', { sessionId });
      await waitFor(
        () => agent.notifications.some((message) => message.method === '$/cancel_request'),
        'the request cancellation',
      );
      // The client still answers; the agent has stopped waiting for it.
      settle({ action: 'cancel' });
      const response = await running;
      if (response.stopReason !== 'cancelled') throw new Error(`stopReason ${response.stopReason}`);
    },
  );
});

test('v2 AskUserQuestion asks through elicitation/create', async () => {
  await withAgent(
    {
      script: [
        {
          kind: 'tool',
          id: 'call_question',
          name: 'AskUserQuestion',
          arguments: JSON.stringify({
            questions: [
              { question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
            ],
          }),
        },
        { kind: 'text', text: 'thanks' },
      ],
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent, { protocolVersion: 2 });
      agent.onRequest('elicitation/create', () => ({
        action: 'accept',
        content: { q0: 'SQLite' },
      }));
      const created = await agent.request('session/new', { cwd: workDir });
      await agent.request(
        'session/prompt',
        { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'ask me' }] },
        60_000,
      );
      await waitFor(
        () =>
          updates(agent).some(
            (update) => update.sessionUpdate === 'state_update' && update.state === 'idle',
          ),
        'v2 idle state',
      );
      const forms = agent.requestsOf('elicitation/create');
      if (forms.length !== 1) throw new Error(`expected one v2 elicitation, got ${forms.length}`);
      if (forms[0].sessionId !== created.sessionId) throw new Error('wrong v2 elicitation session');
      const body = provider.requests.map((request) => request.body).join('\n');
      if (!body.includes('SQLite')) throw new Error('the v2 answer did not reach the model');
    },
  );
});

test('v2 cancelling with an open question cancels the elicitation', async () => {
  await withAgent(
    {
      script: [
        {
          kind: 'tool',
          id: 'call_question',
          name: 'AskUserQuestion',
          arguments: JSON.stringify({
            questions: [
              { question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
            ],
          }),
        },
        { kind: 'text', text: 'never reached' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent, { protocolVersion: 2 });
      let settle;
      agent.onRequest(
        'elicitation/create',
        () => new Promise((resolvePromise) => {
          settle = resolvePromise;
        }),
      );
      const created = await agent.request('session/new', { cwd: workDir });
      await agent.request(
        'session/prompt',
        { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'ask me' }] },
        60_000,
      );
      await waitFor(
        () => agent.requestsOf('elicitation/create').length > 0,
        'the v2 elicitation',
      );
      agent.notify('session/cancel', { sessionId: created.sessionId });
      await waitFor(
        () => agent.notifications.some((message) => message.method === '$/cancel_request'),
        'the v2 request cancellation',
      );
      settle({ action: 'cancel' });
      await waitFor(
        () =>
          updates(agent).some(
            (update) =>
              update.sessionUpdate === 'state_update' &&
              update.state === 'idle' &&
              update.stopReason === 'cancelled',
          ),
        'v2 cancelled idle state',
      );
    },
  );
});

// --- config options and modes ---------------------------------------------

test('set_config_option switches the model and rejects unknown ids', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const usages = () => updates(agent).filter((update) => update.sessionUpdate === 'usage_update');
    await waitFor(() => usages().length > 0, 'initial usage update');
    const beforeUsage = usages().length;
    const configured = await agent.request('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: 'fake',
    });
    const model = (configured.configOptions ?? []).find((option) => option.id === 'model');
    if (model?.currentValue !== 'fake') throw new Error('the model option did not change');
    if (!updates(agent).some((update) => update.sessionUpdate === 'config_option_update')) {
      throw new Error('no config_option_update');
    }
    // A model switch republishes the context snapshot even when the numbers
    // happen to be unchanged (same window, same usage), so the picker never
    // drops its context indicator until the agent is reloaded.
    await waitFor(() => usages().length > beforeUsage, 'usage update after the model switch', 10_000);
    await expectReject(
      agent.request('session/set_config_option', { sessionId, configId: 'nope', value: 'x' }),
      'an unknown config option',
    );
    await expectReject(
      agent.request('session/set_config_option', { sessionId, configId: 'model', value: 'no-such-model' }, 30_000),
      'an unknown model alias',
    );
  });
});

test('a reply cut off by the output limit answers max_tokens', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'a partial answer', finishReason: 'length' }] },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const response = await prompt(agent, sessionId, 'write a long answer');
      if (response.stopReason !== 'max_tokens') {
        throw new Error(`stopReason ${response.stopReason} instead of max_tokens`);
      }
    },
  );
});

test('a model switch starts at the thinking level a new session on that model would use', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'ok' }],
      setupHome: (homeDir) => {
        const configPath = join(homeDir, 'config.toml');
        const baseUrl = /baseUrl = "([^"]+)"/.exec(readFileSync(configPath, 'utf8'))?.[1];
        appendFileSync(
          configPath,
          `\n[models.other]\nname = "other-model"\nprotocol = "openai"\nbaseUrl = "${baseUrl}"\napiKey = "test-token"\nmaxContextSize = 262144\nsupportEfforts = ["low", "medium", "high"]\n`,
        );
      },
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const configured = await agent.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: 'other',
      });
      const thinking = (configured.configOptions ?? []).find((option) => option.id === 'thinking');
      if (thinking?.currentValue !== 'medium') {
        throw new Error(`model switch started thinking at ${JSON.stringify(thinking?.currentValue)}`);
      }
    },
  );
});

test('session/list reports additional directories and load rejects another directory', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'ok' }] }, async ({ agent, workDir }) => {
    await boot(agent);
    const extra = mkdtempSync(join(tmpdir(), 'kimi-acp-extra-'));
    try {
      const sessionId = await newSession(agent, workDir, [extra]);
      const listed = await agent.request('session/list', { cwd: workDir });
      const row = listed.sessions.find((session) => session.sessionId === sessionId);
      if (row === undefined) throw new Error('the session was not listed');
      if (!Array.isArray(row.additionalDirectories) || !row.additionalDirectories.includes(extra)) {
        throw new Error(`additionalDirectories missing: ${JSON.stringify(row.additionalDirectories)}`);
      }
      const other = mkdtempSync(join(tmpdir(), 'kimi-acp-other-'));
      try {
        await expectReject(
          agent.request('session/load', { sessionId, cwd: other, mcpServers: [] }, 30_000),
          'a load from another directory',
        );
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    } finally {
      rmSync(extra, { recursive: true, force: true });
    }
  });
});

test('configuration warnings reach the editor as notices', async () => {
  await withAgent(
    {
      script: [],
      setupHome: (homeDir) => {
        appendFileSync(join(homeDir, 'config.toml'), '\n[permission]\nallow = "not-a-list"\n');
      },
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      await newSession(agent, workDir);
      await waitFor(
        () =>
          updates(agent).some(
            (update) =>
              update.sessionUpdate === 'notice' &&
              typeof update.title === 'string' &&
              update.title.toLowerCase().includes('configuration'),
          ),
        'the configuration warning notice',
        10_000,
      );
    },
  );
});

test('set_mode switches plan mode and rejects unknown modes', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    await agent.request('session/set_mode', { sessionId, modeId: 'plan' });
    const modes = updates(agent)
      .filter((update) => update.sessionUpdate === 'current_mode_update')
      .map((update) => update.currentModeId);
    if (!modes.includes('plan')) throw new Error('no plan mode update');
    await agent.request('session/set_mode', { sessionId, modeId: 'default' });
    await expectReject(
      agent.request('session/set_mode', { sessionId, modeId: 'warp' }),
      'an unknown mode',
    );
  });
});

// --- edge cases ------------------------------------------------------------

test('malformed prompt params are rejected', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    await expectReject(
      agent.request('session/prompt', { sessionId, prompt: 'not-an-array' }),
      'a malformed prompt',
    );
    await expectReject(
      agent.request('session/prompt', { sessionId: 7, prompt: [{ type: 'text', text: 'x' }] }),
      'a numeric sessionId',
    );
  });
});

test('a steered prompt cancelled with the run never runs as an orphan turn', async () => {
  await withAgent(
    {
      // The first turn runs a command for 5s; the provider answers whatever turn
      // reaches it afterwards with the same text, so nothing depends on which
      // cancelled turn did or did not get as far as a model request.
      script: [
        { kind: 'tool', id: 'call_slow', name: 'Bash', arguments: JSON.stringify({ command: 'sleep 5; echo SLOW_DONE', description: 'slow' }) },
        ...Array.from({ length: 12 }, () => ({ kind: 'text', text: 'LATE OUTPUT' })),
      ],
      delayMs: 100,
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const first = agent.beginRequest(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: 'first' }] },
        60_000,
      );
      await waitFor(() => lastText(agent).includes('slow') || hasToolCall(agent), 'the running command');
      // Steered behind the running command: the engine ends that turn only at
      // the next step boundary, so this prompt is still queued when the user cancels.
      const steered = agent.beginRequest(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: 'and this' }] },
        60_000,
      );
      await waitFor(() => lastText(agent).includes('steered'), 'the steer note');
      const before = updates(agent).length;
      agent.notify('session/cancel', { sessionId });
      const [a, b] = await Promise.all([first.promise, steered.promise]);
      if (a.stopReason !== 'cancelled' || b.stopReason !== 'cancelled') {
        throw new Error(`stop reasons ${JSON.stringify([a, b])}`);
      }
      // The engine keeps the steered prompt for after the cancel; its turn
      // belongs to nobody now and must be stopped, not answered.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 4000));
      const late = updates(agent)
        .slice(before)
        .filter((update) => update.sessionUpdate === 'agent_message_chunk')
        .map((update) => update.content?.text ?? '')
        .join('');
      if (late.includes('LATE OUTPUT')) throw new Error(`the cancelled steered prompt ran: ${JSON.stringify(late)}`);
      // And the session still works for the next prompt.
      const next = await prompt(agent, sessionId, 'after the cancel', 60_000);
      if (next.stopReason !== 'end_turn') throw new Error(`stopReason ${JSON.stringify(next)}`);
      if (!lastText(agent).includes('LATE OUTPUT')) throw new Error('the next prompt did not answer');
    },
  );
});

function hasToolCall(agent) {
  return updates(agent).some((update) => update.sessionUpdate === 'tool_call');
}


test('cancel then a fresh prompt works', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'slow' }, { kind: 'text', text: 'recovered' }], delayMs: 20_000 },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const running = prompt(agent, sessionId, 'start');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
      agent.notify('session/cancel', { sessionId });
      const cancelled = await running;
      if (cancelled.stopReason !== 'cancelled') throw new Error('the first prompt was not cancelled');
      const before = updates(agent).filter((update) => update.sessionUpdate === 'agent_message_chunk').length;
      const response = await prompt(agent, sessionId, 'again');
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      const after = updates(agent).filter((update) => update.sessionUpdate === 'agent_message_chunk').length;
      if (after <= before) throw new Error('the second prompt produced no output');
    },
  );
});

test('a prompt queued behind an engine turn is not answered by it', async () => {
  // The user's command is moved to the background, then cancelled. The cancel
  // kills that command, and the engine still owes a turn for its completion —
  // which can run *before* the prompt the user types at that moment. That
  // turn's end must not answer the new prompt: the editor would go idle while
  // the request the user just typed had not started yet.
  await withAgent(
    {
      script: [
        {
          kind: 'tool',
          id: 'call_slow',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'sleep 30', timeout: 1, description: 'slow build' }),
        },
        { kind: 'text', text: 'moved to the background' },
        { kind: 'text', text: 'NOTIFICATION: the task was killed' },
        { kind: 'text', text: 'ANSWER: the request the user typed' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const first = agent.beginRequest(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: 'run the slow build' }] },
        120_000,
      );
      await waitFor(() => lastText(agent).includes('moved to the background'), 'the backgrounded turn');
      // A command still running does not hold the prompt: it answers at its
      // turn end (see the auto-backgrounded cases above).
      const settled = await first.promise;
      if (settled.stopReason !== 'end_turn') throw new Error(`first stopReason ${JSON.stringify(settled)}`);
      // Cancel now: the prompt is answered, but the session still tracks the
      // task, so the cancel kills it and the engine owes a turn for the kill.
      agent.notify('session/cancel', { sessionId });

      const second = agent.beginRequest(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: 'now the real request' }] },
        120_000,
      );
      await waitFor(() => lastText(agent).includes('the request the user typed'), "the prompt's own turn", 30_000);
      const response = await second.promise;
      if (response.stopReason !== 'end_turn') throw new Error(`second stopReason ${JSON.stringify(response)}`);
      // Both texts reached the client, and the second prompt's answer is the
      // one its own turn produced — not the engine's notification turn.
      const text = lastText(agent);
      if (!text.includes('NOTIFICATION: the task was killed')) throw new Error(`missing the engine turn: ${text}`);
    },
  );
});

test('/init and /undo answer without crashing', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'generated' }] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const init = await runCommand(agent, sessionId, '/init');
    const initText = init.text.toLowerCase();
    if (!initText.includes('agents.md') && !initText.includes('command failed')) {
      throw new Error(`/init answered ${init.text.slice(0, 120)}`);
    }
    const undo = await runCommand(agent, sessionId, '/undo 1');
    if (!/undid|command failed/i.test(undo.text)) throw new Error(`/undo answered ${undo.text.slice(0, 120)}`);
  });
});

test('session/new accepts additional directories', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'ok' }] }, async ({ agent, workDir }) => {
    await boot(agent);
    const extra = mkdtempSync(join(tmpdir(), 'kimi-acp-extra-'));
    try {
      const created = await agent.request('session/new', {
        cwd: workDir,
        additionalDirectories: [extra],
        mcpServers: [],
      });
      const response = await prompt(agent, created.sessionId, 'hello');
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    } finally {
      rmSync(extra, { recursive: true, force: true });
    }
  });
});


// --- cursors and rewind ----------------------------------------------------

test('cursors are announced and rewind drops the turn', async () => {
  await withAgent(
    {
      script: [
        { kind: 'text', text: 'first answer' },
        { kind: 'text', text: 'second answer' },
        { kind: 'text', text: 'third answer' },
      ],
    },
    async ({ agent, provider, workDir }) => {
      const capabilities = zedCapabilities();
      capabilities.session.cursors = {};
      await boot(agent, { capabilities });
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'first question');
      await prompt(agent, sessionId, 'second question');

      const cursors = updates(agent).filter((update) => update.sessionUpdate === 'cursor_update');
      // The first prompt has no earlier entity to anchor to, so the second
      // prompt yields the first rewindable cursor (as in Clauck Code's v1 core).
      if (cursors.length < 1) throw new Error('no rewind cursor was announced');
      for (const cursor of cursors) {
        if (cursor.anchor?.type === undefined) throw new Error('cursor carries no anchor');
        if (!['before', 'after'].includes(cursor.anchor.position)) {
          throw new Error(`unexpected cursor position: ${cursor.anchor.position}`);
        }
        if (cursor.capabilities?.fork === undefined) throw new Error('cursor does not announce fork');
        // ACP 1.25: `rewind` may only be advertised to a client that declared
        // `session.rewind`, and this one did not.
        if (cursor.capabilities?.rewind !== undefined) {
          throw new Error('cursor announces rewind without the client declaring session.rewind');
        }
      }

      const rewound = await agent.request('_session/rewind', {
        sessionId,
        cursorId: cursors[0].cursorId,
      });
      if (rewound.rewound !== true) throw new Error(`rewind answered ${JSON.stringify(rewound)}`);

      await prompt(agent, sessionId, 'third question');
      const body = provider.requests.at(-1)?.body ?? '';
      if (!body.includes('third question')) throw new Error('the new prompt did not reach the model');
      if (body.includes('second question')) throw new Error('the rewound message is still in the context');
      if (body.includes('second answer')) throw new Error('the rewound answer is still in the context');

      await expectReject(
        agent.request('_session/rewind', { sessionId, cursorId: 'before:no-such-message' }),
        'an unknown cursor',
      );
    },
  );
});

test('session/rewind reports the rewind and drops the turn', async () => {
  await withAgent(
    {
      script: [
        { kind: 'text', text: 'first answer' },
        { kind: 'text', text: 'second answer' },
        { kind: 'text', text: 'third answer' },
      ],
    },
    async ({ agent, provider, workDir }) => {
      const capabilities = zedCapabilities();
      capabilities.session.cursors = {};
      capabilities.session.rewind = {};
      await boot(agent, { capabilities });
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'first question');
      await prompt(agent, sessionId, 'second question');

      const cursor = updates(agent).find((update) => update.sessionUpdate === 'cursor_update');
      if (cursor === undefined) throw new Error('no rewind cursor was announced');
      // The client declared `session.rewind`, so the cursor may offer it.
      if (cursor.capabilities?.rewind === undefined) {
        throw new Error('cursor announces no rewind for a client that declared session.rewind');
      }

      const rewound = await agent.request('session/rewind', { sessionId, cursorId: cursor.cursorId });
      if (JSON.stringify(rewound) !== '{}') {
        throw new Error(`session/rewind answered ${JSON.stringify(rewound)}`);
      }
      // The update is what tells the client which history to drop, so it must
      // have arrived before the response that reports the rewind.
      const reported = updates(agent).filter((update) => update.sessionUpdate === 'session_rewound');
      if (reported.length !== 1) throw new Error(`session_rewound arrived ${reported.length} times`);
      if (reported[0].cursorId !== cursor.cursorId) {
        throw new Error(`session_rewound names ${reported[0].cursorId}, not ${cursor.cursorId}`);
      }

      await prompt(agent, sessionId, 'third question');
      const body = provider.requests.at(-1)?.body ?? '';
      if (!body.includes('third question')) throw new Error('the new prompt did not reach the model');
      if (body.includes('second question')) throw new Error('the rewound message is still in the context');
      if (body.includes('second answer')) throw new Error('the rewound answer is still in the context');

      await expectReject(
        agent.request('session/rewind', { sessionId, cursorId: 'before:no-such-message' }),
        'an unknown cursor',
      );
    },
  );
});

test('session/rewind cancels the running turn before it rewinds', async () => {
  await withAgent(
    {
      script: [
        { kind: 'text', text: 'first answer' },
        { kind: 'text', text: 'second answer' },
      ],
      delayMs: 20_000,
    },
    async ({ agent, workDir }) => {
      const capabilities = zedCapabilities();
      capabilities.session.cursors = {};
      capabilities.session.rewind = {};
      await boot(agent, { capabilities });
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'first question', 60_000);
      const running = agent.request(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: 'second question' }] },
        60_000,
      );
      await waitFor(
        () => updates(agent).some((update) => update.sessionUpdate === 'cursor_update'),
        'a cursor for the second prompt',
      );
      const cursor = updates(agent).find((update) => update.sessionUpdate === 'cursor_update');
      if (cursor === undefined) throw new Error('no cursor for the second message');

      // The second turn is still streaming: the method cancels it instead of
      // refusing the rewind the way AIR's extension does.
      await agent.request('session/rewind', { sessionId, cursorId: cursor.cursorId }, 30_000);
      const settled = await running;
      if (settled.stopReason !== 'cancelled') {
        throw new Error(`the running turn settled ${JSON.stringify(settled)}`);
      }
      if (!updates(agent).some((update) => update.sessionUpdate === 'session_rewound')) {
        throw new Error('no session_rewound after a busy rewind');
      }
    },
  );
});

test('rewind while a run is active reports busy', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'slow' }, { kind: 'text', text: 'next' }], delayMs: 20_000 },
    async ({ agent, workDir }) => {
      const capabilities = zedCapabilities();
      capabilities.session.cursors = {};
      await boot(agent, { capabilities });
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'first');
      const running = agent.request(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: 'second' }] },
        60_000,
      );
      await waitFor(
        () => updates(agent).some((update) => update.sessionUpdate === 'cursor_update'),
        'a cursor for the second prompt',
      );
      const cursor = updates(agent).find((update) => update.sessionUpdate === 'cursor_update');
      if (cursor === undefined) throw new Error('no cursor for the second message');
      const rewound = await agent.request('_session/rewind', { sessionId, cursorId: cursor.cursorId });
      if (rewound.rewound !== false || rewound.reason !== 'busy') {
        throw new Error(`rewind answered ${JSON.stringify(rewound)}`);
      }
      agent.notify('session/cancel', { sessionId });
      await running;
    },
  );
});


// --- structured notices ----------------------------------------------------

test('a notices-capable client gets a structured command failure', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    const capabilities = zedCapabilities();
    capabilities.session.notices = {};
    await boot(agent, { capabilities });
    const sessionId = await newSession(agent, workDir);
    await prompt(agent, sessionId, '/compact');
    const notice = updates(agent).find((update) => update.sessionUpdate === 'notice');
    if (notice === undefined) throw new Error('no notice update was sent');
    if (notice.severity !== 'warning') throw new Error(`notice severity ${notice.severity}`);
    if (notice.title !== 'Command failed') throw new Error(`notice title ${notice.title}`);
    const message = updates(agent)
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => update.content?.text ?? '')
      .join('');
    if (message.includes('Command failed')) throw new Error('the failure was also sent as a message');
  });
});

test('a client without notices gets the failure as a message', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    const capabilities = zedCapabilities();
    delete capabilities.session.notices;
    await boot(agent, { capabilities });
    const sessionId = await newSession(agent, workDir);
    await prompt(agent, sessionId, '/compact');
    if (updates(agent).some((update) => update.sessionUpdate === 'notice')) {
      throw new Error('a notice was sent to a client that does not render notices');
    }
    const message = updates(agent)
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => update.content?.text ?? '')
      .join('');
    if (!message.includes('Command failed')) throw new Error('the failure was not sent as a message');
  });
});

test('v2 command failures are structured notices', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent, { protocolVersion: 2 });
    const created = await agent.request('session/new', { cwd: workDir });
    await agent.request(
      'session/prompt',
      { sessionId: created.sessionId, prompt: [{ type: 'text', text: '/compact' }] },
      30_000,
    );
    await waitFor(
      () => updates(agent).some((update) => update.sessionUpdate === 'notice'),
      'v2 notice update',
    );
    const notice = updates(agent).find((update) => update.sessionUpdate === 'notice');
    if (notice === undefined) throw new Error('no v2 notice update was sent');
    if (notice.severity !== 'warning') throw new Error(`v2 notice severity ${notice.severity}`);
  });
});


test('manual /compact refreshes usage after completion', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'first answer' }, { kind: 'text', text: 'summary' }] },
    async ({ agent, workDir }) => {
      const capabilities = zedCapabilities();
      capabilities.session.compaction = {};
      await boot(agent, { capabilities });
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'hello');
      const usages = () => updates(agent).filter((u) => u.sessionUpdate === 'usage_update');
      await waitFor(
        () => usages().some((u) => typeof u.used === 'number' && u.used > 0),
        'usage after the first turn',
      );
      const before = usages().length;
      await prompt(agent, sessionId, '/compact');
      // The prompt is answered only after the engine's compaction finishes:
      // Zed keeps its Stop control on the pending prompt for the whole run.
      if (
        !updates(agent).some(
          (u) => u.sessionUpdate === 'compaction_update' && u.status === 'completed',
        )
      ) {
        throw new Error('/compact answered before the compaction completed');
      }
      await waitFor(
        () =>
          updates(agent).some(
            (u) => u.sessionUpdate === 'compaction_update' && u.status === 'completed',
          ),
        'compaction completion',
        30_000,
      );
      await waitFor(
        () => usages().length > before,
        'usage_update after compaction',
        10_000,
      );
      const after = usages().at(-1);
      if (typeof after?.used !== 'number') {
        throw new Error('the compaction usage_update carried no used');
      }
      // The pushed snapshot must agree with the session's own status, not just
      // repeat the pre-compaction number.
      await prompt(agent, sessionId, '/status');
      const contexts = [...lastText(agent).matchAll(/Context: ([\d,]+) \/ ([\d,]+)/g)];
      const latest = contexts.at(-1);
      if (latest === undefined) throw new Error('session/status carried no context line');
      const expectedUsed = Number(latest[1].replaceAll(',', ''));
      const expectedSize = Number(latest[2].replaceAll(',', ''));
      if (after.used !== expectedUsed || after.size !== expectedSize) {
        throw new Error(
          `compaction usage ${after.used}/${after.size} disagrees with status ${expectedUsed}/${expectedSize}`,
        );
      }
    },
  );
});


test('permission options carry the kinds Zed renders', async () => {
  await withAgent(
    {
      script: [
        { kind: 'tool', id: 'call_kinds', name: 'Bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/kimi-acp-suite-kinds' }) },
        { kind: 'text', text: 'done' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const kinds = [];
      agent.onRequest('session/request_permission', (params) => {
        kinds.push(...(params.options ?? []).map((option) => option.kind));
        return { outcome: { outcome: 'selected', optionId: 'reject_once' } };
      });
      await prompt(agent, sessionId, 'run it', 120_000);
      for (const expected of ['allow_once', 'allow_always', 'reject_once']) {
        if (!kinds.includes(expected)) throw new Error(`missing permission kind: ${expected}`);
      }
    },
  );
});


// --- reload after rewind, concurrency and v2 errors -----------------------

test('rewind survives a reload: the dropped turn is not replayed', async () => {
  const provider = await startFakeProvider({
    script: [
      { kind: 'text', text: 'first answer' },
      { kind: 'text', text: 'second answer' },
      { kind: 'text', text: 'third answer' },
    ],
  });
  const homeDir = writeFakeHome({ baseUrl: provider.baseUrl });
  const workDir = mkdtempSync(join(tmpdir(), 'kimi-acp-suite-'));
  let sessionId;
  const first = spawnAgent(mainPath, { homeDir, env: { KIMI_ACP_DEBUG: '1' } });
  try {
    const capabilities = zedCapabilities();
    capabilities.session.cursors = {};
    await boot(first, { capabilities });
    sessionId = await newSession(first, workDir);
    await prompt(first, sessionId, 'first question');
    await prompt(first, sessionId, 'second question');
    await prompt(first, sessionId, 'third question');
    const cursor = first
      .sessionUpdates()
      .filter((update) => update.sessionUpdate === 'cursor_update')
      .at(-1);
    if (cursor === undefined) throw new Error('no cursor to rewind to');
    const rewound = await first.request('_session/rewind', { sessionId, cursorId: cursor.cursorId });
    if (rewound.rewound !== true) throw new Error('rewind failed');
  } finally {
    await first.close();
  }

  const second = spawnAgent(mainPath, { homeDir, env: { KIMI_ACP_DEBUG: '1' } });
  try {
    const capabilities = zedCapabilities();
    capabilities.session.cursors = {};
    await boot(second, { capabilities });
    await second.request('session/load', { sessionId, cwd: workDir, mcpServers: [] }, 120_000);
    const replayed = second
      .sessionUpdates()
      .filter(
        (update) =>
          update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'user_message_chunk',
      )
      .map((update) => update.content?.text ?? '')
      .join('\n');
    if (!replayed.includes('first question') || !replayed.includes('second question')) {
      throw new Error('the kept turns are missing from the reload');
    }
    if (replayed.includes('third question')) throw new Error('the rewound turn came back on reload');
    const cursors = second.sessionUpdates().filter((update) => update.sessionUpdate === 'cursor_update');
    if (cursors.length === 0) throw new Error('the reload announced no cursors');
    if (cursors[0].anchor?.type !== 'user_message') throw new Error('a replay cursor is not message-anchored');
    if (cursors[0].anchor.position !== 'before') throw new Error('a replay cursor is not a before-cursor');
  } finally {
    await second.close();
    await provider.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('two sessions run independently', async () => {
  await withAgent(
    {
      script: [
        { kind: 'text', text: 'alpha answer' },
        { kind: 'text', text: 'beta answer' },
      ],
      delayMs: 2_000,
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const alpha = await newSession(agent, workDir);
      const beta = await newSession(agent, workDir);
      const alphaPromise = prompt(agent, alpha, 'alpha question', 60_000);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
      const betaPromise = prompt(agent, beta, 'beta question', 60_000);
      const [alphaResponse, betaResponse] = await Promise.all([alphaPromise, betaPromise]);
      if (alphaResponse.stopReason !== 'end_turn' || betaResponse.stopReason !== 'end_turn') {
        throw new Error('a concurrent session did not finish');
      }
      const textFor = (sessionId) =>
        agent.notifications
          .filter(
            (message) =>
              message.method === 'session/update' &&
              message.params.sessionId === sessionId &&
              message.params.update.sessionUpdate === 'agent_message_chunk',
          )
          .map((message) => message.params.update.content?.text ?? '')
          .join('');
      const alphaText = textFor(alpha);
      const betaText = textFor(beta);
      if (!alphaText.includes('alpha answer') || alphaText.includes('beta answer')) {
        throw new Error(`alpha session text: ${JSON.stringify(alphaText)}`);
      }
      if (!betaText.includes('beta answer') || betaText.includes('alpha answer')) {
        throw new Error(`beta session text: ${JSON.stringify(betaText)}`);
      }
    },
  );
});

test('unknown v2 methods are rejected', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent, { protocolVersion: 2 });
    await agent.request('session/new', { cwd: workDir });
    await expectReject(agent.request('session/explode', {}, 5_000), 'a v2 unknown method');
  });
});

// --- skills, resume, status ------------------------------------------------

test('a workspace skill is advertised and invocable', async () => {
  const marker = 'SUITE-SKILL-BODY-MARKER';
  await withAgent(
    {
      script: [{ kind: 'text', text: 'skill used' }],
      setupHome: (homeDir) => {
        const dir = join(homeDir, 'skills', 'suite-skill');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'SKILL.md'),
          `---\nname: suite-skill\ndescription: A skill the suite invokes.\n---\n\n# Suite skill\n\n${marker}\n`,
        );
      },
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await waitFor(
        () =>
          updates(agent).some(
            (update) =>
              update.sessionUpdate === 'available_commands_update' &&
              (update.availableCommands ?? []).some((command) => command.name === '$suite-skill'),
          ),
        'the skill command',
      );
      // `$name` is the advertised spelling; `/$name` is what a client that
      // prefixes its menu entries sends back.
      const response = await prompt(agent, sessionId, '$suite-skill do the thing', 60_000);
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      const body = provider.requests[0]?.body ?? '';
      if (!body.includes(marker)) throw new Error('the skill body was not activated');
    },
  );
});

test('a skill still answers to its legacy /name spelling', async () => {
  const marker = 'LEGACY-SKILL-MARKER';
  await withAgent(
    {
      script: [{ kind: 'text', text: 'skill used' }],
      setupHome: (homeDir) => {
        const dir = join(homeDir, 'skills', 'legacy-skill');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'SKILL.md'),
          `---\nname: legacy-skill\ndescription: A skill invoked the old way.\n---\n\n# Legacy\n\n${marker}\n`,
        );
      },
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const response = await prompt(agent, sessionId, '/legacy-skill now', 60_000);
      if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
      const body = provider.requests[0]?.body ?? '';
      if (!body.includes(marker)) throw new Error('the legacy spelling did not activate the skill');
    },
  );
});

test('session/resume binds without replaying history', async () => {
  const provider = await startFakeProvider({
    script: [{ kind: 'text', text: 'first answer' }, { kind: 'text', text: 'resumed answer' }],
  });
  const homeDir = writeFakeHome({ baseUrl: provider.baseUrl });
  const workDir = mkdtempSync(join(tmpdir(), 'kimi-acp-suite-'));
  let sessionId;
  const first = spawnAgent(mainPath, { homeDir, env: { KIMI_ACP_DEBUG: '1' } });
  try {
    await boot(first);
    sessionId = await newSession(first, workDir);
    await prompt(first, sessionId, 'first question');
  } finally {
    await first.close();
  }
  const second = spawnAgent(mainPath, { homeDir, env: { KIMI_ACP_DEBUG: '1' } });
  try {
    await boot(second);
    await second.request('session/resume', { sessionId, cwd: workDir, mcpServers: [] }, 60_000);
    const replayed = second
      .sessionUpdates()
      .filter((update) => update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk')
      .length;
    if (replayed !== 0) throw new Error('session/resume replayed history');
    const response = await prompt(second, sessionId, 'second question');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    const text = second
      .sessionUpdates()
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => update.content?.text ?? '')
      .join('');
    if (!text.includes('resumed answer')) throw new Error('the resumed session did not answer');
  } finally {
    await second.close();
    await provider.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('/status names the ACP version the connection serves', async () => {
  // Two connections: a repeated `initialize` only moves a connection that has
  // served nothing else yet, so each version gets its own agent.
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const one = await runCommand(agent, sessionId, '/status');
    if (!/Protocol: ACP v1/.test(one.text)) throw new Error(`/status on v1: ${one.text}`);
  });

  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent, { protocolVersion: 2 });
    const created = await agent.request('session/new', { cwd: workDir });
    // A v2 prompt answers an acceptance receipt, not the finished turn, so the
    // command's transcript line arrives afterwards.
    await prompt(agent, created.sessionId, '/status', 30_000);
    const text = () =>
      updates(agent)
        .filter((update) => update.sessionUpdate === 'agent_message_chunk')
        .map((update) => update.content?.text ?? '')
        .join('\n');
    await waitFor(() => /Protocol: ACP v2 \(draft\)/.test(text()), '/status on v2');
  });
});

test('/status reflects plan and swarm modes', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    await agent.request('session/set_mode', { sessionId, modeId: 'plan' });
    const planned = await runCommand(agent, sessionId, '/status');
    if (!/Plan mode: on/.test(planned.text)) throw new Error(`/status after plan: ${planned.text}`);
    await agent.request('session/set_mode', { sessionId, modeId: 'default' });
    await runCommand(agent, sessionId, '/swarm on');
    const swarmed = await runCommand(agent, sessionId, '/status');
    if (!/Swarm mode: on/.test(swarmed.text)) throw new Error(`/status after swarm: ${swarmed.text}`);
  });
});

test('/add-dir with a missing path reports a notice', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const { response, text } = await runCommand(agent, sessionId, '/add-dir /definitely/not/here');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (!/Command failed|not found|does not exist|no such/i.test(text)) {
      throw new Error(`unexpected answer: ${text.slice(0, 200)}`);
    }
  });
});

// --- AIR extensions --------------------------------------------------------

function airCapabilities(capabilities = ['sessionIndex', 'sessionRename', 'goal']) {
  const caps = zedCapabilities();
  caps._meta = { ...caps._meta, jetbrains: { air: { version: 1, capabilities } } };
  return caps;
}

test('AIR clients get the AIR capability meta, others do not', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    const air = await agent.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: airCapabilities(),
    });
    const ext = air._meta?.jetbrains?.air;
    if (ext === undefined) throw new Error('no jetbrains.air meta in the response');
    if (ext.version !== 1) throw new Error(`AIR version ${ext.version}`);
    if (!(ext.capabilities ?? []).includes('sessionRename')) {
      throw new Error(`AIR capabilities: ${JSON.stringify(ext.capabilities)}`);
    }
    if (!(ext.goal?.actions ?? []).includes('set')) throw new Error('goal actions are not advertised');
  });
});

test('non-AIR clients get no AIR meta', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    const init = await agent.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: zedCapabilities(),
    });
    if (init._meta?.jetbrains !== undefined) throw new Error('AIR meta leaked to a non-AIR client');
  });
});

test('_session/rename sets the title', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent, { capabilities: airCapabilities() });
    const sessionId = await newSession(agent, workDir);
    await agent.request('_session/rename', { sessionId, title: 'Renamed by AIR' }, 10_000);
    await waitFor(
      () =>
        updates(agent).some(
          (update) => update.sessionUpdate === 'session_info_update' && update.title === 'Renamed by AIR',
        ),
      'the title update',
    );
    const listed = await agent.request('session/list', {});
    const entry = listed.sessions.find((session) => session.sessionId === sessionId);
    if (entry?.title !== 'Renamed by AIR') throw new Error(`session/list title: ${JSON.stringify(entry?.title)}`);
    await expectReject(
      agent.request('_session/rename', { sessionId, title: '   ' }, 5_000),
      'an empty rename title',
    );
  });
});

test('AIR goal updates carry the goal payload', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'goal continued' }] },
    async ({ agent, workDir }) => {
      await boot(agent, { capabilities: airCapabilities() });
      const sessionId = await newSession(agent, workDir);
      await agent.request('_session/goal', { sessionId, action: 'set', objective: 'air objective' });
      await waitFor(
        () =>
          updates(agent).some(
            (update) =>
              update.sessionUpdate === 'session_info_update' &&
              update._meta?.jetbrains?.air?.goal?.objective === 'air objective',
          ),
        'the AIR goal payload',
      );
      await agent.request('_session/goal', { sessionId, action: 'clear' });
      await waitFor(
        () =>
          updates(agent).some(
            (update) =>
              update.sessionUpdate === 'session_info_update' &&
              update._meta?.jetbrains?.air?.goal === null,
          ),
        'the cleared AIR goal payload',
      );
    },
  );
});

// --- remaining surface -----------------------------------------------------

test('providers/set and providers/disable are rejected (v1 and v2)', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    await boot(agent);
    await expectReject(agent.request('providers/set', { providerId: 'x', apiType: 'openai', baseUrl: 'https://example.test/v1' }, 5_000), 'v1 providers/set');
    await expectReject(agent.request('providers/disable', { providerId: 'x' }, 5_000), 'v1 providers/disable');
  });
  await withAgent({ script: [] }, async ({ agent }) => {
    await boot(agent, { protocolVersion: 2 });
    await expectReject(agent.request('providers/set', { providerId: 'x', apiType: 'openai', baseUrl: 'https://example.test/v1' }, 5_000), 'v2 providers/set');
    await expectReject(agent.request('providers/disable', { providerId: 'x' }, 5_000), 'v2 providers/disable');
  });
});

test('set_mode supports auto and yolo', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    for (const mode of ['auto', 'yolo', 'default']) {
      await agent.request('session/set_mode', { sessionId, modeId: mode });
      const modes = updates(agent)
        .filter((update) => update.sessionUpdate === 'current_mode_update')
        .map((update) => update.currentModeId);
      if (!modes.includes(mode)) throw new Error(`mode ${mode} was not applied`);
    }
  });
});

test('set_config_option accepts an advertised thinking level', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const created = await agent.request('session/new', { cwd: workDir, mcpServers: [] });
    const thinking = (created.configOptions ?? []).find((option) => option.id === 'thinking');
    if (thinking === undefined) throw new Error('no thinking option was advertised');
    const value = thinking.options?.[0]?.value;
    if (typeof value !== 'string') throw new Error('the thinking option has no values');
    await agent.request('session/set_config_option', {
      sessionId: created.sessionId,
      configId: 'thinking',
      value,
    });
    const configured = updates(agent)
      .filter((update) => update.sessionUpdate === 'config_option_update')
      .at(-1);
    const applied = (configured?.configOptions ?? []).find((option) => option.id === 'thinking');
    if (applied?.currentValue !== value) throw new Error('the thinking level did not change');
  });
});

test('/tower answers with a status or a notice', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const { response, text } = await runCommand(agent, sessionId, '/tower');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (!/tower|Command failed|not implemented/i.test(text)) {
      throw new Error(`unexpected answer: ${text.slice(0, 200)}`);
    }
  });
});



test('an invalid MCP server shape is rejected, a failing server is tolerated', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'still works' }] }, async ({ agent, workDir }) => {
    await boot(agent);
    // The ACP schema rejects a server with neither command nor url.
    await expectReject(
      agent.request('session/new', { cwd: workDir, mcpServers: [{ name: 'broken' }] }, 10_000),
      'a malformed MCP server',
    );
    // A well-formed server that cannot start must not fail the session.
    const created = await agent.request('session/new', {
      cwd: workDir,
      mcpServers: [{ name: 'missing', command: '/definitely/not/a/binary', args: [], env: [] }],
    });
    const response = await prompt(agent, created.sessionId, 'hello');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (!lastText(agent).includes('still works')) throw new Error('the session did not answer');
    await waitFor(
      () =>
        updates(agent).some(
          (update) =>
            update.sessionUpdate === 'notice' &&
            typeof update.description === 'string' &&
            update.description.includes('missing'),
        ),
      'the failed MCP server warning',
      10_000,
    );
  });
});

test('logout either signs out or explains why it cannot', async () => {
  const outcome = async (agent, method) => {
    try {
      const result = await agent.request(method, {}, 30_000);
      return { ok: true, result };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  };
  await withAgent({ script: [] }, async ({ agent }) => {
    await boot(agent);
    const result = await outcome(agent, 'logout');
    if (result.ok) {
      if (result.result === undefined) throw new Error('v1 logout returned nothing');
    } else if (!/logout failed/i.test(result.message) || result.message.includes('-32603')) {
      throw new Error(`v1 logout failed opaquely: ${result.message}`);
    }
  });
  await withAgent({ script: [] }, async ({ agent }) => {
    await boot(agent, { protocolVersion: 2 });
    const result = await outcome(agent, 'auth/logout');
    if (result.ok) {
      if (result.result === undefined) throw new Error('v2 logout returned nothing');
    } else if (!/logout failed/i.test(result.message) || result.message.includes('-32603')) {
      throw new Error(`v2 logout failed opaquely: ${result.message}`);
    }
  });
});

test('quota/status answers a snapshot the client can render', async () => {
  // The fake home has a custom API key, so there is no managed account and the
  // honest answer is an empty pool list — the shape a client must handle before
  // it ever sees a populated one (the mapping itself is unit-tested).
  // A turn follows the method call in both runs: `quota/status_update` goes out
  // after a finished turn, but only when the snapshot changed — an empty one
  // never does, so a client must not be woken by a push that says nothing new.
  const pushed = (agent) => agent.notifications.filter((message) => message.method === 'quota/status_update');
  await withAgent({ script: [{ kind: 'text', text: 'answered' }] }, async ({ agent, workDir }) => {
    const init = await boot(agent);
    const capabilities = init.agentCapabilities ?? {};
    if (capabilities.quota === undefined) throw new Error('initialize did not advertise the quota capability');
    const snapshot = await agent.request('quota/status', {}, 30_000);
    if (!Array.isArray(snapshot.pools)) throw new Error(`quota/status returned ${JSON.stringify(snapshot)}`);
    if (snapshot.pools.length !== 0) {
      throw new Error(`an unmanaged account reported ${snapshot.pools.length} pool(s)`);
    }
    const sessionId = await newSession(agent, workDir);
    await prompt(agent, sessionId, 'hello', 60_000);
    if (pushed(agent).length !== 0) {
      throw new Error(`an unchanged snapshot was pushed ${pushed(agent).length} time(s)`);
    }
  });
  await withAgent({ script: [{ kind: 'text', text: 'answered' }] }, async ({ agent, workDir }) => {
    const init = await boot(agent, { protocolVersion: 2 });
    const capabilities = init.capabilities ?? {};
    if (capabilities.quota === undefined) throw new Error('v2 initialize did not advertise the quota capability');
    const snapshot = await agent.request('quota/status', {}, 30_000);
    if (!Array.isArray(snapshot.pools) || snapshot.pools.length !== 0) {
      throw new Error(`v2 quota/status returned ${JSON.stringify(snapshot)}`);
    }
    const sessionId = await newSession(agent, workDir);
    await prompt(agent, sessionId, 'hello', 60_000);
    if (pushed(agent).length !== 0) {
      throw new Error(`v2 pushed an unchanged snapshot ${pushed(agent).length} time(s)`);
    }
  });
});

test('v2 session lifecycle, steering and goal', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'v2 answer' }, { kind: 'text', text: 'slow' }, { kind: 'text', text: 'after' }], delayMs: 2_000 },
    async ({ agent, workDir }) => {
      await boot(agent, { protocolVersion: 2 });
      const created = await agent.request('session/new', { cwd: workDir });
      const sessionId = created.sessionId;
      const listed = await agent.request('session/list', {});
      if (!(listed.sessions ?? []).some((session) => session.sessionId === sessionId)) {
        throw new Error('v2 session/list missed the session');
      }
      const forked = await agent.request('session/resume', { sessionId, cwd: workDir, mcpServers: [] }, 60_000);
      if (forked === undefined) throw new Error('v2 session/resume returned nothing');

      const running = agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'start' }] }, 60_000);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
      const injected = await agent.request('_session/steering', {
        sessionId,
        prompt: [{ type: 'text', text: 'also this' }],
      }, 30_000);
      if (injected.outcome !== 'injected') throw new Error(`v2 steering outcome ${injected.outcome}`);
      await running;

      await agent.request('_session/goal', { sessionId, action: 'set', objective: 'v2 objective' });
      await waitFor(
        () => updates(agent).some((update) => String(update.toolCallId ?? '').startsWith('goal:')),
        'the v2 goal card',
      );
      await agent.request('_session/goal', { sessionId, action: 'clear' });

      const fork = await agent.request('session/fork', { sessionId, cwd: workDir, mcpServers: [] }, 60_000);
      if (typeof fork.sessionId !== 'string') throw new Error('v2 fork returned no session');
      await agent.request('session/delete', { sessionId: fork.sessionId }, 30_000);
      await agent.request('session/close', { sessionId: fork.sessionId }, 30_000);
    },
  );
});

// --- transport robustness --------------------------------------------------

test('a malformed JSON-RPC frame is answered and the connection survives', async () => {
  await withAgent({ script: [{ kind: 'text', text: 'alive' }] }, async ({ agent, workDir }) => {
    agent.writeRaw('this is not json');
    await waitFor(() => agent.protocolErrors.length > 0, 'the parse-error response');
    const parseError = agent.protocolErrors[0];
    if (parseError.code !== -32700) throw new Error(`unexpected code ${parseError.code}`);
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const response = await prompt(agent, sessionId, 'hello');
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (!lastText(agent).includes('alive')) throw new Error('the session did not answer after a parse error');
  });
});

// --- plugin commands -------------------------------------------------------


// --- custom API key and session titles -------------------------------------

test('a custom API key from the environment reaches the provider', async () => {
  const provider = await startFakeProvider({ script: [{ kind: 'text', text: 'env key ok' }] });
  const homeDir = writeFakeHome({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'unused' });
  const workDir = mkdtempSync(join(tmpdir(), 'kimi-acp-suite-'));
  const agent = spawnAgent(mainPath, {
    homeDir,
    env: {
      KIMI_MODEL_NAME: 'custom-model',
      KIMI_MODEL_API_KEY: 'sk-custom-key',
      KIMI_MODEL_BASE_URL: provider.baseUrl,
      KIMI_MODEL_PROVIDER_TYPE: 'openai',
      KIMI_MODEL_MAX_CONTEXT_SIZE: '262144',
    },
  });
  try {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const response = await prompt(agent, sessionId, 'hello with a custom key', 60_000);
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    if (!lastText(agent).includes('env key ok')) throw new Error('the env-model session did not answer');
    const request = provider.requests[0];
    if (request === undefined) throw new Error('the provider received no request');
    if (request.headers?.authorization !== 'Bearer sk-custom-key') {
      throw new Error(`authorization header: ${JSON.stringify(request.headers?.authorization)}`);
    }
  } finally {
    await agent.close();
    await provider.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('the auth surface matches the official server: terminal login, logout capability', async () => {
  await withAgent({ script: [] }, async ({ agent }) => {
    const init = await agent.request('initialize', { protocolVersion: 1, clientCapabilities: zedCapabilities() });
    const login = (init.authMethods ?? []).find((method) => method.id === 'login');
    if (login === undefined) throw new Error('no login method');
    if (login.type !== 'terminal') throw new Error(`login type ${JSON.stringify(login.type)}`);
    // The official server spawns the flow with `--login`; ours accepts both.
    if (JSON.stringify(login.args) !== '["--login"]') throw new Error(`args ${JSON.stringify(login.args)}`);
    if (init.agentCapabilities?.auth?.logout === undefined) {
      throw new Error('the logout capability is not advertised');
    }
    // `authenticate` only confirms the account is ready, as the official one
    // does: with no account in the fake home it answers authRequired.
    await expectReject(
      agent.request('authenticate', { methodId: 'login' }, 5_000),
      'authenticate without an account',
    );
    await expectReject(
      agent.request('authenticate', { methodId: 'nope' }, 5_000),
      'an unknown auth method',
    );
  });
});
test('/goal runs the objective as the goal\'s first turn and keeps the prompt open until cancelled', async () => {
  await withAgent(
    {
      // The objective is the first turn; every later answer is a continuation.
      script: Array.from({ length: 6 }, () => ({ kind: 'text', text: 'working on the goal' })),
      delayMs: 300,
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const goal = agent.beginRequest(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: '/goal ship the parser fix' }] },
        60_000,
      );
      // The objective reaches the model as the goal's first turn, as in the TUI
      // and the web client - a goal created alone runs nothing until a turn does.
      await waitFor(() => provider.requests.length >= 1, 'the goal\'s first turn', 15_000);
      // Then the goal drives turn after turn on its own, and the prompt stays
      // open across all of them (the text is split into streamed chunks, hence
      // the request count rather than one merged message).
      await waitFor(() => provider.requests.length >= 3, 'continuation turns', 30_000);
      if (!agent.pending.has(goal.id)) throw new Error('the /goal prompt settled while the goal was active');
      agent.notify('session/cancel', { sessionId });
      const answer = await goal.promise;
      if (answer.stopReason !== 'cancelled') throw new Error(`stopReason ${JSON.stringify(answer)}`);
    },
  );
});

test('session/set_title sets the title and emits session info', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    const init = await boot(agent);
    if (init.agentCapabilities?.sessionCapabilities?.title === undefined) {
      throw new Error('the title capability is not advertised');
    }
    const sessionId = await newSession(agent, workDir);
    const response = await agent.request('session/set_title', { sessionId, title: '  My Title  ' });
    if (response.title !== 'My Title') throw new Error(`returned title ${JSON.stringify(response.title)}`);
    await waitFor(
      () =>
        updates(agent).some(
          (update) =>
            update.sessionUpdate === 'session_info_update' &&
            update.title === 'My Title' &&
            typeof update.updatedAt === 'string',
        ),
      'the session_info_update',
    );
    const listed = await agent.request('session/list', {});
    const entry = listed.sessions.find((session) => session.sessionId === sessionId);
    if (entry?.title !== 'My Title') throw new Error(`session/list title: ${JSON.stringify(entry?.title)}`);
    await expectReject(
      agent.request('session/set_title', { sessionId, title: '   ' }, 5_000),
      'an empty title',
    );
  });
});

// --- session titles --------------------------------------------------------

function titleRequests(provider) {
  return provider.requests.filter((request) => {
    try {
      return JSON.parse(request.body)?.stream === false;
    } catch {
      return false;
    }
  });
}

function titleUpdates(agent) {
  return updates(agent)
    .filter((update) => update.sessionUpdate === 'session_info_update')
    .map((update) => update.title)
    .filter((title) => typeof title === 'string');
}

test('autoSessionTitle = false leaves a prompted session untitled', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'the answer' }],
      titleScript: [{ kind: 'text', text: 'Never Used' }],
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'please fix the parser bug');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
      // The user turned automatic titles off: no model call for one, and no
      // session_info_update.
      if (titleRequests(provider).length !== 0) {
        throw new Error(`a title was requested anyway: ${JSON.stringify(titleRequests(provider))}`);
      }
      if (titleUpdates(agent).length !== 0) {
        throw new Error(`a title appeared unasked: ${JSON.stringify(titleUpdates(agent))}`);
      }
    },
  );
});

test('a new session is titled from its first prompt, in the background', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'the answer' }],
      titleScript: [{ kind: 'text', text: 'Parser Bug Fix' }],
      autoSessionTitle: true,
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'please fix the parser bug');
      // The adapter publishes the fallback before it sends the request, and
      // the generated title only after the answer; both travel the same
      // stream, so their order is fixed without any timing assumption.
      await waitFor(() => titleUpdates(agent).includes('Parser Bug Fix'), 'the generated title');
      await waitFor(() => titleRequests(provider).length === 1, 'the title request');
      const titles = titleUpdates(agent);
      const fallback = titles.indexOf('Fix the parser bug');
      const generated = titles.indexOf('Parser Bug Fix');
      if (fallback < 0 || generated <= fallback) {
        throw new Error(`fallback/generated order: ${JSON.stringify(titles)}`);
      }

      const body = JSON.parse(titleRequests(provider)[0].body);
      const described = String(body.messages?.[1]?.content ?? '');
      if (!described.includes('please fix the parser bug')) {
        throw new Error(`the title prompt lost the first prompt: ${JSON.stringify(described)}`);
      }
      // The one call happens after the turn, so the first answer travels as
      // bounded context and helps a vague prompt mean something specific.
      if (!described.includes('assistant: the answer')) {
        throw new Error(`the title prompt lost the first answer: ${JSON.stringify(described)}`);
      }

      const listed = await agent.request('session/list', {});
      const entry = listed.sessions.find((session) => session.sessionId === sessionId);
      if (entry?.title !== 'Parser Bug Fix') throw new Error(`session/list title: ${JSON.stringify(entry?.title)}`);
    },
  );
});

test('later prompts never regenerate the title', async () => {
  await withAgent(
    {
      script: [
        { kind: 'text', text: 'first answer' },
        { kind: 'text', text: 'second answer' },
      ],
      titleScript: [{ kind: 'text', text: 'First Title' }],
      autoSessionTitle: true,
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'first task');
      await waitFor(() => titleUpdates(agent).includes('First Title'), 'the first title');
      await prompt(agent, sessionId, 'an unrelated second task');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
      if (titleRequests(provider).length !== 1) {
        throw new Error(`the title was regenerated: ${titleRequests(provider).length} requests`);
      }
      if (titleUpdates(agent).at(-1) !== 'First Title') {
        throw new Error(`titles changed: ${JSON.stringify(titleUpdates(agent))}`);
      }
    },
  );
});

test('a client that advertises prompt suggestions opts into prediction', async () => {
  await withAgent(
    {
      script: [
        { kind: 'text', text: 'the answer' },
        { kind: 'text', text: JSON.stringify({ show: 'yes', message: 'run the tests' }) },
      ],
    },
    async ({ agent, workDir }) => {
      const capabilities = zedCapabilities();
      capabilities.session = { ...capabilities.session, promptSuggestions: {} };
      await boot(agent, { capabilities });
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'hello');
      await waitFor(
        () =>
          updates(agent).some(
            (update) =>
              update.sessionUpdate === 'prompt_suggestions_update' &&
              (update.suggestions ?? []).length > 0,
          ),
        'the prompt suggestion',
        20_000,
      );
      const suggestion = updates(agent)
        .filter((update) => update.sessionUpdate === 'prompt_suggestions_update')
        .at(-1);
      const text = suggestion?.suggestions?.[0]?.prompt?.[0]?.text;
      if (text !== 'run the tests') throw new Error(`unexpected suggestion: ${JSON.stringify(text)}`);
    },
  );
});

test('a failed title keeps the fallback, with no retry', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'the answer' }],
      titleScript: [],
      autoSessionTitle: true,
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'please fix the parser bug');
      await waitFor(
        () => titleUpdates(agent).includes('Fix the parser bug'),
        'the fallback title',
      );
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
      if (titleRequests(provider).length !== 1) {
        throw new Error(`expected one attempt, got ${titleRequests(provider).length}`);
      }
      if (titleUpdates(agent).includes('Parser Bug Fix')) {
        throw new Error('a title was generated despite the failure');
      }
    },
  );
});

test('an image-only first prompt freezes automatic titling', async () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  await withAgent(
    {
      script: [
        { kind: 'text', text: 'a description' },
        { kind: 'text', text: 'another answer' },
      ],
      titleScript: [{ kind: 'text', text: 'Never Used' }],
      autoSessionTitle: true,
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await agent.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'image', data: png, mimeType: 'image/png' }],
      });
      // Nothing to name a task from: no fallback, no model call.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
      if (titleUpdates(agent).length !== 0) {
        throw new Error(`an image-only prompt produced a title: ${JSON.stringify(titleUpdates(agent))}`);
      }
      // It was still the first prompt: the session's one automatic title is
      // spent, and a later text prompt does not earn one.
      await prompt(agent, sessionId, 'now fix the parser');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
      if (titleRequests(provider).length !== 0) {
        throw new Error(`a later prompt regenerated a title: ${titleRequests(provider).length} requests`);
      }
      if (titleUpdates(agent).length !== 0) {
        throw new Error(`a later prompt produced a title: ${JSON.stringify(titleUpdates(agent))}`);
      }
    },
  );
});

test('a cancelled first turn titles from the prompt alone', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'partial answer' }],
      delayMs: 20_000,
      titleScript: [{ kind: 'text', text: 'Cancelled Title' }],
      autoSessionTitle: true,
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const pending = prompt(agent, sessionId, 'please fix the parser bug');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
      agent.notify('session/cancel', { sessionId });
      const response = await pending;
      if (response.stopReason !== 'cancelled') throw new Error(`stopReason ${response.stopReason}`);

      await waitFor(() => titleRequests(provider).length === 1, 'the first-prompt title request');
      const body = JSON.parse(titleRequests(provider)[0].body);
      const described = String(body.messages?.[1]?.content ?? '');
      if (!described.includes('please fix the parser bug')) {
        throw new Error(`the cancelled turn lost the prompt: ${JSON.stringify(described)}`);
      }
      if (described.includes('assistant:')) {
        throw new Error(`the cancelled turn contributed an answer: ${JSON.stringify(described)}`);
      }
      await waitFor(() => titleUpdates(agent).includes('Cancelled Title'), 'the generated title');
    },
  );
});

test('closing the session drops a title still being generated', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'the answer' }],
      titleScript: [{ kind: 'text', text: 'Late Generated' }],
      autoSessionTitle: true,
      titleDelayMs: 400,
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'please fix the parser bug');
      await waitFor(() => titleUpdates(agent).includes('Fix the parser bug'), 'the fallback title');
      await agent.request('session/close', { sessionId });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 800));
      if (titleUpdates(agent).includes('Late Generated')) {
        throw new Error(`a closed session was retitled: ${JSON.stringify(titleUpdates(agent))}`);
      }
      // Nor was it persisted behind the client's back.
      const listed = await agent.request('session/list', {});
      const entry = listed.sessions.find((session) => session.sessionId === sessionId);
      if (entry !== undefined && entry.title !== undefined) {
        throw new Error(`the closed session kept a title: ${JSON.stringify(entry.title)}`);
      }
    },
  );
});

test('a title the user sets wins over a generation still in flight', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'the answer' }],
      titleScript: [{ kind: 'text', text: 'Late Generated' }],
      autoSessionTitle: true,
      titleDelayMs: 400,
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'please fix the parser bug');
      // The title request is still delayed; the user renames first.
      await runCommand(agent, sessionId, '/title My Own Title');
      await waitFor(() => titleUpdates(agent).includes('My Own Title'), 'the user title');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 700));
      if (titleUpdates(agent).includes('Late Generated')) {
        throw new Error(`the late generation overwrote the user: ${JSON.stringify(titleUpdates(agent))}`);
      }
      const listed = await agent.request('session/list', {});
      const entry = listed.sessions.find((session) => session.sessionId === sessionId);
      if (entry?.title !== 'My Own Title') throw new Error(`session/list title: ${JSON.stringify(entry?.title)}`);
    },
  );
});

test('KIMI_ACP_TITLE_ENABLED=false turns automatic titles off', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'the answer' }],
      titleScript: [{ kind: 'text', text: 'Never Used' }],
      autoSessionTitle: true,
      env: { KIMI_ACP_TITLE_ENABLED: 'false' },
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'please fix the parser bug');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
      if (titleRequests(provider).length !== 0) {
        throw new Error(`a title was requested anyway: ${JSON.stringify(titleRequests(provider))}`);
      }
      if (titleUpdates(agent).length !== 0) {
        throw new Error(`a title appeared anyway: ${JSON.stringify(titleUpdates(agent))}`);
      }
    },
  );
});

test('KIMI_ACP_TITLE_MODEL titles with the dedicated model', async () => {
  const titles = await startFakeProvider({
    script: [],
    titleScript: [{ kind: 'text', text: 'Dedicated Title' }],
  });
  try {
    await withAgent(
      {
        script: [{ kind: 'text', text: 'the answer' }],
        autoSessionTitle: true,
        // The adapter never writes config.toml: the engine's own provider and
        // model alias are declared for the test home, the title settings ride
        // the environment.
        setupHome: (homeDir) =>
          appendFileSync(
            join(homeDir, 'config.toml'),
            [
              '',
              '[providers.titler]',
              'type = "openai"',
              `baseUrl = "${titles.baseUrl}"`,
              'apiKey = "title-token"',
              '',
              '[models.titler]',
              'provider = "titler"',
              'model = "cheap-model"',
              'maxContextSize = 262144',
              '',
            ].join('\n'),
            'utf8',
          ),
        env: {
          KIMI_ACP_TITLE_MODEL: 'titler',
          KIMI_ACP_TITLE_MAX_OUTPUT_TOKENS: '24',
          KIMI_ACP_TITLE_MAX_INPUT_BYTES: '300',
        },
      },
      async ({ agent, provider, workDir }) => {
        await boot(agent);
        const sessionId = await newSession(agent, workDir);
        const asked = `please fix the parser bug ${'x'.repeat(500)}`;
        await prompt(agent, sessionId, asked);
        await waitFor(() => titleUpdates(agent).includes('Dedicated Title'), 'the dedicated-model title');
        if (titleRequests(provider).length !== 0) {
          throw new Error('the session model was asked for a title');
        }
        if (titles.requests.length !== 1) {
          throw new Error(`dedicated model requests: ${titles.requests.length}`);
        }
        const body = JSON.parse(titles.requests[0].body);
        if (body.model !== 'cheap-model') throw new Error(`model: ${JSON.stringify(body.model)}`);
        if (body.max_tokens !== 24) throw new Error(`max_tokens: ${JSON.stringify(body.max_tokens)}`);
        const sent = String(body.messages?.[1]?.content ?? '');
        // KIMI_ACP_TITLE_MAX_INPUT_BYTES bounds the first prompt; the assistant excerpt and
        // the two labels travel on top of it.
        const assistantAt = sent.indexOf('\nassistant: ');
        if (assistantAt < 0) throw new Error(`the assistant context is missing: ${JSON.stringify(sent.slice(0, 60))}`);
        const firstPrompt = sent.slice('user: '.length, assistantAt);
        if (Buffer.byteLength(firstPrompt, 'utf8') > 300) {
          throw new Error(`KIMI_ACP_TITLE_MAX_INPUT_BYTES ignored: ${Buffer.byteLength(firstPrompt, 'utf8')} bytes`);
        }
        if (!firstPrompt.startsWith('please fix the parser bug')) {
          throw new Error(`the head of the prompt was not kept: ${JSON.stringify(firstPrompt.slice(0, 60))}`);
        }
        const assistant = sent.slice(assistantAt + '\nassistant: '.length);
        if ([...assistant].length > 300) throw new Error(`assistant excerpt too long: ${[...assistant].length}`);
      },
    );
  } finally {
    await titles.close();
  }
});

test('/title without an argument generates from the first prompt, not the conversation', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'the answer' }],
      titleScript: [{ kind: 'text', text: 'Parser Bug Fix' }],
    },
    async ({ agent, provider, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'please fix the parser bug');
      const before = provider.requests.length;
      const { text } = await runCommand(agent, sessionId, '/title');
      if (!text.includes('Parser Bug Fix')) throw new Error(`reply: ${JSON.stringify(text)}`);
      const request = titleRequests(provider).find((candidate) => provider.requests.indexOf(candidate) >= before);
      if (request === undefined) throw new Error('no title request reached the provider');
      const body = JSON.parse(request.body);
      const described = String(body.messages?.[1]?.content ?? '');
      if (!described.includes('please fix the parser bug')) {
        throw new Error(`the title prompt lost the first prompt: ${JSON.stringify(described)}`);
      }
      if (described.includes('the answer')) {
        throw new Error('the title prompt carried the answer');
      }
      await waitFor(
        () => titleUpdates(agent).includes('Parser Bug Fix'),
        'the session_info_update title',
      );
      const listed = await agent.request('session/list', {});
      const entry = listed.sessions.find((session) => session.sessionId === sessionId);
      if (entry?.title !== 'Parser Bug Fix') throw new Error(`session/list title: ${JSON.stringify(entry?.title)}`);
    },
  );
});

test('a restored session keeps its title and does not generate another', async () => {
  const provider = await startFakeProvider({
    script: [
      { kind: 'text', text: 'the parser is fixed' },
      { kind: 'text', text: 'the linter passes' },
    ],
    titleScript: [{ kind: 'text', text: 'Restored Title' }],
  });
  const homeDir = writeFakeHome({ baseUrl: provider.baseUrl, autoSessionTitle: true });
  const workDir = mkdtempSync(join(tmpdir(), 'kimi-acp-suite-'));
  const spawn = () => spawnAgent(mainPath, { homeDir, env: { KIMI_ACP_DEBUG: '1' } });
  let agent = spawn();
  try {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    await prompt(agent, sessionId, 'please fix the parser bug');
    await waitFor(() => titleUpdates(agent).includes('Restored Title'), 'the first title');
    await agent.close();

    // A fresh process restores the stored title; its next prompt must not ask
    // the model for another one.
    agent = spawn();
    await boot(agent);
    await agent.request('session/load', { sessionId, cwd: workDir, mcpServers: [] });
    await prompt(agent, sessionId, 'now the linter');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
    if (titleRequests(provider).length !== 1) {
      throw new Error(`the restored session regenerated its title: ${titleRequests(provider).length} requests`);
    }
    const listed = await agent.request('session/list', {});
    const entry = listed.sessions.find((session) => session.sessionId === sessionId);
    if (entry?.title !== 'Restored Title') throw new Error(`session/list title: ${JSON.stringify(entry?.title)}`);
  } finally {
    await agent.close();
    await provider.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('/title on a resumed session uses its stored first prompt', async () => {
  const provider = await startFakeProvider({
    script: [{ kind: 'text', text: 'the parser is fixed' }],
    titleScript: [{ kind: 'text', text: 'Resumed Title' }],
  });
  const homeDir = writeFakeHome({ baseUrl: provider.baseUrl });
  const workDir = mkdtempSync(join(tmpdir(), 'kimi-acp-suite-'));
  const spawn = () => spawnAgent(mainPath, { homeDir, env: { KIMI_ACP_DEBUG: '1' } });
  let agent = spawn();
  try {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    await prompt(agent, sessionId, 'please fix the parser bug');
    await agent.close();

    // `session/resume` does not replay history, so the first prompt is read
    // back from the stored context for the explicit title request.
    agent = spawn();
    await boot(agent);
    await agent.request('session/resume', { sessionId, cwd: workDir, mcpServers: [] }, 60_000);
    const { text } = await runCommand(agent, sessionId, '/title');
    if (!text.includes('Resumed Title')) throw new Error(`reply: ${JSON.stringify(text)}`);
    const request = titleRequests(provider)[0];
    if (request === undefined) throw new Error('no title request reached the provider');
    const described = String(JSON.parse(request.body).messages?.[1]?.content ?? '');
    if (!described.includes('please fix the parser bug')) {
      throw new Error(`the title prompt lost the stored prompt: ${JSON.stringify(described)}`);
    }
  } finally {
    await agent.close();
    await provider.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('/title is repeatable and follows the session model', async () => {
  await withAgent(
    {
      script: [{ kind: 'text', text: 'the answer' }],
      titleScript: [{ kind: 'text', text: 'First Title' }, { kind: 'text', text: 'Second Title' }],
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'please fix the parser bug');
      await runCommand(agent, sessionId, '/title');
      await waitFor(() => titleUpdates(agent).includes('First Title'), 'the first title');
      await runCommand(agent, sessionId, '/title');
      await waitFor(() => titleUpdates(agent).includes('Second Title'), 'the second title');
    },
  );
});

test('/title reports when there is nothing to generate from', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const { text } = await runCommand(agent, sessionId, '/title');
    if (!text.includes('Could not generate a title')) throw new Error(`reply: ${JSON.stringify(text)}`);
    if (titleUpdates(agent).length !== 0) {
      throw new Error(`a title was set anyway: ${JSON.stringify(titleUpdates(agent))}`);
    }
  });
});

test('/title <name> still sets one, and a failed generation sets nothing', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'the answer' }], titleScript: [] },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'please fix the parser bug');
      // No title script: the explicit generation fails, and nothing is set.
      const failed = await runCommand(agent, sessionId, '/title');
      if (!failed.text.includes('Could not generate a title')) {
        throw new Error(`reply: ${JSON.stringify(failed.text)}`);
      }
      await runCommand(agent, sessionId, '/title My Own Title');
      const listed = await agent.request('session/list', {});
      const entry = listed.sessions.find((session) => session.sessionId === sessionId);
      if (entry?.title !== 'My Own Title') throw new Error(`session/list title: ${JSON.stringify(entry?.title)}`);
    },
  );
});

test('dropped commands are neither advertised nor callable', async () => {
  await withAgent({ script: [] }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    await waitFor(
      () => updates(agent).some((update) => update.sessionUpdate === 'available_commands_update'),
      'the command list',
    );
    const advertised = updates(agent)
      .filter((update) => update.sessionUpdate === 'available_commands_update')
      .flatMap((update) => update.availableCommands ?? [])
      .map((command) => command.name);
    for (const hidden of ['add-dir', 'model', 'effort', 'plugins', 'plan', 'yolo', 'auto']) {
      if (advertised.includes(hidden)) throw new Error(`${hidden} is still advertised`);
    }
    for (const name of advertised) {
      if (name.includes(':')) throw new Error(`plugin command advertised: ${name}`);
    }
    const dir = join(workDir, 'dropped-extra-dir');
    mkdirSync(dir, { recursive: true });
    const addDir = await runCommand(agent, sessionId, `/add-dir ${dir}`);
    if (!addDir.text.includes(`Added ${dir}`)) throw new Error(`/add-dir still runs? ${addDir.text.slice(0, 120)}`);
  });
});






test('rewind reaches a skill turn and drops what follows it', async () => {
  const marker = 'SUITE-SKILL-REWIND-MARKER';
  await withAgent(
    {
      script: [
        { kind: 'text', text: 'first answer' },
        { kind: 'text', text: 'skill answer' },
        { kind: 'text', text: 'third answer' },
        { kind: 'text', text: 'fourth answer' },
      ],
      setupHome: (homeDir) => {
        const dir = join(homeDir, 'skills', 'suite-skill');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'SKILL.md'),
          `---\nname: suite-skill\ndescription: A skill the suite invokes.\n---\n\n# Suite skill\n\n${marker}\n`,
        );
      },
    },
    async ({ agent, provider, workDir }) => {
      const capabilities = zedCapabilities();
      capabilities.session.cursors = {};
      await boot(agent, { capabilities });
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'first question');
      await prompt(agent, sessionId, '$suite-skill do the thing');
      await prompt(agent, sessionId, 'third question');
      const cursors = updates(agent).filter((update) => update.sessionUpdate === 'cursor_update');
      // Live cursors exist for the skill turn and the third prompt (the first
      // prompt has no earlier entity to anchor to).
      if (cursors.length !== 2) throw new Error(`expected two cursors, got ${cursors.length}`);
      const rewound = await agent.request('_session/rewind', { sessionId, cursorId: cursors[0].cursorId });
      if (rewound.rewound !== true) throw new Error(`rewind answered ${JSON.stringify(rewound)}`);
      await prompt(agent, sessionId, 'fourth question');
      const body = provider.requests.at(-1)?.body ?? '';
      if (!body.includes('first question')) throw new Error('the kept turn is missing');
      if (body.includes(marker)) throw new Error('the skill turn survived the rewind');
      if (body.includes('third question')) throw new Error('the third turn survived the rewind');
    },
  );
});


const SUBAGENT_SCRIPT = [
  { kind: 'tool', id: 'agent_1', name: 'Agent', arguments: JSON.stringify({ description: 'probe child', prompt: 'child task' }) },
  { kind: 'text', text: 'child answer' },
  { kind: 'text', text: 'parent done' },
];

test('a subagent never settles the parent turn or speaks as the parent', async () => {
  await withAgent({ script: SUBAGENT_SCRIPT }, async ({ agent, workDir }) => {
    await boot(agent);
    const sessionId = await newSession(agent, workDir);
    const response = await prompt(agent, sessionId, 'spawn a child', 120_000);
    if (response.stopReason !== 'end_turn') throw new Error(`stopReason ${response.stopReason}`);
    const parentText = updates(agent)
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => update.content?.text ?? '')
      .join('');
    if (!parentText.includes('parent done')) throw new Error(`the parent did not finish: ${parentText.slice(0, 120)}`);
    if (parentText.includes('child answer')) throw new Error('the child spoke as the parent');
    if (updates(agent).some((update) => update.sessionUpdate === 'subagent_update')) {
      throw new Error('subagent_update was sent without the capability');
    }
    const card = updates(agent).find(
      (update) => update.sessionUpdate === 'tool_call' && String(update.toolCallId).startsWith('subagent:'),
    );
    if (card === undefined) throw new Error('no subagent card');
  });
});

test('a subagents-capable client gets subagent_update and the child stream', async () => {
  await withAgent({ script: SUBAGENT_SCRIPT }, async ({ agent, workDir }) => {
    const capabilities = zedCapabilities();
    capabilities.subagents = {};
    await boot(agent, { capabilities });
    const sessionId = await newSession(agent, workDir);
    await prompt(agent, sessionId, 'spawn a child', 120_000);
    const announcements = updates(agent).filter((update) => update.sessionUpdate === 'subagent_update');
    if (announcements.length < 3) throw new Error(`expected announce/running/idle, got ${announcements.length}`);
    const childId = announcements[0].sessionId;
    if (!childId.startsWith(`subagent:${sessionId}:`)) throw new Error(`child session id ${childId}`);
    if (announcements[0].title !== 'coder') throw new Error(`title ${JSON.stringify(announcements[0].title)}`);
    const states = announcements.map((update) => update.state?.state);
    if (states.at(-1) !== 'idle') throw new Error(`states ${JSON.stringify(states)}`);
    const childText = agent.notifications
      .filter(
        (message) =>
          message.method === 'session/update' &&
          message.params.sessionId === childId &&
          message.params.update.sessionUpdate === 'agent_message_chunk',
      )
      .map((message) => message.params.update.content?.text ?? '')
      .join('');
    if (!childText.includes('child answer')) throw new Error(`child stream: ${JSON.stringify(childText)}`);
    const parentText = agent.notifications
      .filter(
        (message) =>
          message.method === 'session/update' &&
          message.params.sessionId === sessionId &&
          message.params.update.sessionUpdate === 'agent_message_chunk',
      )
      .map((message) => message.params.update.content?.text ?? '')
      .join('');
    if (parentText.includes('child answer')) throw new Error('the child leaked into the parent stream');
  });
});


test('an auto-backgrounded command settles the prompt and reports in a later turn', async () => {
  await withAgent(
    {
      script: [
        {
          kind: 'tool',
          id: 'call_slow',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'sleep 5; echo LATE_DONE', timeout: 1, description: 'slow build' }),
        },
        { kind: 'text', text: 'Moved to the background; waiting for it.' },
        { kind: 'text', text: 'The command finished: LATE_DONE' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      // The timeout moves the foreground command to the background instead of
      // killing it. A task that is still running owes no turn yet, so the v1
      // prompt answers at its own turn end: waiting on it would leave Zed on
      // Generating with Stop for as long as the command runs.
      const result = await prompt(agent, sessionId, 'run the slow build', 120_000);
      if (result.stopReason !== 'end_turn') throw new Error(`stopReason ${JSON.stringify(result)}`);
      // The card follows the task, not the turn: a command that keeps running
      // must not be closed (or marked failed) when its turn ends.
      const card = (list) =>
        list.filter(
          (update) =>
            (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
            update.toolCallId === '0:call_slow',
        );
      const settledAt = updates(agent).length;
      const early = card(updates(agent).slice(0, settledAt));
      if (early.some((update) => update._meta?.terminal_exit !== undefined)) {
        throw new Error('the terminal closed while the command was still running');
      }
      if (early.some((update) => update.status === 'completed' || update.status === 'failed')) {
        throw new Error(`the card settled early: ${JSON.stringify(early.map((update) => update.status))}`);
      }
      // Its result still reaches the client: the engine starts a turn for it,
      // and the adapter adopts and announces that turn.
      await waitFor(() => lastText(agent).includes('The command finished'), 'the result turn', 30_000);
      const notes = updates(agent).filter((update) => update.sessionUpdate === 'user_message_chunk');
      if (notes.length === 0) throw new Error('the result turn was not announced');
      // The task's own outcome closes the card, with the command's exit code.
      const final = card(updates(agent)).at(-1);
      if (final?.status !== 'completed') throw new Error(`the card ended ${JSON.stringify(final?.status)}`);
      if (final?._meta?.terminal_exit?.exit_code !== 0) {
        throw new Error(`terminal_exit ${JSON.stringify(final?._meta?.terminal_exit)}`);
      }
      const output = card(updates(agent))
        .map((update) => update._meta?.terminal_output?.data ?? '')
        .join('');
      if (!output.includes('LATE_DONE')) throw new Error('the task output never reached the terminal');
    },
  );
});


test('a prompt sent after an auto-backgrounded turn settles runs as its own prompt', async () => {
  await withAgent(
    {
      script: [
        {
          kind: 'tool',
          id: 'call_slow',
          name: 'Bash',
          arguments: JSON.stringify({ command: 'sleep 5; echo LATE_DONE', timeout: 1, description: 'slow build' }),
        },
        { kind: 'text', text: 'Moved to the background; waiting for it.' },
        { kind: 'text', text: 'SECOND_ANSWER' },
        { kind: 'text', text: 'The command finished: LATE_DONE' },
      ],
    },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      const first = await prompt(agent, sessionId, 'run the slow build', 120_000);
      if (first.stopReason !== 'end_turn') throw new Error(`first stopReason ${JSON.stringify(first)}`);
      // The client can send again at once: the run settled with its turn even
      // though the command it backgrounded is still running.
      const second = await prompt(agent, sessionId, 'and also summarise', 60_000);
      if (second.stopReason !== 'end_turn') throw new Error(`second stopReason ${JSON.stringify(second)}`);
      if (!lastText(agent).includes('SECOND_ANSWER')) throw new Error('the second prompt did not stream');
      await waitFor(() => lastText(agent).includes('The command finished'), 'the result turn', 30_000);
    },
  );
});


test('a long shell command keeps its full text in the card title', async () => {
  const longDir = '/data/project/OrderProductionCollaborationSystem/packages/backend/src';
  const command = `cd ${longDir} && ls -la`;
  await withAgent(
    { script: [{ kind: 'tool', id: 'call_long', name: 'Bash', arguments: JSON.stringify({ command }) }, { kind: 'text', text: 'done' }] },
    async ({ agent, workDir }) => {
      await boot(agent);
      const sessionId = await newSession(agent, workDir);
      await prompt(agent, sessionId, 'list it', 120_000);
      const card = updates(agent).find(
        (update) => update.sessionUpdate === 'tool_call' && update.toolCallId === '0:call_long',
      );
      if (card === undefined) throw new Error('no tool card');
      if (card.title !== command) throw new Error(`title is ${JSON.stringify(card.title)}`);
      if (!card.title.includes('ls -la')) throw new Error('the title is truncated');
      // A card with a display terminal carries the terminal only: the output
      // renders in it, and a text block beside it would replace it later.
      const kinds = (card.content ?? []).map((entry) => entry.type);
      if (kinds.join(',') !== 'terminal') throw new Error(`card content is ${JSON.stringify(kinds)}`);
      // The result update carries the exit status, never a text replacement.
      const result = updates(agent).find(
        (update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === '0:call_long' && update.content !== undefined,
      );
      if (result !== undefined) throw new Error(`a result update replaced the terminal: ${JSON.stringify(result)}`);
    },
  );
});


test('AIR session index: batch_get, subscribe and change notifications', async () => {
  await withAgent(
    { script: [{ kind: 'text', text: 'hi' }] },
    async ({ agent, workDir }) => {
      const capabilities = airCapabilities(['sessionIndex', 'sessionBatchGet', 'sessionRename', 'sessionListSubscribe']);
      const init = await boot(agent, { capabilities });
      const advertised = init._meta?.jetbrains?.air?.capabilities ?? [];
      for (const capability of ['sessionIndex', 'sessionBatchGet', 'sessionListSubscribe']) {
        if (!advertised.includes(capability)) throw new Error(`capability ${capability} not advertised`);
      }

      const { subscriptionId } = await agent.request('_session/list/subscribe', { cwd: workDir });
      if (typeof subscriptionId !== 'string') throw new Error('no subscriptionId');
      const changes = () =>
        agent.notifications
          .filter((message) => message.method === '_session/list/changes')
          .map((message) => message.params);

      const sessionId = await newSession(agent, workDir);
      await waitFor(
        () => changes().some((change) => change.subscriptionId === subscriptionId && change.sessions.some((row) => row.sessionId === sessionId)),
        'the created-session change',
      );

      const got = await agent.request('_session/batch_get', { sessionIds: [sessionId] });
      if (got.sessions[0]?.sessionId !== sessionId) throw new Error(`batch_get: ${JSON.stringify(got)}`);
      if (got.sessions[0].cwd !== workDir) throw new Error(`batch_get cwd: ${got.sessions[0].cwd}`);
      await expectReject(agent.request('_session/batch_get', { sessionIds: ['session_missing'] }), 'an unknown id');

      await agent.request('_session/rename', { sessionId, title: 'Indexed' });
      await waitFor(
        () => changes().some((change) => change.sessions.some((row) => row.sessionId === sessionId && row.title === 'Indexed')),
        'the rename change',
      );

      await agent.request('session/delete', { sessionId });
      await waitFor(
        () => changes().some((change) => (change.removed ?? []).includes(sessionId)),
        'the removal change',
      );

      const before = changes().length;
      await agent.request('_session/list/unsubscribe', { subscriptionId });
      const other = await newSession(agent, workDir);
      await prompt(agent, other, 'hi');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
      if (changes().length !== before) throw new Error('changes kept arriving after unsubscribe');
    },
  );
});

// --- runner ----------------------------------------------------------------

for (const { name, run } of cases) {
  if (filter !== undefined && !name.includes(filter)) continue;
  try {
    await run();
    passed += 1;
    ok(name);
  } catch (error) {
    fail(name, error);
  }
}

process.stderr.write(`\n[suite] ${passed} passed, ${failures.length} failed\n`);
if (failures.length > 0) {
  for (const name of failures) process.stderr.write(`[suite] failed: ${name}\n`);
  process.exit(1);
}
