/**
 * Entry point: `--version`, `--help`, or the ACP agent on stdio.
 *
 * stdout carries the protocol and nothing else; every diagnostic goes to stderr
 * (`log.ts`, and `redirectConsoleToStderr` for anything that sneaks in).
 *
 * The body is one `main()` rather than top-level statements with `await`: the
 * npm bundle is ESM, the single executable application is CommonJS, and a
 * CommonJS module cannot have top-level `await`. Nothing waits on `main()`'s
 * promise — the open stdio streams and sockets keep the process alive, which is
 * what the awaited-never promise did before.
 */
import { connect } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';

import { agentProtocolRouter, ndJsonStream as ndJsonStreamV2 } from '@agentclientprotocol/sdk/experimental/v2';

import { close as closeAgent, createAgentApp, createAgentState } from './agent';
import { runLogin } from './auth';
import { log, redirectConsoleToStderr } from './log';
import { createV2App } from './v2';
import { AGENT_NAME, VERSION } from './version';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv[0] === 'mcp-bridge') {
    // Spawned by the engine as a stdio MCP server for an ACP-hosted connection:
    // raw stdio ↔ socket, no logging on stdout.
    const socketPath = argv[1];
    if (socketPath === undefined) {
      process.exit(2);
    }
    const socket = connect(socketPath);
    socket.on('error', () => process.exit(1));
    socket.on('close', () => process.exit(0));
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
    process.stdin.on('end', () => socket.end());
    // Never fall through to the ACP server: this process only proxies bytes.
    return;
  }
  if (argv[0] === 'login' || argv.includes('--login')) {
    // The ACP terminal auth method runs exactly this: the device-code flow in a
    // terminal the client opened for it.
    const code = await runLogin();
    process.exit(code);
  }

  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`${AGENT_NAME} ${VERSION}\n`);
    process.exit(0);
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      `${AGENT_NAME} ${VERSION}\n\n` +
        'An ACP agent for kimi-code, spoken over stdio.\n\n' +
        'Usage:\n' +
        '  kimi-acp            serve ACP on stdin/stdout\n' +
        '  kimi-acp login      run the device-code login flow\n' +
        '  kimi-acp --version  print the version\n',
    );
    process.exit(0);
  }

  redirectConsoleToStderr();

  // One connection, two protocol versions: the router reads the client's
  // `initialize` and opens the v1 or the v2 app accordingly (ADR: v2 support).
  const state = createAgentState();
  const { app } = createAgentApp(state);
  const { app: v2App } = createV2App(state);
  const router = agentProtocolRouter()
    .withV1(app as never)
    .withV2(v2App as never);
  const connection = router.connect(
    inArrivalOrder(
      ndJsonStreamV2(
        Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
        Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
      ),
    ),
  );

  let closing = false;
  async function shutdown(reason: string): Promise<void> {
    if (closing) return;
    closing = true;
    log.info('acp: shutting down', { reason });
    try {
      await closeAgent(state);
    } catch (error) {
      log.warn('acp: shutdown failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      process.exit(0);
    }
  }

  process.stdin.on('end', () => {
    void shutdown('stdin closed');
  });
  connection.closed?.finally(() => {
    void shutdown('connection closed');
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void shutdown(signal);
    });
  }
}

/**
 * Handle what an editor sends in the order it was sent: yielding a tick between
 * frames lets a prompt start before the cancel right behind it runs, and a
 * close finish before the reopen that follows.
 */
function inArrivalOrder<T extends { readonly readable: ReadableStream<unknown>; readonly writable: WritableStream<unknown> }>(
  stream: T,
): { readonly readable: T['readable']; readonly writable: T['writable'] } {
  type Message = T['readable'] extends ReadableStream<infer M> ? M : never;
  const oneAtATime = new TransformStream<Message, Message>({
    async transform(message, controller) {
      controller.enqueue(message);
      await setImmediate();
    },
  });
  return {
    readable: stream.readable.pipeThrough(oneAtATime) as unknown as T['readable'],
    writable: stream.writable,
  };
}

void main().catch((error: unknown) => {
  process.stderr.write(`${AGENT_NAME}: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
