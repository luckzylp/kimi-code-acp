/**
 * ACP v2 (experimental draft) entry point.
 *
 * v2 keeps the same JSON-RPC envelope but renames several methods
 * (`auth/login`, `auth/logout`) and changes the update vocabulary
 * (`tool_call_update` only, `plan_update`, native terminal updates, explicit
 * `state_update` foreground states, and a `session/prompt` acceptance receipt
 * instead of a stop reason). This module serves v2 by delegating to the same
 * engine session machinery as v1; `v2-updates.ts` translates the updates.
 *
 * The v2 app is the draft API from the same @agentclientprotocol/sdk 2.12.x
 * package as v1 (entrypoint `experimental/v2/unstable`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';

import {
  authenticate,
  cancel,
  closeSession,
  deleteSession,
  forkSession,
  goalRequest,
  harnessOf,
  loadSession,
  rewindRequest,
  rewindSessionRequest,
  listSessions,
  logout,
  newSession,
  persistPromptKeys,
  prompt,
  quotaStatus,
  resumeSession,
  sessionInfo,
  sessionSurface,
  setConfigOption,
  setTitleRequest,
  steerRequest,
  type AgentState,
  type V2ClientLike,
} from './agent';
import { LOGIN_METHOD_ID } from './auth';
import { GOAL_METHOD, parseGoalRequest } from './goal-extension';
import { parseRewindRequest, REWIND_METHOD, REWIND_SESSION_METHOD } from './rewind';
import { readV2Capabilities, type ClientCapabilities } from './capabilities';
import { log } from './log';
import { isSea } from 'node:sea';

import { McpBridge } from './mcp-bridge';
import { listProviders } from './providers';
import { parseSteerRequest, STEER_METHOD } from './steering';
import { stateUpdate, toV2ConfigOptions } from './v2-updates';
import { ACP_AGENT_NAME, AGENT_NAME, VERSION } from './version';

const V2_PROTOCOL_VERSION = 2;

/**
 * The argv that re-enters this agent as the MCP proxy.
 *
 * A single executable application carries the script inside the binary, so
 * `process.argv[1]` is the binary itself and must not be passed again; the
 * bundled `.mjs` needs its own path before the subcommand.
 */
function bridgeArgs(socketPath: string): string[] {
  const self = process.argv[1];
  if (isSea() || self === undefined || self === process.execPath) return ['mcp-bridge', socketPath];
  return [self, 'mcp-bridge', socketPath];
}

/** Per-connection state for ACP-transport (type: "acp") MCP servers. */
interface AcpMcpRuntime {
  readonly caller: v2.McpOverAcpCaller;
  context: v2.AgentContext | undefined;
}

/**
 * v1 handlers throw the 2.12 SDK's RequestError; both apps share the class, but
 * a handler may still surface a plain Error. Rebuild the JSON-RPC error so the
 * client sees the real code and message instead of an internal error.
 */
function mapV2Error(error: unknown): never {
  if (error instanceof v2.RequestError) throw error;
  const candidate = error as { code?: unknown; message?: unknown; data?: unknown };
  if (typeof candidate?.code === 'number' && typeof candidate.message === 'string') {
    throw new v2.RequestError(candidate.code, candidate.message, candidate.data);
  }
  throw error;
}

function guarded<R>(run: () => R | Promise<R>): Promise<R> {
  return Promise.resolve()
    .then(run)
    .catch((error: unknown) => mapV2Error(error));
}

