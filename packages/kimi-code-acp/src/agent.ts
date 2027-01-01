/**
 * The ACP agent surface (ADR 0001).
 *
 * - `initialize`, `session/new`, `session/load`, `session/resume`,
 *   `session/fork`, `session/list`, `session/delete`, `session/close`
 * - `session/prompt` / `session/cancel` on top of the run model
 * - config options (model, thinking, mode) and `session/set_mode`
 * - skills advertised as slash commands
 *
 * Tool execution belongs to the agent (the engine), never to the client: the
 * client renders a card and, for commands, a terminal fed through `_meta`.
 * That removes the whole `terminal/*` reverse-RPC failure class.
 */
import {
  agent,
  type AgentApp,
  type AgentContext,
  type CancelNotification,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type DeleteSessionRequest,
  type DeleteSessionResponse,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type LogoutRequest,
  type LogoutResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type AvailableCommand,
  type ListProvidersResponse,
  type McpServer as AcpMcpServer,
  type SessionConfigOption,
  type SessionModeState,
  type ToolCallContent,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type QuotaPool,
  type RewindSessionResponse,
  methods,
  RequestError,
} from '@agentclientprotocol/sdk/unstable';
import { ConfigTarget, IConfigService } from '@moonshot-ai/agent-core-v2';
import {
  createKimiHarness,
  parseDaemonFileUrl,
  parseImageDataUrl,
  sameDir,
  type KimiHarness,
  type PromptPart,
  type Session as KimiSession,
} from '@moonshot-ai/kimi-code-sdk';

import {
  AIR_AGENT_CAPABILITIES,
  airGoalCapability,
  airMeta,
  parseRenameRequest,
  parseSetTitleRequest,
  RENAME_METHOD,
  SET_TITLE_METHOD,
  type RenameRequest,
} from './air-extension';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { LOGIN_METHOD_ID, terminalAuthMethod } from './auth';
import {
  batchGetSessions,
  LIST_CHANGES_METHOD,
  LIST_SUBSCRIBE_METHOD,
  LIST_UNSUBSCRIBE_METHOD,
  parseBatchGetRequest,
  parseSubscribeRequest,
  parseUnsubscribeRequest,
  sessionRow,
  SESSION_BATCH_GET_METHOD,
  type BatchGetRequest,
  type SessionRow,
  type SubscribeRequest,
  type UnsubscribeRequest,
} from './session-index';

import {
  fallbackTitle,
  generateTitle,
  preprocessPrompt,
  parseTitleSettings,
  resolveTitleConfig,
  withTitleLock,
} from './title';
import { readClientCapabilities, type ClientCapabilities } from './capabilities';
import {
  availableBuiltinCommands,
  expandPluginBody,
  parseSlashCommand,
  pluginSlashCommands,
  runBuiltinCommand,
  type CommandRuntime,
} from './commands';
import {
  ACP_MODES,
  acpModeToToggles,
  buildConfigOptions,
  isAcpModeId,
  modeOf,
  modelEntries,
} from './config-options';
import { GOAL_METHOD, parseGoalRequest, type GoalRequest } from './goal-extension';
import { log } from './log';
import { liveModels, mergeModelEntries, sessionAdditionalDirs, startingThinking } from './models';
import { listProviders } from './providers';
import { McpBridge } from './mcp-bridge';
import { buildPrompt, unreadableAttachments } from './prompt';
import { quotaPools } from './quota';
import { QuotaChannel } from './quota-watch';
import type { AcpImage } from './content';
import {
  firstTypedPrompt,
  firstUserText,
  projectReplay,
  recordsFromContextHistory,
  replayImageUrls,
  replayedTurnIndexByMessageId,
  replayedUserMessageIds,
  type ReplayRecord,
} from './replay';
import {
  parseRewindRequest,
  REWIND_METHOD,
  REWIND_SESSION_METHOD,
  type RewindRequest,
  type RewindResponse,
} from './rewind';
import { chunkPrimer, toV2Updates } from './v2-updates';
import {
  parseSteerRequest,
  STEER_METHOD,
  STEERING_CAPABILITY,
  type SteerRequest,
  type SteerResponse,
} from './steering';
import { questionAnswersFromElicitation, questionFormRequest } from './questions';
import { displayTitle, SessionBridge } from './session';
import { acpToolCallId, displayDiff, toolKind } from './tool-calls';
import { ACP_AGENT_NAME, AGENT_NAME, KIMI_CODE_IDENTITY, VERSION } from './version';

/** ACP protocol version this adapter speaks. Zed negotiates down from v2 on its own. */
const PROTOCOL_VERSION = 1;

/** How many completed turns may end without a title before this session stops asking. */

interface SessionEntry {
  readonly session: KimiSession;
  readonly bridge: SessionBridge;
  /** Serializes every rename of this session: the last writer is the user's. */
  titleLock: Promise<void>;
  /** A final title (user-set or generated): no later generation may replace it. */
  titled: boolean;
  /** The first user text, kept for adapter-side title generation. */
  firstUserText?: string;
  /**
   * Automatic title generation has run, or must not run for this session
   * (restored, forked, or already renamed by the user).
   */
  autoTitleAttempted: boolean;
  /** The fallback is on screen; the one model call awaits the first turn. */
  autoTitlePending: boolean;
  /** Snapshot of the automatic-titles setting at session creation. */
  autoTitleEnabled: boolean;
  /** Bumped per attempt; a generation whose id is stale never applies. */
  titleGeneration: number;
  /** Cancels the in-flight title request when the user renames the session. */
  titleAbort?: AbortController;
  /** Warnings already reported to this client, so a refresh does not repeat them. */
  readonly warnedConfigWarnings: Set<string>;
  readonly warnedSessionWarnings: Set<string>;
  readonly warnedMcpFailures: Set<string>;
}

/** The v2 client connection, shared with `v2.ts` (notify/request only). */
export interface V2ClientLike {
  notify(method: string, params: unknown): Promise<void>;
  request<Response = unknown>(
    method: string,
    params: unknown,
    options?: { cancellationSignal?: AbortSignal; stopWaitingOnCancel?: boolean },
  ): Promise<Response>;
}

/** The engine's "no such session" error, from resume/load/fork/delete. */
function isSessionNotFoundError(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code;
  if (code === 'session.not_found') return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /\bsession\b[^.]*\bnot found\b|\bnot found\b[^.]*\bsession\b/i.test(message);
}

/** A rejected config value is a client error (-32602), not an internal one. */
function isInvalidConfigValueError(error: unknown): boolean {
  const record = error as { readonly code?: unknown; readonly message?: unknown } | null | undefined;
  const code = record?.code;
  if (
    code === 'config.invalid' ||
    code === 'model.config_invalid' ||
    code === 'session.model_empty' ||
    code === 'session.thinking_empty'
  ) {
    return true;
  }
  const message = typeof record?.message === 'string' ? record.message : '';
  return /is not configured in config\.toml|unknown (model|thinking)|invalid (model|thinking)/i.test(message);
}

async function applyConfigValue(apply: () => Promise<void>): Promise<void> {
  try {
    await apply();
  } catch (error) {
    if (isInvalidConfigValueError(error)) {
      throw RequestError.invalidParams(
        undefined,
        error instanceof Error ? error.message : String(error),
      );
    }
    throw error;
  }
}

export interface AgentState {
  capabilities: ClientCapabilities;
  harness: KimiHarness | undefined;
  readonly sessions: Map<string, SessionEntry>;
  client: AgentContext | undefined;
  v2Client: V2ClientLike | undefined;
  /**
   * The protocol version the connection is routed to. A repeated `initialize`
   * can move an ACP 2.13 connection between v1 and v2, and a session created
   * after the move must write in the vocabulary of the route it is on — the
   * initialize handler of that app sets it before the client sees anything.
   */
  protocol: 1 | 2;
  /** The connection's quota snapshot and its `quota/status_update` pushes. */
  quota?: QuotaChannel;
  /** AIR `_session/list` subscriptions by id. */
  readonly listSubscriptions: Map<string, { readonly cwd: string }>;
  /** MCP-over-ACP bridges owned by an ACP session. */
  readonly mcpSessionBridges: Map<string, McpBridge[]>;
  /** v2 `idempotencyKey` → inserted user message id, per session. */
  readonly v2PromptKeys: Map<string, Map<string, string>>;
  /** Sessions deleted on this connection; the engine index can lag a beat. */
  readonly deletedSessions: Set<string>;
  /** Per-session lifecycle chain: load, resume, close and delete run in arrival order. */
  readonly sessionOps: Map<string, Promise<unknown>>;
  /** Harness subscriptions that must be dropped when the connection closes. */
  readonly harnessDisposers: Array<() => void>;
}

export function createAgentState(): AgentState {
  return {
    capabilities: readClientCapabilities(undefined),
    harness: undefined,
    sessions: new Map(),
    client: undefined,
    v2Client: undefined,
    protocol: 1,
    mcpSessionBridges: new Map(),
    v2PromptKeys: new Map(),
    deletedSessions: new Set(),
    listSubscriptions: new Map(),
    sessionOps: new Map(),
    harnessDisposers: [],
  };
}

export function createAgentApp(
  state: AgentState = createAgentState(),
): { app: AgentApp; close: () => Promise<void> } {

  const app = agent({ name: AGENT_NAME })
    .onConnect((connection) => {
      const client = connection.client;
      state.client = client;
      // The router retires this route when a repeated `initialize` moves the
      // connection to the other protocol version. Sessions resolve whichever
      // client is live when they send, so a closed one must not linger here.
      void connection.closed?.finally(() => {
        if (state.client === client) state.client = undefined;
      });
    })
    .onRequest('initialize', (context) => initialize(state, context.params))
    .onRequest('session/new', (context) => newSession(state, context.params))
    .onRequest('session/load', (context) => loadSession(state, context.params))
    .onRequest('session/resume', (context) => resumeSession(state, context.params))
    .onRequest('session/list', (context) => listSessions(state, context.params))
    .onRequest('session/delete', (context) => deleteSession(state, context.params))
    .onRequest('session/close', (context) => closeSession(state, context.params))
    .onRequest('session/fork', (context) => forkSession(state, context.params))
    .onRequest('authenticate', (context) => authenticate(state, context.params))
    .onRequest('providers/list', async () => {
      return (await listProviders(await harnessOf(state))) as unknown as ListProvidersResponse;
    })
    .onRequest('providers/set', () => {
      throw RequestError.invalidParams(undefined, 'provider management is not supported by the kimi engine');
    })
    .onRequest('providers/disable', () => {
      throw RequestError.invalidParams(undefined, 'provider management is not supported by the kimi engine');
    })
    .onRequest('logout', (context) => logout(state, context.params))
    .onRequest('quota/status', () => quotaStatus(state))
    .onRequest('session/set_mode', (context) => setMode(state, context.params))
    .onRequest(STEER_METHOD, parseSteerRequest, (context) => steerRequest(state, context.params))
    .onRequest(GOAL_METHOD, parseGoalRequest, (context) => goalRequest(state, context.params))
    // The spec method: the SDK parses `{sessionId, cursorId}` from its schema.
    .onRequest(REWIND_SESSION_METHOD, (context) => rewindSessionRequest(state, context.params))
    .onRequest(REWIND_METHOD, parseRewindRequest, (context) => rewindRequest(state, context.params))
    .onRequest(RENAME_METHOD, parseRenameRequest, (context) => renameRequest(state, context.params))
    .onRequest(SET_TITLE_METHOD, parseSetTitleRequest, (context) => setTitleRequest(state, context.params))
    .onRequest(SESSION_BATCH_GET_METHOD, parseBatchGetRequest, (context) =>
      batchGetRequest(state, context.params),
    )
    .onRequest(LIST_SUBSCRIBE_METHOD, parseSubscribeRequest, (context) =>
      subscribeRequest(state, context.params),
    )
    .onRequest(LIST_UNSUBSCRIBE_METHOD, parseUnsubscribeRequest, (context) =>
      unsubscribeRequest(state, context.params),
    )
    .onRequest('session/set_config_option', (context) => setConfigOption(state, context.params))
    .onRequest(SET_MODEL_METHOD, parseSetSessionModel, (context) => setSessionModel(state, context.params))
    .onRequest('session/prompt', (context) => prompt(state, context.params, context.signal))
    .onNotification('session/cancel', (context) => {
      cancel(state, context.params);
    });

  return { app, close: () => close(state) };
}