export function createV2App(state: AgentState): { app: v2.AgentApp } {
  const mcp: AcpMcpRuntime = {
    caller: new v2.McpOverAcpCaller({
      clientInfo: { name: AGENT_NAME, version: VERSION },
    }),
    context: undefined,
  };
  const app = v2
    .agent({ name: AGENT_NAME })
    .onConnect((connection) => {
      const client = connection.client;
      const view: V2ClientLike = {
        notify: (method, params) => client.notify(method as never, params as never),
        request: <Response>(
          method: string,
          params: unknown,
          options?: { cancellationSignal?: AbortSignal; stopWaitingOnCancel?: boolean },
        ) => client.request<Response>(method as never, params as never, options as never),
      };
      mcp.context = client;
      state.v2Client = view;
      // The router retires this route when a repeated `initialize` moves the
      // connection back to v1; nothing may keep talking to it afterwards.
      void connection.closed?.finally(() => {
        if (mcp.context === client) mcp.context = undefined;
        if (state.v2Client === view) state.v2Client = undefined;
      });
    })
    .onRequest('initialize', (context) => initialize(state, context.params))
    .onRequest('session/new', (context) => guarded(() => newSessionV2(state, context.params, mcp)))
    .onRequest('session/resume', (context) =>
      guarded(() => resumeSessionV2(state, context.params, mcp)),
    )
    .onRequest('session/fork', (context) => guarded(() => forkSessionV2(state, context.params, mcp)))
    .onRequest('session/list', (context) => guarded(() => listSessionsV2(state, context.params)))
    .onRequest('session/delete', (context) => guarded(() => deleteSessionV2(state, context.params)))
    .onRequest('session/close', (context) => guarded(() => closeSessionV2(state, context.params)))
    .onRequest('session/set_config_option', (context) =>
      guarded(() => setConfigOptionV2(state, context.params)),
    )
    .onRequest('session/set_title', (context) =>
      guarded(async () => (await setTitleRequest(state, context.params)) as never),
    )
    .onRequest('session/prompt', (context) =>
      guarded(() => promptV2(state, context.params, context.signal)),
    )
    .onRequest('providers/list', () => guarded(async () => (await listProviders(await harnessOf(state))) as never))
    .onRequest('providers/set', () => {
      throw v2.RequestError.invalidParams(undefined, 'provider management is not supported by the kimi engine');
    })
    .onRequest('providers/disable', () => {
      throw v2.RequestError.invalidParams(undefined, 'provider management is not supported by the kimi engine');
    })
    .onRequest('auth/login', (context) => guarded(() => authenticate(state, context.params as never)))
    .onRequest('auth/logout', (context) => guarded(() => logout(state, context.params as never)))
    .onRequest('quota/status', () => guarded(async () => (await quotaStatus(state)) as never))
    .onRequest(STEER_METHOD, parseSteerRequest, (context) =>
      guarded(() => steerRequest(state, context.params)),
    )
    .onRequest(GOAL_METHOD, parseGoalRequest, (context) =>
      guarded(async () => (await goalRequest(state, context.params)) as never),
    )
    // The spec method: the SDK parses `{sessionId, cursorId}` from its schema.
    .onRequest(REWIND_SESSION_METHOD, (context) =>
      guarded(async () => (await rewindSessionRequest(state, context.params)) as never),
    )
    .onRequest(REWIND_METHOD, parseRewindRequest, (context) =>
      guarded(async () => (await rewindRequest(state, context.params)) as never),
    )
    // Server-initiated MCP traffic for a request in flight. The caller routes
    // it to that request's bridge, which writes it to the engine's MCP client.
    .onNotification('mcp/message', (context) => mcp.caller.handleNotification(context))
    .onNotification('session/cancel', (context) => {
      cancel(state, context.params as never);
    });
  return { app };
}

function initialize(state: AgentState, params: v2.InitializeRequest): v2.InitializeResponse {
  state.protocol = 2;
  state.capabilities = readV2Capabilities(params.capabilities);
  log.info('acp: initialize v2', {
    protocolVersion: params.protocolVersion,
    client: params.info?.name,
    clientCapabilities: state.capabilities,
  });
  return initializeResponse(state.capabilities);
}

/** The v2 handshake payload, exported so contract tests can validate it. */
export function initializeResponse(capabilities?: ClientCapabilities): v2.InitializeResponse {
  return {
    protocolVersion: V2_PROTOCOL_VERSION,
    info: { name: ACP_AGENT_NAME, title: ACP_AGENT_NAME, version: VERSION },
    capabilities: {
      session: {
        prompt: { image: {}, embeddedContext: {} },
        mcp: { stdio: {}, http: {}, acp: {} },
        delete: {},
        fork: {},
        additionalDirectories: {},
        title: {},
      },
      // `providers/list` is served read-only; without this flag the method is
      // unadvertised and a client must get -32601.
      providers: {},
      // quota/status answers from the managed account's usage (ACP 2.13).
      quota: {},
    },
    // A terminal login method is only legal when the client advertises
    // `capabilities.auth.terminal` (ACP-AUTH-002).
    authMethods:
      capabilities?.authTerminal === true
        ? [
            {
              // v2 names the identifier `methodId` (v1 called it `id`).
              type: 'terminal',
              methodId: LOGIN_METHOD_ID,
              name: 'Login with Kimi account',
              description: 'Open the device-code login flow in a terminal.',
              args: ['login'],
              env: [],
            } as unknown as v2.AuthMethod,
          ]
        : [],
    // Agent-authored _meta keys must be reverse-DNS prefixed.
    _meta: { 'ai.moonshot/steering': { supported: true } },
  };
}

/** Translate a v2 MCP server list to the v1 shape the session machinery reads. */
function mcpServersForV1(servers: readonly v2.McpServer[] | null | undefined): never[] | undefined {
  if (servers === null || servers === undefined) return undefined;
  return servers.map((server) => {
    const record = server as unknown as Record<string, unknown>;
    if (record['type'] === 'stdio') {
      return {
        name: record['name'],
        command: record['command'],
        args: Array.isArray(record['args']) ? record['args'] : [],
        env: Array.isArray(record['env']) ? record['env'] : [],
      };
    }
    if (record['type'] === 'http') return record;
    // ACP-transport MCP servers need the 2.12 mcp/message tunnel, which this
    // adapter does not serve yet; an unadvertised transport is -32602.
    throw v2.RequestError.invalidParams(
      undefined,
      `unsupported MCP server transport: ${String(record['type'])}`,
    );
  }) as never[];
}

function assertAbsolute(value: string): void {
  if (!isAbsolute(value)) {
    throw v2.RequestError.invalidParams(undefined, `path must be absolute: ${value}`);
  }
}

function assertUniqueMcpNames(servers: readonly v2.McpServer[] | null | undefined): void {
  if (servers === null || servers === undefined) return;
  const seen = new Set<string>();
  for (const server of servers) {
    const name = (server as { readonly name?: unknown }).name;
    if (typeof name !== 'string') continue;
    if (seen.has(name)) {
      throw v2.RequestError.invalidParams(undefined, `duplicate MCP server name: ${name}`);
    }
    seen.add(name);
  }
}

interface PreparedAcpMcp {
  readonly synthetic: Array<Record<string, unknown>>;
  readonly bridges: McpBridge[];
  attach(sessionId: string): void;
  dispose(): Promise<void>;
}

/**
 * Turn a session's `type: "acp"` MCP servers into stdio proxies for the
 * engine: each bridge listens on a socket, the engine spawns
 * `kimi-acp mcp-bridge <socket>` as a normal stdio server, and this side
 * tunnels the inner MCP messages through ACP `mcp/message`.
 */