function initialize(state: AgentState, params: InitializeRequest): InitializeResponse {
  state.protocol = 1;
  // `initialize` may be sent again, and a repeat that arrives after another
  // request reaches this app as the client wrote it — in the v2 shape when it
  // asks for v2, which has no `clientCapabilities`. Only a request that
  // declares them replaces what the first handshake established.
  if (params.clientCapabilities !== undefined) {
    state.capabilities = readClientCapabilities(params.clientCapabilities);
  }
  // The quota capability is advertised from here on, and so may its updates be.
  quotaChannel(state);
  log.info('acp: initialize', {
    version: VERSION,
    protocolVersion: params.protocolVersion,
    clientCapabilities: state.capabilities,
  });
  return initializeResponse(state.capabilities);
}

/** The v1 handshake payload, exported so contract tests can validate it. */
export function initializeResponse(capabilities?: ClientCapabilities): InitializeResponse {
  const air =
    capabilities?.air === true
      ? airMeta({ capabilities: [...AIR_AGENT_CAPABILITIES], goal: airGoalCapability() })
      : {};
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: ACP_AGENT_NAME, title: ACP_AGENT_NAME, version: VERSION },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, embeddedContext: true },
      // stdio is always available; these are the remote transports we can run.
      mcpCapabilities: { http: true, sse: true },
      // `logout` is callable, as in the official server.
      auth: { logout: {} },
      // quota/status answers from the managed account's usage; empty for an
      // account that has none (a custom API key).
      quota: {},
      // providers/list is served read-only; see providers.ts.
      providers: {},
      // Optional session methods this agent implements, so a client can gate
      // them: history listing/deletion, fork, resume, close, titles, and the
      // extra workspace roots a multi-root client sends on lifecycle requests.
      // `additionalDirectories` must be advertised or Zed hides its other
      // roots and shows the "doesn't support multi-root workspaces" callout.
      sessionCapabilities: {
        list: {},
        delete: {},
        fork: {},
        resume: {},
        close: {},
        title: {},
        additionalDirectories: {},
      },
    },
    // A terminal login method is only legal when the client says it can open
    // one: `clientCapabilities.auth.terminal` (ACP-AUTH-002).
    authMethods: capabilities?.authTerminal === true ? [terminalAuthMethod()] : [],
    // The ACP steering extension: a client may inject into the running turn.
    _meta: { ...STEERING_CAPABILITY, ...air },
  };
}

/**
 * `quota/status`: the managed account's quota as ACP pools (ACP 2.13).
 *
 * The account API is not free and a client may poll the method, so one snapshot
 * is reused; a failed or absent read is remembered as empty too, which keeps a
 * signed-out session from retrying on every call. The channel also pushes
 * `quota/status_update` when the account's snapshot changes.
 */
export async function quotaStatus(state: AgentState): Promise<{ pools: QuotaPool[] }> {
  return { pools: await quotaChannel(state).snapshot() };
}

/**
 * The connection's quota channel. It is created at `initialize` — the point
 * after which ACP allows the agent to send `quota/status_update` — so a turn
 * that ends before the first `quota/status` still refreshes the client.
 */