async function prepareAcpMcpServers(
  runtime: AcpMcpRuntime,
  servers: readonly v2.McpServer[] | null | undefined,
  sessionId?: string,
): Promise<PreparedAcpMcp> {
  const bridges: McpBridge[] = [];
  const synthetic: Array<Record<string, unknown>> = [];
  let activeSessionId = sessionId;
  const dispose = async (): Promise<void> => {
    await Promise.all(bridges.map((bridge) => bridge.dispose()));
  };
  try {
    for (const server of servers ?? []) {
      const record = server as unknown as Record<string, unknown>;
      if (record['type'] !== 'acp') continue;
      const serverId = String(record['serverId']);
      let bridge: McpBridge;
      bridge = new McpBridge({
        key: serverId,
        request: async (method, params) => {
          if (runtime.context === undefined) {
            throw new Error('ACP connection is not bound');
          }
          const options = {
            ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
            onNotification: (note: { method: string; params?: unknown }) => {
              bridge.deliver({
                method: note.method,
                ...(note.params === undefined || note.params === null
                  ? {}
                  : { params: note.params }),
              });
            },
          };
          const outcome = await runtime.caller.request(
            runtime.context,
            serverId,
            method,
            (params ?? null) as Record<string, unknown> | null,
            options,
          );
          if ('error' in outcome) {
            const failure = new Error(outcome.error.message) as Error & {
              code: number;
              data?: unknown;
            };
            failure.code = outcome.error.code;
            failure.data = outcome.error.data;
            throw failure;
          }
          return outcome.result;
        },
        notify: (method, params) => {
          if (runtime.context === undefined) return;
          void runtime
            .caller.request(
              runtime.context,
              serverId,
              method,
              (params ?? null) as Record<string, unknown> | null,
              {
                ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
              },
            )
            .catch((error: unknown) => {
              log.warn('acp: MCP client notification failed', {
                serverId,
                method,
                error: error instanceof Error ? error.message : String(error),
              });
            });
        },
      });
      const socketPath = await bridge.listen();
      synthetic.push({
        name: record['name'],
        command: process.execPath,
        args: [...bridgeArgs(socketPath)],
        env: [],
      });
      bridges.push(bridge);
    }
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    synthetic,
    bridges,
    attach: (id: string) => {
      activeSessionId = id;
    },
    dispose,
  };
}

function rememberSessionBridges(
  state: AgentState,
  sessionId: string,
  bridges: readonly McpBridge[],
): void {
  if (bridges.length === 0) return;
  const existing = state.mcpSessionBridges.get(sessionId) ?? [];
  state.mcpSessionBridges.set(sessionId, [...existing, ...bridges]);
}
async function newSessionV2(
  state: AgentState,
  params: v2.NewSessionRequest,
  mcp: AcpMcpRuntime,
): Promise<v2.NewSessionResponse> {
  assertAbsolute(params.cwd);
  for (const dir of params.additionalDirectories ?? []) assertAbsolute(dir);
  assertUniqueMcpNames(params.mcpServers);
  const decls = params.mcpServers ?? [];
  const prepared = await prepareAcpMcpServers(mcp, decls);
  try {
    const transport = decls.filter((server) => {
      return (server as unknown as Record<string, unknown>)['type'] !== 'acp';
    });
    const response = await newSession(state, {
      cwd: params.cwd,
      ...(params.additionalDirectories === undefined
        ? {}
        : { additionalDirectories: params.additionalDirectories }),
      ...(decls.length === 0
        ? {}
        : { mcpServers: [...(mcpServersForV1(transport) ?? []), ...prepared.synthetic] }),
    } as never);
    prepared.attach(response.sessionId);
    rememberSessionBridges(state, response.sessionId, prepared.bridges);
    return {
      sessionId: response.sessionId as never,
      ...(response.configOptions === undefined
        ? {}
        : {
            configOptions: toV2ConfigOptions(
              response.configOptions as unknown as Record<string, unknown>[],
            ) as never,
          }),
    };
  } catch (error) {
    await prepared.dispose();
    throw error;
  }
}

async function resumeSessionV2(
  state: AgentState,
  params: v2.ResumeSessionRequest,
  mcp: AcpMcpRuntime,
): Promise<v2.ResumeSessionResponse> {
  assertAbsolute(params.cwd);
  for (const dir of params.additionalDirectories ?? []) assertAbsolute(dir);
  assertUniqueMcpNames(params.mcpServers);
  const replayFrom = params.replayFrom ?? undefined;
  if (replayFrom !== undefined && replayFrom.type !== 'start') {
    throw v2.RequestError.invalidParams(undefined, 'unsupported replayFrom cursor');
  }
  const decls = params.mcpServers ?? [];
  const prepared = await prepareAcpMcpServers(mcp, decls, params.sessionId);
  try {
    const transport = decls.filter((server) => {
      return (server as unknown as Record<string, unknown>)['type'] !== 'acp';
    });
    const common = {
      sessionId: params.sessionId,
      cwd: params.cwd,
      ...(params.additionalDirectories === undefined
        ? {}
        : { additionalDirectories: params.additionalDirectories }),
      ...(decls.length === 0
        ? {}
        : { mcpServers: [...(mcpServersForV1(transport) ?? []), ...prepared.synthetic] }),
    };
    let configOptions: readonly Record<string, unknown>[] = [];
    if (replayFrom !== undefined) {
      const loaded = await loadSession(state, common as never);
      configOptions = (loaded.configOptions ?? []) as unknown as Record<string, unknown>[];
      // The replay ends with exactly one `replay_complete` before the current
      // state snapshot and the response.
      await notifyUpdate(state, params.sessionId, { sessionUpdate: 'replay_complete' });
    } else {
      const resumed = await resumeSession(state, common as never);
      configOptions = (resumed.configOptions ?? []) as unknown as Record<string, unknown>[];
    }
    rememberSessionBridges(state, params.sessionId, prepared.bridges);
    const info = sessionInfo(state, params.sessionId);
    await notifyUpdate(state, params.sessionId, {
      sessionUpdate: 'session_info_update',
      ...(info ?? {}),
    });
    await sendState(state, params.sessionId, 'idle');
    return {
      ...(configOptions.length === 0
        ? {}
        : { configOptions: toV2ConfigOptions(configOptions) as never }),
    };
  } catch (error) {
    await prepared.dispose();
    throw error;
  }
}

async function forkSessionV2(
  state: AgentState,
  params: v2.ForkSessionRequest,
  mcp: AcpMcpRuntime,
): Promise<v2.ForkSessionResponse> {
  const decls = params.mcpServers ?? [];
  const prepared = await prepareAcpMcpServers(mcp, decls);
  try {
    const transport = decls.filter((server) => {
      return (server as unknown as Record<string, unknown>)['type'] !== 'acp';
    });
    const response = await forkSession(state, {
      ...(params as unknown as Record<string, unknown>),
      ...(decls.length === 0
        ? {}
        : { mcpServers: [...(mcpServersForV1(transport) ?? []), ...prepared.synthetic] }),
    } as never);
    prepared.attach(response.sessionId);
    rememberSessionBridges(state, response.sessionId, prepared.bridges);
    const surface = await sessionSurface(state, response.sessionId);
    return {
      sessionId: response.sessionId as never,
      ...(surface === undefined
        ? {}
        : {
            configOptions: toV2ConfigOptions(
              surface.configOptions as unknown as Record<string, unknown>[],
            ) as never,
          }),
    };
  } catch (error) {
    await prepared.dispose();
    throw error;
  }
}

async function listSessionsV2(
  state: AgentState,
  params: v2.ListSessionsRequest,
): Promise<v2.ListSessionsResponse> {
  const response = await listSessions(state, params as never);
  return {
    sessions: response.sessions.map((session) => ({
      sessionId: session.sessionId,
      cwd: session.cwd,
      ...(session.title === undefined ? {} : { title: session.title }),
      ...(session.updatedAt === undefined ? {} : { updatedAt: session.updatedAt }),
    })) as never,
  };
}

async function deleteSessionV2(
  state: AgentState,
  params: v2.DeleteSessionRequest,
): Promise<v2.DeleteSessionResponse> {
  return (await deleteSession(state, params as never)) as never;
}

async function closeSessionV2(
  state: AgentState,
  params: v2.CloseSessionRequest,
): Promise<v2.CloseSessionResponse> {
  return (await closeSession(state, params as never)) as never;
}

async function setConfigOptionV2(
  state: AgentState,
  params: v2.SetSessionConfigOptionRequest,
): Promise<v2.SetSessionConfigOptionResponse> {
  const response = await setConfigOption(state, params as never);
  return {
    configOptions: toV2ConfigOptions(
      response.configOptions as unknown as Record<string, unknown>[],
    ) as never,
  } as never;
}