function quotaChannel(state: AgentState): QuotaChannel {
  state.quota ??= new QuotaChannel({
    read: async () => {
      try {
        return await readQuota(state);
      } catch (error) {
        // A custom API key, a signed-out account or an unreachable endpoint.
        log.info('acp: no managed quota to report', {
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },
    send: (pools) => sendQuotaUpdate(state, pools),
  });
  return state.quota;
}

/** One `quota/status_update`: the full snapshot, which replaces the client's. */
function sendQuotaUpdate(state: AgentState, pools: QuotaPool[]): void {
  const notification = { pools };
  const v1 = state.client;
  const v2 = state.v2Client;
  if (v1 === undefined && v2 === undefined) return;
  const sent =
    v1 === undefined
      ? v2!.notify('quota/status_update', notification)
      : v1.notify(methods.client.quota.statusUpdate, notification);
  void Promise.resolve(sent).catch((error: unknown) => {
    log.warn('acp: quota/status_update failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/** The account API is a network call; a hung one must not hold the method open. */
const QUOTA_TIMEOUT_MS = 8_000;

async function readQuota(state: AgentState): Promise<QuotaPool[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const harness = await harnessOf(state);
    const usage = await Promise.race([
      harness.auth.getManagedUsage(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), QUOTA_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    return quotaPools(usage);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function harnessOf(state: AgentState): Promise<KimiHarness> {
  // `clientKind: 'acp'` matches the official ACP server: the engine then
  // keeps ACP-only defaults (prompt prediction off unless config enables it,
  // ACP visibility for sessions/tools).
  state.harness ??= createKimiHarness({ identity: KIMI_CODE_IDENTITY, clientKind: 'acp' });
  if (state.harnessDisposers.length === 0) {
    // A config.toml mistake (for example an unreadable [permission] block) is
    // otherwise silent in an editor: surface the engine's own diagnostics as
    // warnings when they appear or change.
    state.harnessDisposers.push(
      state.harness.onConfigDiagnosticsChanged(() => {
        for (const entry of state.sessions.values()) void reportSessionWarnings(state, entry);
      }),
    );
  }
  return state.harness;
}

/** The model entries the session offers: configured aliases enriched by the live catalog. */
async function sessionModels(state: AgentState, session: KimiSession): Promise<ReturnType<typeof modelEntries>> {
  const config = await (await harnessOf(state)).getConfig();
  return mergeModelEntries(modelEntries(config), await liveModels(session));
}

/** The pickers every session response carries: config options and modes. */
async function surface(
  state: AgentState,
  session: KimiSession,
): Promise<{ configOptions: SessionConfigOption[]; modes: SessionModeState }> {
  const status = await session.getStatus();
  const models = await sessionModels(state, session);
  return {
    configOptions: buildConfigOptions(models, status),
    modes: {
      currentModeId: modeOf(status) as SessionModeState['currentModeId'],
      availableModes: ACP_MODES.map((mode) => ({
        id: mode.id,
        name: mode.name,
        description: mode.description,
      })) as SessionModeState['availableModes'],
    },
  };
}

/** Bounded, session-scoped journal of v2 idempotency key hashes. */
const IDEMPOTENCY_METADATA_KEY = 'acpIdempotency';
const MAX_IDEMPOTENCY_ENTRIES = 128;

function storedPromptKeys(session: KimiSession): Map<string, string> {
  const keys = new Map<string, string>();
  const custom = session.getResumeState()?.sessionMetadata?.custom as
    | Record<string, unknown>
    | undefined;
  const stored = custom?.[IDEMPOTENCY_METADATA_KEY] as { entries?: unknown } | undefined;
  if (!Array.isArray(stored?.entries)) return keys;
  for (const entry of stored.entries) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [hash, messageId] = entry;
    if (typeof hash === 'string' && typeof messageId === 'string') keys.set(hash, messageId);
  }
  return keys;
}

/**
 * Persist the keys of a session's prompts in its custom metadata, where a
 * resume or load reads them back after an agent restart. The journal is
 * bounded: a key evicted from it may be replayed once.
 */
export async function persistPromptKeys(
  session: KimiSession,
  keys: ReadonlyMap<string, string>,
): Promise<void> {
  const entries = [...keys.entries()].slice(-MAX_IDEMPOTENCY_ENTRIES);
  try {
    await session.updateMetadata({
      [IDEMPOTENCY_METADATA_KEY]: { entries },
    });
  } catch (error) {
    log.warn('acp: failed to persist idempotency keys', {
      sessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The stored title/timestamp for a registered session, for v2 session_info_update. */
export function sessionInfo(
  state: AgentState,
  sessionId: string,
): { title?: string; updatedAt: string } | undefined {
  const entry = state.sessions.get(sessionId);
  const summary = entry?.session.summary;
  if (summary === undefined) return undefined;
  const title = displayTitle(summary);
  return {
    ...(title === undefined ? {} : { title }),
    updatedAt: new Date(summary.updatedAt).toISOString(),
  };
}

/** The config pickers for an already-registered session, for v2 responses. */
export async function sessionSurface(
  state: AgentState,
  sessionId: string,
): Promise<{ configOptions: SessionConfigOption[]; modes: SessionModeState } | undefined> {
  const entry = state.sessions.get(sessionId);
  if (entry === undefined) return undefined;
  return surface(state, entry.session);
}

export async function newSession(state: AgentState, params: NewSessionRequest): Promise<NewSessionResponse> {
  await assertWorkingDirectory(params.cwd);
  await assertAdditionalDirectories(params.additionalDirectories);
  const harness = await harnessOf(state);
  const config = await harness.getConfig();
  const model = config.defaultModel;
  if (model === undefined) {
    throw RequestError.authRequired(
      undefined,
      'No model configured. Run `kimi` once to log in, or set default_model in config.toml.',
    );
  }
  const session = await harness.createSession({
    workDir: params.cwd,
    model,
    ...(params.additionalDirectories === undefined || params.additionalDirectories.length === 0
      ? {}
      : { additionalDirs: params.additionalDirectories }),
  });
  // Connect the client's servers before the first turn so their tools are
  // available to the model from the start.
  await attachClientMcpServers(session, params.mcpServers ?? []);
  const entry = await registerSession(state, session);
  // Snapshot the switch now: the fallback must be shown at the first prompt,
  // before an async config read could answer whether titles are enabled.
  entry.autoTitleEnabled = resolveTitleConfig(config, parseTitleSettings()).enabled;
  const { configOptions, modes } = await surface(state, session);
  log.info('acp: session created', {
    version: VERSION,
    sessionId: session.id,
    cwd: params.cwd,
    model,
    // v1 holds a run through a background task's result turn, so the client
    // keeps Stop/queue; v2 reports foreground state explicitly.
    holdForTaskResults: state.protocol !== 2,
  });
  void notifyListChange(state, session.id);
  scheduleSurfaceUpdates(state, entry);
  return { sessionId: session.id, configOptions, modes };
}

/** Map an ACP MCP server declaration onto the engine's config, or undefined. */
function toEngineMcpServer(server: AcpMcpServer, index: number): EngineMcpServer | undefined {
  const record = server as unknown as Record<string, unknown>;
  const name =
    typeof record['name'] === 'string' && record['name'].length > 0 ? record['name'] : `client-mcp-${String(index)}`;
  const type = typeof record['type'] === 'string' ? record['type'] : undefined;
  if (type === 'http' || type === 'sse') {
    if (typeof record['url'] !== 'string') return undefined;
    const headers = nameValueRecord(record['headers']);
    return {
      name,
      transport: type,
      url: record['url'],
      deferred: false,
      ...(headers === undefined ? {} : { headers }),
    };
  }
  if (typeof record['command'] !== 'string') return undefined;
  const args = Array.isArray(record['args'])
    ? record['args'].filter((arg): arg is string => typeof arg === 'string')
    : [];
  const env = nameValueRecord(record['env']);
  return {
    name,
    transport: 'stdio',
    command: record['command'],
    // A stdio server runs in an environment, and the session requires the
    // config to say which (2.9.0): `local` is this machine, the only one an
    // ACP client can declare a command for.
    environment_id: 'local',
    // Client-declared servers are for this prompt: expose their tools inline
    // rather than behind the deferred-tool discovery flow.
    deferred: false,
    ...(args.length === 0 ? {} : { args }),
    ...(env === undefined ? {} : { env }),
  };
}

type EngineMcpServer = Parameters<KimiSession['addMcpServer']>[0];

/**
 * ACP spells environment variables and headers as `[{name, value}]` (v1) or a
 * plain record (v2); the engine wants a record either way.
 */
function nameValueRecord(value: unknown): Record<string, string> | undefined {
  if (Array.isArray(value)) {
    const entries = value.flatMap((item): Array<[string, string]> => {
      if (typeof item !== 'object' || item === null) return [];
      const record = item as Record<string, unknown>;
      return typeof record['name'] === 'string' && typeof record['value'] === 'string'
        ? [[record['name'], record['value']]]
        : [];
    });
    return entries.length === 0 ? undefined : Object.fromEntries(entries);
  }
  if (typeof value === 'object' && value !== null) {
    return value as Record<string, string>;
  }
  return undefined;
}

/**
 * Register the client's MCP servers on the session that will use them.
 *
 * A session-local server belongs to that session only: 2.9.0 stopped leaking an
 * unpersisted `addSessionMcpServer` into sibling sessions of the same directory,
 * which is exactly the throwaway-session seeding this used to do.
 *
 * Since 2.10.1 the engine applies a runtime MCP server to the active session
 * and announces the changed tool list itself, so attaching before the first
 * turn makes the server's tools available from the start (and `/mcp` lists it
 * connected).
 *
 * A server that fails to start does not fail the session — the model simply
 * does not see its tools.
 */
async function attachClientMcpServers(
  session: KimiSession,
  servers: readonly AcpMcpServer[],
): Promise<void> {
  const configs = servers
    .map((server, index) => toEngineMcpServer(server, index))
    .filter((config): config is EngineMcpServer => config !== undefined);
  if (configs.length === 0) {
    if (servers.length > 0) log.warn('acp: no usable MCP server declarations', { count: servers.length });
    return;
  }
  for (const config of configs) {
    try {
      const info = await session.addMcpServer(config, { persist: false });
      log.info('acp: client MCP server added', { name: config.name, status: info.status, tools: info.toolCount });
    } catch (error) {
      log.warn('acp: client MCP server failed', {
        name: config.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Open the engine's prompt prediction for a client that renders suggestions.
 *
 * Booting with `clientKind: 'acp'` leaves prediction off by default (2.12
 * otherwise predicts after every turn and spends a model request). A client
 * that advertises `session.promptSuggestions` asks for it explicitly, so the
 * in-memory config overlay turns it on for this process without touching
 * config.toml; clients that did not ask keep the ACP default.
 */
async function enablePromptPrediction(session: KimiSession): Promise<void> {
  const accessor = (
    session as unknown as {
      readonly rpc?: {
        readonly engineAccessor?: { get<T>(id: unknown): T };
      };
    }
  ).rpc?.engineAccessor;
  if (accessor === undefined) return;
  try {
    await accessor
      .get<IConfigService>(IConfigService)
      .set('promptPrediction', { enabled: true }, ConfigTarget.Memory);
  } catch (error) {
    log.warn('acp: could not enable prompt prediction for this client', {
      sessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Bind one engine session to the ACP session id and its handlers. */
async function registerSession(state: AgentState, session: KimiSession): Promise<SessionEntry> {
  const v2 = state.protocol === 2;
  if (state.client === undefined && state.v2Client === undefined) {
    throw RequestError.internalError(undefined, 'ACP connection is not bound');
  }
  state.deletedSessions.delete(session.id);
  const existing = state.sessions.get(session.id);
  if (existing !== undefined) return existing;
  if (state.capabilities.promptSuggestions === true) await enablePromptPrediction(session);
  const storedKeys = storedPromptKeys(session);
  if (storedKeys.size > 0) {
    const keys = state.v2PromptKeys.get(session.id) ?? new Map<string, string>();
    for (const [hash, messageId] of storedKeys) {
      if (!keys.has(hash)) keys.set(hash, messageId);
    }
    state.v2PromptKeys.set(session.id, keys);
  }
  /** Message ids whose v2 whole-entity update has been sent. */
  const v2Primed = new Set<string>();
  let entry: SessionEntry | undefined;
  const bridge = new SessionBridge({
    sessionId: session.id,
    session,
    // A title the user set elsewhere (TUI, another client) is final here too:
    // cancel any automatic generation still in flight.
    onUserTitle: () => {
      if (entry !== undefined) markUserTitle(entry);
    },
    // v2 renders terminals natively, so a v2 session always mirrors command
    // output even though the client never sent v1's terminal capability.
    shadowTerminals: state.capabilities.terminalOutput || v2,
    terminalOutputDelta: state.capabilities.terminalOutputDelta,
    promptSuggestions: state.capabilities.promptSuggestions,
    cursors: state.capabilities.cursors,
    rewind: state.capabilities.rewind,
    notices: state.capabilities.notices || v2,
    compaction: state.capabilities.compaction,
    air: state.capabilities.air,
    subagents: state.capabilities.subagents,
    cwd: session.workDir,
    // A v1 client (Zed) derives generating state from its pending prompt, so
    // the run stays open through the background task's result turn. v2 reports
    // `state_update` instead and keeps the prompt settled.
    holdForTaskResults: !v2,
    // A finished turn is the moment the account's quota can have moved.
    onTurnEnded: () => state.quota?.noteActivity(),
    // Resolved per update, not captured: a repeated `initialize` can move the
    // connection to the other protocol version, and the session created after
    // that switch must write to the route that is actually live.
    send: async (notification) => {
      if (state.protocol === 2) {
        const liveV2 = state.v2Client;
        if (liveV2 === undefined) return;
        // ACP v2: translate the v1 update vocabulary into v2 updates. A chunk
        // must follow a whole-entity update for its id, so the first chunk of
        // a message primes it (ACP-RESUME-205); later chunks append to it.
        for (const update of toV2Updates(notification)) {
          await primeV2Entity(liveV2, notification.sessionId, update, v2Primed);
          await liveV2.notify('session/update', { sessionId: notification.sessionId, update });
        }
        return;
      }
      const live = state.client;
      if (live === undefined) return;
      await live.notify(methods.client.session.update, notification);
    },
  });
  wireApprovals(state, bridge, session);
  wireQuestions(state, bridge, session);
  const created: SessionEntry = {
    session,
    bridge,
    titled: false,
    autoTitleAttempted: false,
    autoTitlePending: false,
    autoTitleEnabled: true,
    titleGeneration: 0,
    titleLock: Promise.resolve(),
    warnedConfigWarnings: new Set(),
    warnedSessionWarnings: new Set(),
    warnedMcpFailures: new Set(),
  };
  entry = created;
  state.sessions.set(session.id, created);
  // The mode a client already sees (from the load response) is not re-announced
  // when the engine's next status change merely agrees with it.
  const status = await session.getStatus().catch(() => undefined);
  if (status !== undefined) bridge.primeMode(modeOf(status));
  return created;
}

/**
 * Commands and usage are sent after the response: a client that has not
 * registered the session id yet would drop them.
 */
function scheduleSurfaceUpdates(state: AgentState, entry: SessionEntry): void {
  setTimeout(() => {
    void (async () => {
      await entry.bridge.emitCommands(await availableCommands(entry.session));
      await entry.bridge.emitUsage();
      await reportSessionWarnings(state, entry);
    })();
  }, 0);
  // An MCP server that is still starting is not a failure yet; give it a
  // moment before telling the editor its tools are missing.
  setTimeout(() => {
    void reportMcpWarnings(entry);
  }, 1_000).unref?.();
}

/** Config-file and session warnings the engine reports (bad config, AGENTS.md, policy). */
async function reportSessionWarnings(state: AgentState, entry: SessionEntry): Promise<void> {
  const harness = state.harness;
  if (harness === undefined || entry.session.isClosed) return;
  try {
    const diagnostics = await harness.getConfigDiagnostics();
    for (const warning of diagnostics.warnings ?? []) {
      if (entry.warnedConfigWarnings.has(warning)) continue;
      entry.warnedConfigWarnings.add(warning);
      await entry.bridge.notify('warning', 'Configuration', warning);
    }
  } catch (error) {
    log.warn('acp: could not read configuration warnings', {
      sessionId: entry.session.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (entry.session.isClosed) return;
  try {
    for (const warning of await entry.session.getSessionWarnings()) {
      const key = `${warning.code}:${warning.message}`;
      if (entry.warnedSessionWarnings.has(key)) continue;
      entry.warnedSessionWarnings.add(key);
      await entry.bridge.notify(
        warning.severity === 'error' ? 'error' : warning.severity === 'info' ? 'info' : 'warning',
        warning.code === 'managed-policy-fallback' ? 'Managed policy' : 'Session warning',
        warning.message,
      );
    }
  } catch (error) {
    log.warn('acp: could not read session warnings', {
      sessionId: entry.session.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** MCP servers that failed to start or stay disconnected are worth a warning. */
async function reportMcpWarnings(entry: SessionEntry): Promise<void> {
  if (entry.session.isClosed) return;
  try {
    const servers = await entry.session.listMcpServers();
    const failed = servers.filter((server) => server.status === 'failed').map((server) => server.name);
    const unseen = failed.filter((name) => !entry.warnedMcpFailures.has(name));
    if (unseen.length === 0) return;
    for (const name of unseen) entry.warnedMcpFailures.add(name);
    const names = unseen.map((name) => `"${name}"`).join(', ');
    const message =
      unseen.length === 1
        ? `MCP server ${names} is not connected, so its tools are not available right now. Send /mcp to see why.`
        : `MCP servers ${names} are not connected, so their tools are not available right now. Send /mcp to see why.`;
    await entry.bridge.notify('warning', 'MCP server not connected', message);
  } catch (error) {
    log.warn('acp: could not read the MCP server status', {
      sessionId: entry.session.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Send the whole-entity update a v2 chunk needs before the chunk itself.
 *
 * A v2 client rebuilds an entity from its chunks, so the entity must exist
 * first; the empty form is what says the chunks build it from the beginning.
 * Bounded because a long session has many messages.
 */
async function primeV2Entity(
  client: V2ClientLike,
  sessionId: string,
  update: Record<string, unknown>,
  primed: Set<string>,
): Promise<void> {
  const primer = chunkPrimer(update);
  if (primer === undefined) return;
  const key = `${String(primer['sessionUpdate'])}:${String(primer['messageId'])}`;
  if (primed.has(key)) return;
  if (primed.size >= 4_096) {
    const oldest = primed.values().next().value;
    if (oldest !== undefined) primed.delete(oldest);
  }
  primed.add(key);
  await client.notify('session/update', { sessionId, update: primer });
}

/** Built-in commands + plugin commands + skills, as ACP advertises them. */
async function availableCommands(session: KimiSession): Promise<AvailableCommand[]> {
  let skills: AvailableCommand[] = [];
  try {
    skills = (await session.listSkills()).map((skill) => ({
      // Skills are invoked with `$`, the way Codex spells them, so the command
      // menu tells them apart from the product's own `/commands`.
      name: skillCommandName(skill.name),
      description: skill.description,
      input: { hint: 'arguments' },
    }));
  } catch {
    skills = [];
  }
  return [...availableBuiltinCommands(), ...skills];
}

/** The advertised name of a skill: `$name`, never a bare command name. */
export function skillCommandName(name: string): string {
  return name.startsWith('$') ? name : `$${name}`;
}

/**
 * `session/load`: resume the engine session and replay its persisted history
 * as the same updates a live turn produces, before the response.
 */
/** Serialize one session's lifecycle steps so a close and a reopen cannot interleave. */
function inOrder<T>(state: AgentState, sessionId: string, step: () => Promise<T>): Promise<T> {
  const previous = state.sessionOps.get(sessionId);
  const answer = previous === undefined ? step() : previous.then(step, step);
  const settled = answer.then(
    () => undefined,
    () => undefined,
  );
  state.sessionOps.set(sessionId, settled);
  void settled.finally(() => {
    if (state.sessionOps.get(sessionId) === settled) state.sessionOps.delete(sessionId);
  });
  return answer;
}

export function loadSession(state: AgentState, params: LoadSessionRequest): Promise<LoadSessionResponse> {
  return inOrder(state, String(params.sessionId), () => loadSessionNow(state, params));
}

async function loadSessionNow(state: AgentState, params: LoadSessionRequest): Promise<LoadSessionResponse> {
  const harness = await harnessOf(state);
  await assertSessionDirectory(harness, params.sessionId, params.cwd);
  await assertAdditionalDirectories(params.additionalDirectories);
  const live = state.sessions.get(params.sessionId);
  let session: KimiSession;
  let records: ReplayRecord[];
  let skippedReplay = false;
  if (live !== undefined) {
    // The session is already bound in this process. `resumeSession` would hand
    // back this very handle, whose creation-time resume state carries no
    // replay; replaying from it sends the client an empty history and its
    // thread looks new while the session id is unchanged.
    session = live.session;
    const replay = await replayOfLiveSession(live);
    records = replay.records;
    skippedReplay = replay.skipped;
  } else {
    try {
      session = await harness.resumeSession({
        id: params.sessionId,
        replayTurnLimit: 200,
        ...(params.additionalDirectories === undefined || params.additionalDirectories.length === 0
          ? {}
          : { additionalDirs: params.additionalDirectories }),
      });
    } catch (error) {
      if (isSessionNotFoundError(error)) throw RequestError.sessionNotFound(params.sessionId);
      throw error;
    }
    await attachClientMcpServers(session, params.mcpServers ?? []);
    records = (session.getResumeState()?.agents?.['main']?.replay ?? []) as unknown as ReplayRecord[];
    // A handle still live in the SDK (for example one whose close failed) comes
    // back with an empty creation-time resume state. Reload it from its journal
    // instead of accepting the empty replay as the transcript.
    if (records.length === 0) {
      const resumed = session.getResumeState()?.agents?.['main'];
      const turned =
        (resumed?.userTurnCount ?? 0) > 0 || session.summary?.lastPrompt !== undefined;
      if (turned) {
        try {
          const reloaded = await session.reloadSession();
          const reloadedRecords = (reloaded.agents?.['main']?.replay ?? []) as unknown as ReplayRecord[];
          if (reloadedRecords.length > 0) records = reloadedRecords;
        } catch (error) {
          log.warn('acp: session/load empty replay reload failed', {
            sessionId: params.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
  const entry = await registerSession(state, session);
  keepExistingTitle(entry);
  entry.bridge.mergeTurnIndexes(replayedTurnIndexByMessageId(records));
  // `/title` generates from the session's own prompt, which a restored session
  // no longer has in memory: the replay carries it. Normalized here so every
  // later generator call can trust `firstUserText` as already preprocessed.
  if (entry.firstUserText === undefined) {
    const restored = firstUserText(records);
    if (restored !== undefined) entry.firstUserText = preprocessPrompt(restored);
  }
  const images = await replayImages(session, records);
  for (const notification of projectReplay(params.sessionId, records, {
    cwd: session.workDir,
    ...(images.size === 0 ? {} : { images }),
  })) {
    await entry.bridge.post(notification);
  }
  // Replayed user messages are rewindable too.
  for (const messageId of replayedUserMessageIds(records)) {
    entry.bridge.trackUserMessage(messageId, { announce: true });
  }
  await entry.bridge.flush();
  // The stored title is published as the client's — unless it is only the
  // engine's prompt-derived placeholder, which `keepExistingTitle` also
  // refuses to keep.
  const title = displayTitle(session.summary);
  if (title !== undefined) await entry.bridge.publishSessionInfo(title);
  const { configOptions, modes } = await surface(state, session);
  scheduleSurfaceUpdates(state, entry);
  await reportReplayDiagnostics(entry, records, { skippedReplay });
  log.info('acp: session loaded', {
    version: VERSION,
    sessionId: params.sessionId,
    records: records.length,
    live: live !== undefined,
  });
  return { configOptions, modes };
}

/**
 * The replay of a session this process already holds.
 *
 * Its handle was created rather than resumed, so its resume state has no
 * replay; the journal is re-read instead. `reloadSession` refuses while a turn
 * runs, and answering with an empty replay would wipe the client's transcript,
 * so that case is reported through the bridge rather than passed off as a
 * successful load.
 */
async function replayOfLiveSession(
  entry: SessionEntry,
): Promise<{ records: ReplayRecord[]; skipped: boolean }> {
  let reloadError: unknown;
  if (!entry.bridge.hasLiveWork()) {
    try {
      const summary = await entry.session.reloadSession();
      const records = (summary.agents?.['main']?.replay ?? []) as unknown as ReplayRecord[];
      if (records.length > 0) return { records, skipped: false };
      // An empty journal replay for a live handle is the same failure mode a
      // close/load pair used to hit; prefer the live context over blanking it.
      const fallback = await contextReplay(entry);
      if (fallback.length > 0) return { records: fallback, skipped: false };
      return { records, skipped: false };
    } catch (error) {
      reloadError = error;
      log.warn('acp: live session reload failed; replaying live context', {
        sessionId: entry.session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } else {
    // Reloading closes and resumes the engine session, which would kill a
    // running turn or background command. Replay the in-memory context instead,
    // so a client that rebuilds its thread around a model switch still gets
    // the conversation while the live work keeps running.
    log.info('acp: session/load while the live session has work; replaying live context', {
      sessionId: entry.session.id,
    });
  }
  const records = await contextReplay(entry);
  if (records.length > 0) return { records, skipped: false };
  if (entry.bridge.hasLiveWork()) {
    await entry.bridge.notify(
      'warning',
      'History not replayed',
      'The session is busy, so its transcript was not replayed. Its context and running work are intact.',
    );
    return { records: [], skipped: true };
  }
  if (reloadError !== undefined) throw reloadError;
  return { records: [], skipped: false };
}

/** Resolve the images a replay carries (inline data URLs and session media refs). */
async function replayImages(
  session: KimiSession,
  records: readonly ReplayRecord[],
): Promise<ReadonlyMap<string, AcpImage>> {
  const images = new Map<string, AcpImage>();
  for (const url of replayImageUrls(records)) {
    const inline = parseImageDataUrl(url);
    if (inline !== null) {
      images.set(url, { mimeType: inline.mimeType, data: inline.base64 });
      continue;
    }
    const ref = parseDaemonFileUrl(url);
    if (ref === undefined) continue;
    try {
      const attachment = await session.readAttachment(ref.fileId);
      if (attachment !== undefined) {
        images.set(url, {
          mimeType: attachment.mimeType,
          data: Buffer.from(attachment.data).toString('base64'),
        });
      }
    } catch (error) {
      log.warn('acp: could not read a replayed image', {
        sessionId: session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return images;
}

/** Replay a live session's in-memory context without reloading its journal. */
async function contextReplay(entry: SessionEntry): Promise<ReplayRecord[]> {
  try {
    const context = await entry.session.getContext();
    return recordsFromContextHistory(context.history);
  } catch (error) {
    log.warn('acp: failed to read live context for replay', {
      sessionId: entry.session.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * Surface what the engine said about the replay, and never let an empty replay
 * of a conversation that has history pass as a successful load: the client
 * would blank its thread while the session id stayed the same.
 */
async function reportReplayDiagnostics(
  entry: SessionEntry,
  records: readonly ReplayRecord[],
  options: { readonly skippedReplay?: boolean } = {},
): Promise<void> {
  const resumed = entry.session.getResumeState();
  const main = resumed?.agents?.['main'];
  const warning = resumed?.warning ?? main?.replayWarning;
  if (typeof warning === 'string' && warning.length > 0) {
    log.warn('acp: session history warning', { sessionId: entry.session.id, warning });
    await entry.bridge.notify('warning', 'Session history warning', warning);
  }
  if (typeof main?.replayError === 'string' && main.replayError.length > 0) {
    log.error('acp: session history could not be read', {
      sessionId: entry.session.id,
      error: main.replayError,
    });
    await entry.bridge.notify('error', 'Session history could not be read', main.replayError);
  }
  // A skipped replay was already reported where it was decided; do not add a
  // second notice for the same load.
  if (records.length > 0 || options.skippedReplay === true) return;
  const turned =
    main?.userTurnCount !== undefined
      ? main.userTurnCount > 0
      : entry.session.summary?.lastPrompt !== undefined;
  if (!turned) return;
  log.error('acp: session loaded with an empty replay', {
    sessionId: entry.session.id,
    userTurns: main?.userTurnCount ?? null,
    hasStoredPrompt: entry.session.summary?.lastPrompt !== undefined,
  });
  await entry.bridge.notify(
    'warning',
    'History could not be replayed',
    'The session is intact and its next prompt keeps the full context, but its transcript came back empty.',
  );
}

/** `session/resume`: bind the engine session without replaying history. */
export function resumeSession(
  state: AgentState,
  params: ResumeSessionRequest,
): Promise<ResumeSessionResponse> {
  return inOrder(state, String(params.sessionId), () => resumeSessionNow(state, params));
}

async function resumeSessionNow(
  state: AgentState,
  params: ResumeSessionRequest,
): Promise<ResumeSessionResponse> {
  const harness = await harnessOf(state);
  await assertSessionDirectory(harness, params.sessionId, params.cwd);
  await assertAdditionalDirectories(params.additionalDirectories);
  let session: Awaited<ReturnType<KimiHarness['resumeSession']>>;
  try {
    session = await harness.resumeSession({
      id: params.sessionId,
      ...(params.additionalDirectories === undefined || params.additionalDirectories.length === 0
        ? {}
        : { additionalDirs: params.additionalDirectories }),
    });
  } catch (error) {
    if (isSessionNotFoundError(error)) throw RequestError.sessionNotFound(params.sessionId);
    throw error;
  }
  await attachClientMcpServers(session, params.mcpServers ?? []);
  const entry = await registerSession(state, session);
  const resumedRecords = (session.getResumeState()?.agents?.['main']?.replay ?? []) as unknown as ReplayRecord[];
  entry.bridge.mergeTurnIndexes(replayedTurnIndexByMessageId(resumedRecords));
  for (const messageId of replayedUserMessageIds(resumedRecords)) {
    entry.bridge.trackUserMessage(messageId, { announce: false });
  }
  keepExistingTitle(entry);
  const { configOptions, modes } = await surface(state, session);
  scheduleSurfaceUpdates(state, entry);
  log.info('acp: session resumed', { sessionId: params.sessionId });
  return { configOptions, modes };
}

/** `session/list`: the engine's session summaries for the client's picker. */
export async function listSessions(state: AgentState, params: ListSessionsRequest): Promise<ListSessionsResponse> {
  // This agent never paginates: it returns every matching session and no
  // nextCursor. A cursor can therefore only be one we never issued.
  if (params.cursor !== undefined && params.cursor !== null) {
    throw RequestError.invalidParams(undefined, `unknown cursor: ${params.cursor}`);
  }
  if (params.cwd !== undefined && params.cwd !== null && !isAbsolute(params.cwd)) {
    throw RequestError.invalidParams(undefined, `cwd must be absolute: ${params.cwd}`);
  }
  const harness = await harnessOf(state);
  const all = await harness.listSessions({});
  const indexDirs = await sessionAdditionalDirs(harness);
  const sessions =
    params.cwd === undefined || params.cwd === null
      ? all
      : await summariesInDirectory(all, params.cwd);
  return {
    sessions: sessions
      .filter((summary) => !state.deletedSessions.has(summary.id))
      .map((summary) => {
        // A listed summary carries no `titleKind`: the placeholder is told by its text.
        const title = displayTitle(summary);
        const additionalDirectories = [
          ...new Set(
            [
              ...(summary.additionalDirs ?? []),
              ...(summary.sessionAdditionalDirs ?? []),
              ...(indexDirs.get(summary.id) ?? []),
            ].map((dir) => resolve(dir)),
          ),
        ];
        return {
          sessionId: summary.id,
          cwd: resolve(summary.workDir),
          ...(additionalDirectories.length === 0 ? {} : { additionalDirectories }),
          ...(title === undefined ? {} : { title }),
          updatedAt: new Date(summary.updatedAt).toISOString(),
        };
      }),
  };
}

/**
 * Sessions of a directory, following symbolic links: a folder opened through
 * a link is the same project as its target, so its sessions stay listed.
 */
async function summariesInDirectory<T extends { readonly workDir: string }>(
  items: readonly T[],
  cwd: string,
): Promise<readonly T[]> {
  const target = await realpath(cwd).catch(() => undefined);
  if (target === undefined) return items.filter((item) => sameDir(item.workDir, cwd));
  const aliases = new Set<string>();
  for (const dir of new Set(items.map((item) => item.workDir))) {
    const resolved = await realpath(dir).catch(() => undefined);
    if (resolved !== undefined && sameDir(resolved, target)) aliases.add(dir);
  }
  return items.filter((item) => sameDir(item.workDir, cwd) || aliases.has(item.workDir));
}

/** A session is bound to its own directory; loading it elsewhere would silently use the old one. */
async function assertSessionDirectory(
  harness: KimiHarness,
  sessionId: string,
  cwd: string,
): Promise<void> {
  const [summary] = await harness.listSessions({ sessionId, includeArchived: true });
  if (summary === undefined) return;
  if (sameDir(summary.workDir, cwd)) return;
  const [sessionTarget, target] = await Promise.all([
    realpath(summary.workDir).catch(() => undefined),
    realpath(cwd).catch(() => undefined),
  ]);
  if (sessionTarget !== undefined && target !== undefined && sameDir(sessionTarget, target)) return;
  throw RequestError.invalidParams(
    { sessionId, cwd, sessionCwd: summary.workDir },
    sessionTarget === undefined
      ? `Session ${sessionId} belongs to ${summary.workDir}, which no longer exists. If that folder was moved or renamed, create a link at ${summary.workDir} that points to its new location and load the session again.`
      : `Session ${sessionId} belongs to ${summary.workDir}, not ${cwd}. Load it with cwd set to ${summary.workDir}.`,
  );
}

async function assertWorkingDirectory(cwd: string): Promise<void> {
  if (!isAbsolute(cwd)) {
    throw RequestError.invalidParams({ cwd }, `cwd must be an absolute path: ${cwd}`);
  }
  const directory = await stat(cwd).catch(() => undefined);
  if (directory?.isDirectory() === true) return;
  throw RequestError.invalidParams({ cwd }, `cwd is not an existing directory: ${cwd}`);
}

async function assertAdditionalDirectories(dirs: readonly string[] | undefined): Promise<void> {
  for (const dir of dirs ?? []) {
    if (!isAbsolute(dir)) {
      throw RequestError.invalidParams(
        { additionalDirectory: dir },
        `additionalDirectories must be absolute paths: ${dir}`,
      );
    }
    const isDirectory = await stat(dir).then((entry) => entry.isDirectory(), () => false);
    if (!isDirectory) {
      throw RequestError.invalidParams(
        { additionalDirectory: dir },
        `additionalDirectories must name existing directories: ${dir}`,
      );
    }
  }
}

export function deleteSession(
  state: AgentState,
  params: DeleteSessionRequest,
): Promise<DeleteSessionResponse> {
  return inOrder(state, String(params.sessionId), () => deleteSessionNow(state, params));
}

async function deleteSessionNow(
  state: AgentState,
  params: DeleteSessionRequest,
): Promise<DeleteSessionResponse> {
  const entry = state.sessions.get(params.sessionId);
  if (entry !== undefined) {
    stopTitleGeneration(entry);
    await entry.bridge.dispose();
    state.sessions.delete(params.sessionId);
  }
  await closeMcpBridges(state, params.sessionId);
  const harness = await harnessOf(state);
  try {
    await harness.deleteSession(params.sessionId);
  } catch (error) {
    // Deleting a session that is already gone is a no-op, not an error.
    if (!isSessionNotFoundError(error)) throw error;
  }
  // The engine's index can lag the delete; keep the session out of `list`.
  state.deletedSessions.add(params.sessionId);
  log.info('acp: session deleted', { sessionId: params.sessionId });
  void notifyListChange(state, params.sessionId, { removed: true });
  return {};
}

export function closeSession(state: AgentState, params: CloseSessionRequest): Promise<CloseSessionResponse> {
  return inOrder(state, String(params.sessionId), () => closeSessionNow(state, params));
}

async function closeSessionNow(state: AgentState, params: CloseSessionRequest): Promise<CloseSessionResponse> {
  const entry = state.sessions.get(params.sessionId);
  if (entry !== undefined) {
    stopTitleGeneration(entry);
    await entry.bridge.dispose();
    state.sessions.delete(params.sessionId);
    // Release the engine handle too. A handle left open stays in the SDK's
    // active-session map, and a later `session/load` gets it back instead of
    // resuming from disk: its creation-time resume state carries no replay, so
    // the client is sent an empty history and its thread looks new (the
    // session id is unchanged, which is what made this look like a new
    // session rather than a failed load).
    try {
      await entry.session.close();
    } catch (error) {
      log.warn('acp: failed to close the engine session', {
        sessionId: params.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await closeMcpBridges(state, params.sessionId);
  return {};
}

/** `session/fork`: a new engine session seeded from this one's history. */
export async function forkSession(state: AgentState, params: ForkSessionRequest): Promise<ForkSessionResponse> {
  await assertAdditionalDirectories(params.additionalDirectories);
  // A cursor the session never issued, or one that names no turn boundary we
  // can fork at, is rejected (-32602); never fall back to a whole-session fork.
  const cursorId = params.cursorId ?? undefined;
  let turnIndex: number | undefined;
  if (cursorId !== undefined) {
    const parent = state.sessions.get(params.sessionId);
    turnIndex = parent?.bridge.forkTurnIndex(cursorId);
    if (turnIndex === undefined) {
      throw RequestError.invalidParams({ cursorId }, `no forkable cursor: ${cursorId}`);
    }
  }
  const harness = await harnessOf(state);
  let forked: Awaited<ReturnType<KimiHarness['forkSession']>>;
  try {
    forked = await harness.forkSession({
      id: params.sessionId,
      ...(turnIndex === undefined ? {} : { turnIndex }),
    });
  } catch (error) {
    if (isSessionNotFoundError(error)) throw RequestError.sessionNotFound(params.sessionId);
    throw error;
  }
  await attachClientMcpServers(forked, params.mcpServers ?? []);
  // The SDK's fork input has no additionalDirs field; open the editor's
  // requested roots on the fork as session-scoped directories instead.
  for (const dir of params.additionalDirectories ?? []) {
    try {
      await forked.addAdditionalDir(dir, { persist: false });
    } catch (error) {
      log.warn('acp: could not add an additional directory to the fork', {
        sessionId: forked.id,
        dir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const entry = await registerSession(state, forked);
  // A fork starts with the parent's conversation; it is not a new blank
  // session, so its next prompt does not earn an automatic title.
  keepExistingTitle(entry);
  scheduleSurfaceUpdates(state, entry);
  log.info('acp: session forked', { from: params.sessionId, to: forked.id });
  void notifyListChange(state, forked.id);
  return { sessionId: forked.id };
}

/** `session/set_mode`: permission mode + plan mode as one choice. */
async function setMode(state: AgentState, params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
  const entry = state.sessions.get(params.sessionId);
  if (entry === undefined) throw RequestError.sessionNotFound(params.sessionId);
  const modeId = String(params.modeId);
  if (!isAcpModeId(modeId)) throw RequestError.invalidParams(undefined, `unknown mode: ${modeId}`);
  await applyModeAndUpdate(state, entry, modeId);
  return {};
}

/**
 * Apply a mode and tell the client: `current_mode_update` for the mode
 * picker, `config_option_update` for the pickers that depend on it. Shared by
 * `session/set_mode` and the `/plan`, `/yolo`, `/auto`, `/permission` commands,
 * so a slash command moves the client's UI exactly like the request does.
 */
async function applyModeAndUpdate(
  state: AgentState,
  entry: SessionEntry,
  modeId: 'default' | 'plan' | 'auto' | 'yolo',
): Promise<void> {
  await applyMode(entry.session, modeId);
  await entry.bridge.publishMode(modeId);
  const { configOptions } = await surface(state, entry.session);
  await entry.bridge.post({
    sessionId: entry.session.id,
    update: { sessionUpdate: 'config_option_update', configOptions },
  });
}

async function applyMode(session: KimiSession, modeId: 'default' | 'plan' | 'auto' | 'yolo'): Promise<void> {
  const toggles = acpModeToToggles(modeId);
  // Entering Plan when it is already on is an error in the engine; asking
  // only when the mode differs keeps a repeated set_mode idempotent.
  const status = await session.getStatus().catch(() => undefined);
  if (status?.planMode !== toggles.plan) await session.setPlanMode(toggles.plan);
  await session.setPermission(toggles.permission);
}

/** `session/set_model`: the pre-config-option model switch some clients still send. */
export const SET_MODEL_METHOD = 'session/set_model';

interface SetSessionModelParams {
  readonly sessionId: string;
  readonly modelId: string;
}

function parseSetSessionModel(params: unknown): SetSessionModelParams {
  const record = (params ?? {}) as Record<string, unknown>;
  if (typeof record['sessionId'] !== 'string' || typeof record['modelId'] !== 'string') {
    throw RequestError.invalidParams(params, 'session/set_model expects { sessionId, modelId }');
  }
  return { sessionId: record['sessionId'], modelId: record['modelId'] };
}

/**
 * Apply a model switch for a client that speaks `session/set_model`.
 *
 * It is the same write as `set_config_option {configId: "model"}` — one
 * session, one history — and exists because Zed removed the method late
 * (zed#58308) while other clients still call it. Answering `-32601` made those
 * clients fall back to opening a new session to change models.
 */
export async function setSessionModel(
  state: AgentState,
  params: SetSessionModelParams,
): Promise<Record<string, never>> {
  await setConfigOption(state, {
    sessionId: params.sessionId,
    configId: 'model',
    value: params.modelId,
  } as SetSessionConfigOptionRequest);
  // The pre-config-option response is empty (upstream answers `{}`); the picker
  // learns the new value from the `config_option_update` the write publishes.
  return {};
}

/**
 * `session/set_config_option`: model, thinking level, or mode — the only place
 * the session's configuration is written.
 *
 * The response and the `config_option_update` are built from the engine's own
 * status after the write, and a rejected write still republishes it: the client
 * must never keep showing a value the engine does not have.
 */
export async function setConfigOption(
  state: AgentState,
  params: SetSessionConfigOptionRequest,
): Promise<SetSessionConfigOptionResponse> {
  const entry = state.sessions.get(params.sessionId);
  if (entry === undefined) throw RequestError.sessionNotFound(params.sessionId);
  const configId = params.configId;
  const value = typeof params.value === 'string' ? params.value : String(params.value);
  const before = await surface(state, entry.session).then(
    ({ configOptions }) => configOptions,
    () => undefined,
  );
  try {
    if (configId === 'model') {
      const models = await sessionModels(state, entry.session);
      const base = value.endsWith(',thinking') ? value.slice(0, -',thinking'.length) : value;
      if (!models.some((model) => model.id === base)) {
        throw RequestError.invalidParams({ configId, value }, `Unknown modelId: ${value}`);
      }
      const previous = (await entry.session.getStatus().catch(() => undefined))?.model;
      await applyConfigValue(() => entry.session.setModel(base));
      // A model picked mid-session starts at the level a new session on it
      // would use instead of inheriting a level the new model may not support.
      if (base !== previous && !value.endsWith(',thinking')) {
        const starting = startingThinking(models, base);
        if (starting !== undefined) await applyConfigValue(() => entry.session.setThinking(starting as never));
      }
    } else if (configId === 'thinking') {
      await applyConfigValue(() => entry.session.setThinking(value as never));
    } else if (configId === 'mode') {
      if (!isAcpModeId(value)) throw RequestError.invalidParams(undefined, `unknown mode: ${value}`);
      await applyMode(entry.session, value);
      await entry.bridge.publishMode(value);
    } else {
      throw RequestError.invalidParams(undefined, `unknown config option: ${configId}`);
    }
  } catch (error) {
    await republishConfig(state, entry).catch(() => undefined);
    throw error;
  }
  const configOptions = await republishConfig(state, entry);
  log.info('acp: config changed', {
    sessionId: params.sessionId,
    option: configId,
    from: before?.find((option) => option.id === configId)?.currentValue ?? null,
    to: configOptions.find((option) => option.id === configId)?.currentValue ?? null,
    // A switch while a turn is live applies to the next model request; the
    // field is here so a report of "the model changed mid-answer" can be told
    // from a switch on an idle session.
    turnActive: entry.bridge.isBusy(),
  });
  void entry.bridge.emitUsage({ force: true });
  return { configOptions };
}

/** Read the pickers and push them to the client; the one config write path. */
async function republishConfig(state: AgentState, entry: SessionEntry): Promise<SessionConfigOption[]> {
  const { configOptions } = await surface(state, entry.session);
  await entry.bridge.post({
    sessionId: entry.session.id,
    update: { sessionUpdate: 'config_option_update', configOptions },
  });
  return configOptions;
}

/**
 * `_session/steering`: inject a follow-up into the running turn. When the
 * session is idle, the compatibility default starts a detached turn; a client
 * that opts into `idleBehavior: 'promptRequired'` starts it itself.
 */
export async function steerRequest(state: AgentState, params: SteerRequest): Promise<SteerResponse> {
  const entry = state.sessions.get(params.sessionId);
  if (entry === undefined) throw RequestError.sessionNotFound(params.sessionId);
  const built = await buildPrompt(entry.session, params.prompt);
  if (built.parts.length === 0) throw RequestError.invalidParams(undefined, 'the steer has no content');
  if (!entry.bridge.isBusy()) {
    if (params._meta?.steering?.idleBehavior === 'promptRequired') {
      return { outcome: 'promptRequired', reason: 'noRunningTurn' };
    }
    // Detached, for compatibility with clients that steer into an idle session.
    void entry.bridge.prompt(built.parts).catch((error: unknown) => {
      log.warn('acp: detached steer turn failed', {
        sessionId: params.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return { outcome: 'startedNewTurn' };
  }
  await entry.bridge.steer(built.parts);
  return { outcome: 'injected' };
}

/**
 * `_session/batch_get`: the rows AIR shows for named sessions. A missing id is
 * a resource-not-found error (`-32002`), as AIR expects.
 */
export async function batchGetRequest(
  state: AgentState,
  params: BatchGetRequest,
): Promise<{ sessions: SessionRow[] }> {
  return batchGetSessions(await harnessOf(state), params);
}

/** `_session/list/subscribe`: watch one project directory for row changes. */
export function subscribeRequest(
  state: AgentState,
  params: SubscribeRequest,
): { subscriptionId: string } {
  const subscriptionId = `sub_${randomUUID()}`;
  state.listSubscriptions.set(subscriptionId, { cwd: params.cwd });
  log.info('acp: session list subscribed', { subscriptionId, cwd: params.cwd });
  return { subscriptionId };
}

/** `_session/list/unsubscribe`: idempotent. */
export function unsubscribeRequest(
  state: AgentState,
  params: UnsubscribeRequest,
): Record<string, never> {
  state.listSubscriptions.delete(params.subscriptionId);
  return {};
}

/**
 * Tell every AIR list subscription about a session row change (or removal).
 * Rows are read back from the engine so title/updatedAt are the stored ones.
 */
async function notifyListChange(
  state: AgentState,
  sessionId: string,
  options: { readonly removed?: boolean } = {},
): Promise<void> {
  if (state.listSubscriptions.size === 0 || state.client === undefined) return;
  let rows: SessionRow[] = [];
  if (options.removed !== true) {
    try {
      const summaries = await (await harnessOf(state)).listSessions({
        sessionId,
        includeArchived: true,
      });
      const summary = summaries[0];
      if (summary !== undefined) rows = [sessionRow(summary)];
    } catch (error) {
      log.warn('acp: session row read failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
  }
  for (const [subscriptionId, subscription] of state.listSubscriptions) {
    if (rows.length > 0 && rows[0]?.cwd !== subscription.cwd) continue;
    try {
      await state.client.notify(LIST_CHANGES_METHOD, {
        subscriptionId,
        sessions: rows,
        removed: options.removed === true ? [sessionId] : [],
      });
    } catch (error) {
      log.warn('acp: session list change failed', {
        subscriptionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** `session/set_title`: the ACP title request; same effect as `_session/rename`. */
export async function setTitleRequest(
  state: AgentState,
  params: { sessionId: string; title: string },
): Promise<{ title: string }> {
  const entry = state.sessions.get(params.sessionId);
  if (entry === undefined) throw RequestError.sessionNotFound(params.sessionId);
  const title = params.title.trim();
  if (title.length === 0) {
    throw RequestError.invalidParams(undefined, 'title must not be empty');
  }
  const harness = await harnessOf(state);
  await withTitleLock(entry, async () => {
    await harness.renameSession({ id: params.sessionId, title });
    // A title the user chose is final: cancel a generation still in flight and
    // never let a later one overwrite it.
    markUserTitle(entry);
  });
  log.info('acp: session title set', { sessionId: params.sessionId, title });
  void notifyListChange(state, params.sessionId);
  return { title };
}

/** `_session/rename`: set a session title (AIR session index extension). */
export async function renameRequest(
  state: AgentState,
  params: RenameRequest,
): Promise<Record<string, never>> {
  const entry = state.sessions.get(params.sessionId);
  if (entry === undefined) throw RequestError.sessionNotFound(params.sessionId);
  const harness = await harnessOf(state);
  await withTitleLock(entry, async () => {
    await harness.renameSession({ id: params.sessionId, title: params.title });
    markUserTitle(entry);
  });
  log.info('acp: session renamed', { sessionId: params.sessionId, title: params.title });
  void notifyListChange(state, params.sessionId);
  return {};
}

/**
 * How long `session/rewind` waits for a cancelled turn to stop before it gives
 * up. A turn that will not stop is the only case that reaches this bound: the
 * engine answers a cancel at its next step boundary.
 */
const REWIND_CANCEL_TIMEOUT_MS = 5_000;

/**
 * `session/rewind` (ACP 1.25): drop the user message a cursor lies before, and
 * everything after it.
 *
 * The spec makes the Agent cancel a running turn first, as if `session/cancel`
 * had arrived, and send the `session_rewound` update before it answers. The
 * response itself carries nothing: the update it already sent is what tells
 * the client which history to drop.
 */
export async function rewindSessionRequest(
  state: AgentState,
  params: RewindRequest,
): Promise<RewindSessionResponse> {
  const entry = state.sessions.get(params.sessionId);
  if (entry === undefined) throw RequestError.sessionNotFound(params.sessionId);
  // Reject before cancelling: a cursor we never announced must not cut a turn.
  if (entry.bridge.rewindIndex(params.cursorId) === undefined) {
    throw RequestError.invalidParams(undefined, `unknown cursor: ${params.cursorId}`);
  }
  if (entry.bridge.isBusy()) {
    cancel(state, { sessionId: params.sessionId });
    if (!(await entry.bridge.waitUntilIdle(REWIND_CANCEL_TIMEOUT_MS))) {
      throw RequestError.internalError(
        undefined,
        'the running turn did not stop, so the session was not rewound',
      );
    }
  }
  const count = await dropFromCursor(entry, params.cursorId);
  // Before the response, never after: `session_rewound` is what removes the
  // history, so a client answered first would keep entities the engine dropped.
  await entry.bridge.publishRewind(params.cursorId);
  log.info('acp: session rewound', { sessionId: params.sessionId, cursorId: params.cursorId, count });
  return {};
}

/**
 * `_session/rewind` (AIR extension): the same cut, but it refuses a busy
 * session instead of cancelling it, and reports the outcome in its response.
 */
export async function rewindRequest(
  state: AgentState,
  params: RewindRequest,
): Promise<RewindResponse> {
  const entry = state.sessions.get(params.sessionId);
  if (entry === undefined) throw RequestError.sessionNotFound(params.sessionId);
  if (entry.bridge.isBusy()) return { rewound: false, reason: 'busy' };
  const count = await dropFromCursor(entry, params.cursorId);
  log.info('acp: session rewound', { sessionId: params.sessionId, cursorId: params.cursorId, count });
  return { rewound: true };
}

/**
 * Cut the session's history from `cursorId` on, one engine undo per dropped
 * user turn, and report how many turns went.
 */
async function dropFromCursor(entry: SessionEntry, cursorId: string): Promise<number> {
  const index = entry.bridge.rewindIndex(cursorId);
  if (index === undefined) {
    throw RequestError.invalidParams(undefined, `unknown cursor: ${cursorId}`);
  }
  const count = entry.bridge.userMessageCount() - index;
  if (count <= 0) return 0;
  await entry.session.undoHistory(count);
  entry.bridge.truncateUserMessages(index);
  // The first prompt may be one of the dropped messages; `/title` then reads
  // the current history instead of generating from text that is gone.
  entry.firstUserText = undefined;
  return count;
}

/** `_session/goal`: set or clear the session's goal (AIR extension). */
export async function goalRequest(state: AgentState, params: GoalRequest): Promise<Record<string, never>> {
  const entry = state.sessions.get(params.sessionId);
  if (entry === undefined) throw RequestError.sessionNotFound(params.sessionId);
  if (params.action === 'set') {
    await entry.session.createGoal({ objective: params.objective, replace: true });
  } else {
    const snapshot = await entry.session.cancelGoal();
    // The engine clears the goal without an observable `goal.updated`, so the
    // card and the AIR goal payload are closed here.
    await entry.bridge.clearGoalCard(
      entry.bridge.currentGoalId() ?? snapshot.goalId,
      'Goal cancelled.',
    );
    await entry.bridge.publishAirGoal(null);
  }
  return {};
}

/**
 * `authenticate`: the terminal auth method opens the device-code flow in the
 * client's terminal; a client that calls `authenticate` directly gets the same
 * flow, with the URL written to this agent's stderr.
 */
export async function authenticate(
  state: AgentState,
  params: AuthenticateRequest,
): Promise<AuthenticateResponse> {
  if (params.methodId !== LOGIN_METHOD_ID) {
    throw RequestError.invalidParams({ methodId: params.methodId }, 'Unknown auth method');
  }
  // The official server's `authenticate` only checks the method and confirms
  // the account is ready: the device flow itself runs in the terminal the
  // client opened for the terminal auth method. A client that calls this
  // without signing in gets the same `authRequired` the official one raises.
  const harness = await harnessOf(state);
  const status = await harness.auth.status().catch(() => undefined);
  const signedIn = status?.providers.some((provider) => provider.hasToken) === true;
  if (!signedIn) {
    throw RequestError.authRequired(
      undefined,
      'Not signed in. Run the login auth method (kimi-acp --login) in a terminal.',
    );
  }
  log.info('acp: signed in with a Kimi account');
  // The login provisions the managed provider and its models in the config, so
  // every open session has new model options to show - and from here on the
  // engine titles sessions itself instead of the adapter asking the model.
  for (const entry of state.sessions.values()) {
    try {
      const { configOptions } = await surface(state, entry.session);
      await entry.bridge.post({
        sessionId: entry.session.id,
        update: { sessionUpdate: 'config_option_update', configOptions },
      });
    } catch (error) {
      log.warn('acp: failed to refresh config options after login', {
        sessionId: entry.session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {};
}

export async function logout(state: AgentState, _params: LogoutRequest): Promise<LogoutResponse> {
  const harness = await harnessOf(state);
  try {
    await harness.auth.logout();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('acp: logout failed', { error: message });
    throw RequestError.invalidRequest(undefined, `logout failed: ${message}`);
  }
  return {};
}

/**
 * The engine asks before a tool runs; ACP asks the client. The answer decides
 * the tool call: approved, approved for the session, rejected, or cancelled
 * when the turn is cancelled while the dialog is open.
 */
function wireApprovals(state: AgentState, bridge: SessionBridge, session: KimiSession): void {
  const open = new Set<AbortController>();
  bridge.onCancel(() => {
    for (const controller of open) controller.abort();
    open.clear();
  });
  session.setApprovalHandler(async (request) => {
    const client = state.client;
    const v2 = state.v2Client;
    if (client === undefined && v2 === undefined) return { decision: 'cancelled' };
    const agentId = (request as { readonly agentId?: unknown }).agentId;
    const ofMainAgent = typeof agentId !== 'string' || agentId === 'main';
    const subagentName = ofMainAgent ? undefined : await subagentLabel(session, agentId);
    const streamed = bridge.pendingCall(request.toolCallId);
    const baseId = streamed?.toolCallId ?? `${request.turnId ?? 0}:${request.toolCallId ?? 'unknown'}`;
    const toolCallId = subagentName === undefined ? baseId : `${agentId}:${baseId}`;
    const content: ToolCallContent[] = [...(streamed?.content ?? approvalContent(request))];
    if (subagentName !== undefined) {
      content.push({ type: 'content', content: { type: 'text', text: `sub agent · ${subagentName}` } });
    }
    const toolCall =
      streamed !== undefined
        ? { ...streamed, toolCallId, ...(content.length === 0 ? {} : { content }) }
        : {
            toolCallId,
            title: request.action,
            kind: toolKind(request.toolName),
            status: 'pending' as const,
            ...(content.length === 0 ? {} : { content }),
          };
    // A subagent's tool card lives outside the parent's tool projection: close
    // it when the child's call ends, or its approval would spin forever.
    if (!ofMainAgent && typeof agentId === 'string' && request.turnId !== undefined && request.toolCallId !== undefined) {
      followSubagentApproval(bridge, session, agentId, request.turnId, request.toolCallId, toolCallId);
    }
    const options = [
      { optionId: 'approve_once', name: 'Approve once', kind: 'allow_once' as const },
      { optionId: 'approve_session', name: 'Approve for this session', kind: 'allow_always' as const },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' as const },
    ];
    const controller = new AbortController();
    open.add(controller);
    const endUserInput = bridge.beginUserInput();
    const cancelOptions = {
      cancellationSignal: controller.signal,
      stopWaitingOnCancel: true,
    };
    try {
      // The request must not reach the editor before the card that shows the
      // call it is about (#5547): the outbox is ordered, so draining it first
      // puts the `tool_call` update ahead of the prompt.
      await bridge.flush();
      const response =
        client !== undefined
          ? await client.request<RequestPermissionResponse, RequestPermissionRequest>(
              methods.client.session.requestPermission,
              { sessionId: bridge.sessionId, toolCall, options },
              cancelOptions,
            )
          : await v2!.request<{ outcome: { outcome: string; optionId?: string } }>(
              'session/request_permission',
              {
                sessionId: bridge.sessionId,
                title: toolCall.title,
                ...(toolCall.kind === 'execute'
                  ? { subject: { command: toolCall.title, cwd: session.workDir } }
                  : {}),
                options,
              },
              cancelOptions,
            );
      const outcome = response.outcome as { outcome: string; optionId?: string } | undefined;
      if (outcome === undefined || outcome.outcome === 'cancelled') return { decision: 'cancelled' };
      if (outcome.optionId === 'approve_once') return { decision: 'approved' };
      if (outcome.optionId === 'approve_session') return { decision: 'approved', scope: 'session' };
      return { decision: 'rejected' };
    } catch (error) {
      if (controller.signal.aborted) return { decision: 'cancelled' };
      log.warn('acp: permission request failed; rejecting', {
        sessionId: bridge.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { decision: 'rejected' };
    } finally {
      endUserInput();
      open.delete(controller);
    }
  });
}

/** The approval card's content for a call the adapter did not stream (a subagent call). */
function approvalContent(request: {
  readonly display?: {
    readonly kind?: string;
    readonly path?: string;
    readonly before?: string;
    readonly after?: string;
    readonly content?: string;
    readonly operation?: string;
    readonly command?: string;
    readonly cwd?: string;
    readonly detail?: unknown;
  };
}): ToolCallContent[] {
  const display = request.display;
  if (display === undefined) return [];
  const diff = displayDiff(display);
  if (diff !== undefined) return [diff];
  if (display.kind === 'command' && typeof display.command === 'string') {
    const content: ToolCallContent[] = [{ type: 'content', content: { type: 'text', text: display.command } }];
    if (display.cwd !== undefined) {
      content.push({ type: 'content', content: { type: 'text', text: `Working directory\n${display.cwd}` } });
    }
    return content;
  }
  if (display.kind === 'file_io' && display.operation === 'write' && display.content !== undefined) {
    return [{ type: 'content', content: { type: 'text', text: display.content } }];
  }
  if (display.kind === 'generic' && display.detail !== undefined) {
    let text: string;
    try {
      text = JSON.stringify(display.detail, undefined, 2) ?? String(display.detail);
    } catch {
      text = String(display.detail);
    }
    return [{ type: 'content', content: { type: 'text', text } }];
  }
  return [];
}

/** The task description of the subagent asking for approval, or its agent id. */
async function subagentLabel(session: KimiSession, agentId: string): Promise<string> {
  try {
    const tasks = await session.listBackgroundTasks({ activeOnly: true });
    const task = tasks.find(
      (candidate) =>
        (candidate as { readonly kind?: unknown }).kind === 'agent' &&
        (candidate as { readonly agentId?: unknown }).agentId === agentId,
    );
    const description = (task as { readonly description?: unknown } | undefined)?.description;
    const trimmed = typeof description === 'string' ? description.replaceAll(/\s+/g, ' ').trim() : '';
    return trimmed.length === 0 ? agentId : trimmed;
  } catch {
    return agentId;
  }
}

/** Close a subagent's approval card when its call ends or its turn stops. */
function followSubagentApproval(
  bridge: SessionBridge,
  session: KimiSession,
  agentId: string,
  turnId: number,
  toolCallId: string,
  cardId: string,
): void {
  let unsubscribe: () => void = () => undefined;
  const finish = (status: 'completed' | 'failed'): void => {
    unsubscribe();
    void bridge.post({
      sessionId: bridge.sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: cardId, status },
    });
  };
  unsubscribe = session.onEvent((event) => {
    const child = event as unknown as {
      readonly type?: string;
      readonly agentId?: string;
      readonly turnId?: number;
      readonly toolCallId?: string;
      readonly isError?: boolean;
    };
    if (child.agentId !== agentId) return;
    if (child.type === 'tool.result' && child.turnId === turnId && child.toolCallId === toolCallId) {
      finish(child.isError === true ? 'failed' : 'completed');
    } else if (child.type === 'turn.ended' && child.turnId === turnId) {
      finish('failed');
    }
  });
}

/**
 * The engine asks the user a question; ACP carries it as a form elicitation.
 *
 * Every question travels in one form, keyed by index, with an "Other" text
 * field per question. Without `elicitation.form` there is no way to ask: a
 * permission prompt answers "allow/deny" and may be auto-approved, so the
 * question is dismissed and the model can ask in prose. A cancel aborts the
 * open request with `$/cancel_request` rather than leaving the dialog on screen.
 */
function wireQuestions(state: AgentState, bridge: SessionBridge, session: KimiSession): void {
  const open = new Set<AbortController>();
  bridge.onCancel(() => {
    for (const controller of open) controller.abort();
    open.clear();
  });
  session.setQuestionHandler(async (request) => {
    const questions = request.questions;
    if (questions.length === 0) return null;
    const client = state.client;
    const v2 = state.v2Client;
    if (client === undefined && v2 === undefined) return null;
    // The SDK turns every handler error into `session.question_handler_error`
    // and answers the engine with null, so the tool's own NOT_IMPLEMENTED path
    // is unreachable from here. A permission prompt is not a question (it asks
    // allow/deny and may be auto-approved), so leave the question dismissed and
    // let the model ask in prose.
    if (!state.capabilities.elicitationForm) {
      log.warn('acp: the client cannot show questions; the question is dismissed', {
        sessionId: bridge.sessionId,
      });
      return null;
    }
    // Reference the card the client already shows, not the engine's internal
    // tool-call id (the client knows the former).
    const toolCallId =
      bridge.pendingCall(request.toolCallId)?.toolCallId ??
      (request.turnId === undefined
        ? (request.toolCallId ?? 'ask-user')
        : acpToolCallId(request.turnId, request.toolCallId ?? 'ask-user'));
    const controller = new AbortController();
    open.add(controller);
    const endUserInput = bridge.beginUserInput();
    const cancelOptions = {
      cancellationSignal: controller.signal,
      stopWaitingOnCancel: true,
    };
    try {
      // A question is about a tool call too: show the call before asking about
      // it, for the same reason as a permission prompt (#5547).
      await bridge.flush();
      const params = questionFormRequest(bridge.sessionId, toolCallId, questions);
      const response =
        client !== undefined
          ? await client.request<CreateElicitationResponse, CreateElicitationRequest>(
              methods.client.elicitation.create,
              params,
              cancelOptions,
            )
          : await v2!.request<CreateElicitationResponse>(
              'elicitation/create',
              params,
              cancelOptions,
            );
      return questionAnswersFromElicitation(questions, response);
    } catch (error) {
      if (controller.signal.aborted) return null;
      // A client that advertised forms but cannot render this one gets the same
      // answer as a client without the capability: a dismissed question.
      log.warn('acp: elicitation/create failed; the question is dismissed', {
        sessionId: bridge.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    } finally {
      endUserInput();
      open.delete(controller);
    }
  });
}

export async function prompt(
  state: AgentState,
  params: PromptRequest,
  signal: AbortSignal,
  promptId?: string,
): Promise<PromptResponse> {
  const entry = state.sessions.get(params.sessionId);
  if (entry === undefined) throw RequestError.sessionNotFound(params.sessionId);
  if (signal.aborted) return { stopReason: 'cancelled' };
  const built = await buildPrompt(entry.session, params.prompt);
  if (built.parts.length === 0) throw RequestError.invalidParams(undefined, 'the prompt has no content');
  const unreadable = unreadableAttachments(params.prompt);
  if (unreadable.length > 0) {
    await entry.bridge.notify(
      'warning',
      'Attachment left out',
      `Kimi cannot read this kind of attachment, so it was left out of the message: ${unreadable.join(', ')}`,
    );
  }
  const runtime: CommandRuntime = {
    sessionId: entry.session.id,
    session: entry.session,
    harness: await harnessOf(state),
    protocol: state.protocol,
    setTitle: async (title: string) => {
      await withTitleLock(entry, async () => {
        await runtime.harness.renameSession({ id: entry.session.id, title });
        markUserTitle(entry);
      });
    },
    generateTitle: () => generateSessionTitle(state, entry),
    compact: (instruction?: string) => entry.bridge.compact(instruction),
  };
  let parts: readonly PromptPart[] = built.parts;
  // What the first prompt asks for, in the user's own words: the raw text for
  // a plain prompt, the submitted task for a command, undefined for a command
  // that only answers in the transcript (`/status`, `/title`, ...).
  let titlePrompt: string | undefined = built.text.length === 0 ? undefined : built.text;
  const slash = built.text.length === 0 ? null : parseSlashCommand(built.text);
  if (slash !== null) {
    let reply;
    try {
      reply = await runBuiltinCommand(slash.name, slash.args, runtime);
    } catch (error) {
      // A command that the engine refuses (compact with nothing to compact,
      // an unknown model alias) belongs in the transcript, not as a failed
      // prompt with an opaque JSON-RPC error.
      const message = error instanceof Error ? error.message : String(error);
      log.warn('acp: command failed', { command: slash.name, error: message });
      await entry.bridge.notify('warning', 'Command failed', message);
      return { stopReason: 'end_turn' };
    }
    if (reply !== null) {
      if (reply.text !== undefined) await entry.bridge.note(reply.text);
      titlePrompt = undefined;
      if (reply.goal !== undefined) {
        // The objective is the goal's first turn (the engine adopts the live turn
        // as the goal's starter), and the goal then drives the turns that follow.
        // One run carries them all, so the prompt stays open until the goal stops
        // being active: the client shows the agent as working and keeps its stop
        // control instead of going idle between continuations.
        rememberPrompt(entry, reply.goal);
        const armed = beginAutoTitle(entry, reply.goal);
        const run = entry.bridge.prompt([{ type: 'text', text: reply.goal }], undefined, {
          goal: true,
          ...(promptId === undefined ? {} : { promptId }),
          ...(armed ? { onFirstTurnText: (text: string) => finishAutoTitle(state, entry, text) } : {}),
        });
        try {
          const stopReason = await run;
          return { stopReason };
        } finally {
          // No completed first turn (cancelled/failed): title from the prompt alone.
          if (armed) finishAutoTitle(state, entry, undefined);
        }
      }
      if (reply.prompt === undefined) return { stopReason: reply.stopReason ?? 'end_turn' };
      parts = [{ type: 'text', text: reply.prompt }];
      titlePrompt = reply.prompt;
    } else {
      const plugins = await pluginSlashCommands(entry.session);
      const body = plugins.bodies.get(slash.name);
      if (body !== undefined) {
        parts = [{ type: 'text', text: expandPluginBody(body, slash.args) }];
      }
      // A skill or plugin command (or an unknown name, which is plain text)
      // still submits a turn; the typed command is its closest title.
      titlePrompt = built.text;
    }
  }
  // Show the fallback now; the one model call waits for the first turn's end.
  // A command that only answered in the transcript has returned already; what
  // is left is a turn about to start, with text or images only.
  if (titlePrompt !== undefined) rememberPrompt(entry, titlePrompt);
  const armed = beginAutoTitle(entry, titlePrompt);
  // A prompt that arrives while a turn is live is steered into it instead of
  // being rejected; the running turn's own updates carry the answer. This
  // includes an engine-started task-result turn, adopted as a run so the
  // client stays in its generating state while it runs.
  if (entry.bridge.isBusy()) {
    // The engine queues the message, ends the running turn at the step boundary
    // and runs it as the next turn; this request owns that turn and settles with
    // its own outcome (never a placeholder), like a queued `session/prompt` in
    // claude-code-acp.
    await entry.bridge.note('Message steered behind the running turn.');
    const onSteerAbort = (): void => entry.bridge.cancel();
    signal.addEventListener('abort', onSteerAbort, { once: true });
    const run = entry.bridge.steerAsRun(parts, {
      ...(promptId === undefined ? {} : { promptId }),
      ...(armed ? { onFirstTurnText: (text: string) => finishAutoTitle(state, entry, text) } : {}),
    });
    try {
      const stopReason = await run;
      if (stopReason === 'end_turn') void entry.bridge.emitUsage();
      return { stopReason };
    } finally {
      signal.removeEventListener('abort', onSteerAbort);
      // No completed first turn: title from the prompt alone.
      if (armed) finishAutoTitle(state, entry, undefined);
    }
  }
  const skill = built.text.length === 0 ? undefined : await matchSkill(entry.session, built.text);
  // A protocol-level `$/cancel_request` aborts this request's signal; the run
  // has to be cancelled with it, not left waiting for the model.
  const onAbort = (): void => {
    entry.bridge.cancel();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const run = entry.bridge.prompt(parts, skill, {
    ...(promptId === undefined ? {} : { promptId }),
    ...(armed ? { onFirstTurnText: (text: string) => finishAutoTitle(state, entry, text) } : {}),
  });
  try {
    const stopReason = await run;
    if (stopReason === 'end_turn') {
      void entry.bridge.emitUsage();
      void notifyListChange(state, entry.session.id);
    }
    return { stopReason };
  } catch (error) {
    // The run already answered with the protocol error that fits it — a
    // failed turn's `-32603` with the engine's code, or `authRequired` — so it
    // is forwarded as is; wrapping it here turned every failure into
    // `invalidParams` and hid the reason (#5357).
    if (error instanceof RequestError) throw error;
    throw RequestError.invalidRequest(undefined, error instanceof Error ? error.message : String(error));
  } finally {
    signal.removeEventListener('abort', onAbort);
    // The completed turn already started the call; otherwise use the prompt.
    if (armed) finishAutoTitle(state, entry, undefined);
  }
}

/**
 * A prompt that starts with `$skill` activates that skill, the way Codex spells
 * them; `/$skill` is accepted too, because a client that renders its command
 * menu as `/` + name sends it back that way. A bare `/name` still activates a
 * skill whose name it matches, so prompts written before the `$` form and
 * clients that only know `/` keep working. Unknown names are plain text.
 */
async function matchSkill(
  session: KimiSession,
  text: string,
): Promise<{ name: string; args?: string } | undefined> {
  const trimmed = text.trim();
  // A leading `/` is the client's spelling of a command; the `$` after it is
  // what marks a skill.
  const afterSlash = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
  const marked = afterSlash.startsWith('$');
  const body = marked ? afterSlash.slice(1) : afterSlash;
  const match = /^([A-Za-z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(body);
  if (match === null) return undefined;
  const name = match[1];
  if (name === undefined) return undefined;
  try {
    const skills = await session.listSkills();
    if (!skills.some((skill) => skill.name === name)) return undefined;
  } catch {
    return undefined;
  }
  const args = match[2]?.trim();
  return args === undefined || args.length === 0 ? { name } : { name, args };
}

/**
 * A session restored from disk or forked from another already has the
 * conversation's title; its next prompt must not rename it. Marking the entry
 * as attempted also keeps a title-less restored session from being titled on
 * its next turn: automatic titles belong to new sessions only.
 */
function keepExistingTitle(entry: SessionEntry): void {
  entry.autoTitleAttempted = true;
  entry.autoTitlePending = false;
  if (displayTitle(entry.session.summary) !== undefined) entry.titled = true;
}

/** Keep the first real prompt for a later explicit `/title`. */
function rememberPrompt(entry: SessionEntry, text: string): void {
  if (entry.firstUserText !== undefined) return;
  const cleaned = preprocessPrompt(text);
  if (cleaned.length > 0) entry.firstUserText = cleaned;
}

/**
 * Stop any automatic generation for this entry without setting a title:
 * closing or deleting a session must not let a late answer rename it.
 */
function stopTitleGeneration(entry: SessionEntry): void {
  entry.autoTitleAttempted = true;
  entry.autoTitlePending = false;
  entry.titleGeneration += 1;
  entry.titleAbort?.abort();
  entry.titleAbort = undefined;
}

/**
 * A title the user chose is final: cancel any generation still in flight and
 * bump the generation id so one that already has an answer cannot apply it.
 */
function markUserTitle(entry: SessionEntry): void {
  stopTitleGeneration(entry);
  entry.titled = true;
}

/**
 * The engine's own title generator: the one route to the managed OAuth model,
 * whose token lives in the engine's session. `first_turn` is the engine's
 * user+answer excerpt, used when the adapter has the first turn's answer;
 * otherwise `user_prompts` asks for the prompts alone. One completion either
 * way, on the session's model; `generateTitle` picks it only for that model.
 */
function engineTitleGenerator(
  harness: KimiHarness,
  sessionId: string,
): (force: boolean, withAssistant: boolean) => Promise<string | undefined> {
  return (force, withAssistant) =>
    harness.generateSessionTitle({
      id: sessionId,
      source: withAssistant ? 'first_turn' : 'user_prompts',
      // A user's explicit `/title` regenerates over an existing title; the
      // automatic path leaves a custom/generated title alone.
      ...(force ? { force: true } : {}),
    });
}

/**
 * Show the fallback at the first prompt and arm the session's one title call
 * for the end of the first turn. No model call happens here; a prompt with no
 * text (images only) freezes automatic titling instead.
 */
function beginAutoTitle(entry: SessionEntry, promptText: string | undefined): boolean {
  if (entry.autoTitleAttempted || entry.titled) return false;
  entry.autoTitleAttempted = true;
  if (!entry.autoTitleEnabled || promptText === undefined) return false;
  // `rememberPrompt` already normalized the live first prompt; only a caller
  // that skipped it pays for preprocessing here.
  const prompt = entry.firstUserText ?? preprocessPrompt(promptText);
  if (prompt.length === 0) return false;
  const fallback = fallbackTitle(prompt);
  if (fallback !== undefined) void entry.bridge.publishSessionInfo(fallback);
  entry.autoTitlePending = true;
  return true;
}

/**
 * Spend the one automatic title call once the first turn has settled. The
 * first turn's final answer is passed when it completed; a cancelled or
 * failed turn (or one whose callback never fired) falls back to the first
 * prompt alone. The pending flag makes the call happen at most once.
 */
function finishAutoTitle(state: AgentState, entry: SessionEntry, assistantText: string | undefined): void {
  if (!entry.autoTitlePending || entry.titled) return;
  entry.autoTitlePending = false;
  const prompt = entry.firstUserText;
  if (prompt === undefined) return;
  void runAutoTitle(state, entry, prompt, assistantText);
}

/** The single background title request, started after the first turn. */
function runAutoTitle(
  state: AgentState,
  entry: SessionEntry,
  prompt: string,
  assistantText: string | undefined,
): void {
  const fallback = fallbackTitle(prompt);
  const generation = ++entry.titleGeneration;
  const controller = new AbortController();
  entry.titleAbort = controller;
  const stale = (): boolean =>
    controller.signal.aborted || entry.titled || entry.titleGeneration !== generation;
  void (async () => {
    try {
      const harness = await harnessOf(state);
      const config = await harness.getConfig();
      const settings = parseTitleSettings();
      if (stale() || !resolveTitleConfig(config, settings).enabled) return;
      const status = await entry.session.getStatus().catch(() => undefined);
      const title = await generateTitle({
        config,
        settings,
        sessionModel: status?.model,
        prompt,
        normalized: true,
        assistant: assistantText,
        fallback,
        signal: controller.signal,
        managed: engineTitleGenerator(harness, entry.session.id),
      });
      if (title === undefined || stale()) return;
      await applyGeneratedTitle(state, entry, generation, title, harness);
    } catch (error) {
      log.warn('acp: automatic title failed', {
        sessionId: entry.session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (entry.titleAbort === controller) entry.titleAbort = undefined;
    }
  })();
}

/** Persist a generated title under the title lock, unless it went stale. */
async function applyGeneratedTitle(
  state: AgentState,
  entry: SessionEntry,
  generation: number,
  title: string,
  harness: KimiHarness,
): Promise<void> {
  let applied = false;
  await withTitleLock(entry, async () => {
    if (entry.titleGeneration !== generation || entry.titled) return;
    await harness.renameSession({ id: entry.session.id, title });
    entry.titled = true;
    applied = true;
  });
  if (!applied) return;
  log.info('acp: session title generated', { sessionId: entry.session.id, title });
  // The engine's `session.meta.updated` is what reaches the client as
  // `session_info_update`; AIR's list subscriptions need the new row too.
  void notifyListChange(state, entry.session.id);
}

/**
 * Generate a title on explicit request (`/title` with no argument) from the
 * session's first prompt. This is the same one-call generator as the
 * automatic path; `force` ignores the automatic-titles switch because the
 * user asked for it.
 */
export async function generateSessionTitle(
  state: AgentState,
  entry: SessionEntry,
): Promise<string | undefined> {
  let prompt = entry.firstUserText;
  if (prompt === undefined) {
    // A resumed session has no replay in memory; its stored history still
    // carries the first prompt, and reading it costs nothing.
    const context = await entry.session.getContext().catch(() => undefined);
    prompt = context === undefined ? undefined : firstTypedPrompt(context.history);
    if (prompt !== undefined) entry.firstUserText = preprocessPrompt(prompt);
  }
  if (prompt === undefined) return undefined;
  const harness = await harnessOf(state);
  const config = await harness.getConfig();
  const settings = parseTitleSettings();
  const status = await entry.session.getStatus().catch(() => undefined);
  return generateTitle({
    config,
    settings,
    sessionModel: status?.model,
    prompt,
    normalized: true,
    fallback: fallbackTitle(prompt),
    force: true,
    managed: engineTitleGenerator(harness, entry.session.id),
  });
}
export function cancel(state: AgentState, params: CancelNotification): void {
  state.sessions.get(params.sessionId)?.bridge.cancel();
}

/** Close the ACP-transport MCP bridges owned by a session. */
export async function closeMcpBridges(state: AgentState, sessionId: string): Promise<void> {
  const bridges = state.mcpSessionBridges.get(sessionId) ?? [];
  state.mcpSessionBridges.delete(sessionId);
  await Promise.all(bridges.map((bridge) => bridge.dispose()));
}

export async function close(state: AgentState): Promise<void> {
  for (const dispose of state.harnessDisposers.splice(0)) {
    try {
      dispose();
    } catch {
      // A subscription already gone must not keep the connection from closing.
    }
  }
  for (const entry of state.sessions.values()) {
    stopTitleGeneration(entry);
    await entry.bridge.dispose();
  }
  state.sessions.clear();
  state.quota?.dispose();
  state.quota = undefined;
  await Promise.all([...state.mcpSessionBridges.values()].flat().map((bridge) => bridge.dispose()));
  state.mcpSessionBridges.clear();
  await state.harness?.close();
  state.harness = undefined;
}