/**
 * `session/prompt` in v2 is an acceptance receipt: the response carries the
 * inserted user message id and the turn completes later via `state_update`.
 * The v1 run model still owns the turn, so the bridge's updates are translated
 * as before and the idle state is sent when @moonshot-ai/kimi-code settles it.
 */
async function promptV2(
  state: AgentState,
  params: v2.PromptRequest,
  signal: AbortSignal,
): Promise<v2.PromptResponse> {
  const entry = state.sessions.get(params.sessionId);
  if (entry === undefined) throw v2.RequestError.sessionNotFound(params.sessionId);
  if (params.prompt.length === 0) {
    throw v2.RequestError.invalidParams(undefined, 'the prompt has no content');
  }
  validatePromptContent(params.prompt);

  const key = params.idempotencyKey ?? undefined;
  if (key !== undefined && (key.length === 0 || key.length > 255)) {
    throw v2.RequestError.invalidParams(undefined, 'idempotencyKey must be 1 to 255 characters');
  }
  // Only the digest is stored: a raw key must never reach session metadata.
  const keyHash =
    key === undefined
      ? undefined
      : createHash('sha256').update(`${params.sessionId}\n${key}`).digest('hex');
  let keys = state.v2PromptKeys.get(params.sessionId);
  if (keys === undefined) {
    keys = new Map();
    state.v2PromptKeys.set(params.sessionId, keys);
  }
  if (keyHash !== undefined) {
    const recorded = keys.get(keyHash);
    if (recorded !== undefined) return { messageId: recorded } as never;
  }

  const messageId = keyHash === undefined ? randomUUID() : keyedMessageId(keyHash);
  if (keyHash !== undefined) {
    keys.set(keyHash, messageId);
    // Durable even when the keyed prompt is the last thing before a restart.
    await persistPromptKeys(entry.session, keys);
  }
  // The user message is inserted before the receipt is sent; the client may
  // render the update before or after the response.
  await notifyUpdate(state, params.sessionId, {
    sessionUpdate: 'user_message',
    messageId,
    content: params.prompt,
  });
  await sendState(state, params.sessionId, 'running');

  const run = prompt(state, params as never, signal, messageId);
  void run
    .then(async (stop) => {
      await sendState(state, params.sessionId, 'idle', stop.stopReason);
    })
    .catch(async (error: unknown) => {
      log.warn('acp: v2 prompt failed', {
        sessionId: params.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      await sendState(state, params.sessionId, 'idle', 'refusal');
    });
  return { messageId } as never;
}

/** A stable UUIDv8 message id from the session/key digest (the raw key is never stored). */
function keyedMessageId(hash: string): string {
  const variant = ((parseInt(hash[16]!, 16) & 0x3) | 0x8).toString(16);
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `8${hash.slice(13, 16)}`,
    `${variant}${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join('-');
}

/** Content v2 may insert: text/resource_link always, image/resource per initialize. */
function validatePromptContent(blocks: readonly v2.ContentBlock[]): void {
  for (const block of blocks) {
    const type = (block as { type?: unknown }).type;
    if (type === 'text' || type === 'resource_link' || type === 'resource' || type === 'image') {
      continue;
    }
    throw v2.RequestError.invalidParams(
      undefined,
      `unsupported content block type: ${String(type)}`,
    );
  }
}

async function notifyUpdate(state: AgentState, sessionId: string, update: Record<string, unknown>): Promise<void> {
  try {
    await state.v2Client?.notify('session/update', { sessionId, update } as never);
  } catch (error) {
    log.warn('acp: failed to send v2 update', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function sendState(
  state: AgentState,
  sessionId: string,
  value: 'running' | 'idle' | 'requires_action',
  stopReason?: string,
): Promise<void> {
  await notifyUpdate(state, sessionId, stateUpdate(value, stopReason));
}
