/**
 * Slash commands (ADR 0001; TUI parity).
 *
 * The kimi TUI exposes ~40 slash commands that drive agent features ACP has no
 * request for: goals, swarm mode, compaction, undo, session titles, extra
 * directories, background tasks, MCP and plugins. ACP clients only understand
 * `available_commands_update`, so this module maps the useful subset onto the
 * same engine primitives the TUI calls, and the adapter advertises them next to
 * skills and plugin commands.
 *
 * A command answers with text in the transcript, or with a prompt to submit
 * (`/swarm <task>` turns swarm mode on and then submits the task).
 */
import { isSea } from 'node:sea';

import type { AvailableCommand, StopReason } from '@agentclientprotocol/sdk/unstable';
import type { KimiHarness, Session as KimiSession } from '@moonshot-ai/kimi-code-sdk';

import { VERSION } from './version';


export interface CommandRuntime {
  readonly sessionId: string;
  readonly session: KimiSession;
  readonly harness: KimiHarness;
  /** The ACP version this connection is serving; `/status` reports it. */
  readonly protocol: 1 | 2;
  /** Rename the session; a title the user chose is final. */
  readonly setTitle?: ((title: string) => Promise<void>) | undefined;
  /** Generate a title from the session's own prompt with its model. */
  readonly generateTitle?: (() => Promise<string | undefined>) | undefined;
  /**
   * Compact the conversation and resolve when the engine is done. The request
   * stays open meanwhile: a v1 client derives "generating" and its Stop button
   * from the pending prompt, so answering at the start would turn the composer
   * idle while the compaction is still running.
   */
  readonly compact: (instruction?: string) => Promise<StopReason>;
}

export interface CommandReply {
  /** Words for the transcript; the command starts no model turn. */
  readonly text?: string;
  /** A prompt the adapter should submit as a normal turn. */
  readonly prompt?: string;
  /**
   * The command started (or resumed) a goal: the objective is then submitted as
   * the goal's first turn (as the TUI and the web client do), and the prompt
   * stays open until the goal stops running.
   */
  readonly goal?: string;
  /**
   * How the prompt ended when the command outlived its own reply (a `/compact`
   * the user stopped). Defaults to `end_turn`.
   */
  readonly stopReason?: StopReason;
}

interface SlashCommandSpec {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  /** Available when typed, but not advertised in `available_commands_update`. */
  readonly hidden?: boolean;
  readonly run: (runtime: CommandRuntime, args: string) => Promise<CommandReply>;
}



/**
 * How this process runs, for the one question `/status` cannot answer from the
 * session: which adapter am I talking to? Two agents can be installed side by
 * side (this one and the official `kimi acp`), and their `/status` output is
 * the only place a screenshot shows the difference.
 */
function packaging(): string {
  return isSea() ? 'standalone' : `node ${process.argv[1] ?? 'bundle'}`;
}

const STATUS: SlashCommandSpec = {
  name: 'status',
  description: 'Show the model, mode and context status of this session',
  run: async (runtime) => {
    const status = await runtime.session.getStatus();
    const percent = status.maxContextTokens > 0
      ? Math.round((status.contextTokens / status.maxContextTokens) * 100)
      : 0;
    return {
      text: [
        `Adapter: kimi-code-acp ${VERSION} (${packaging()})`,
        // The connection's ACP version, not the session's: a repeated
        // `initialize` can move it, and a client that renders v2 updates
        // differently needs to know which one it is talking to.
        `Protocol: ACP v${runtime.protocol}${runtime.protocol === 2 ? ' (draft)' : ''}`,
        `Model: ${status.model ?? '(default)'}`,
        `Thinking: ${status.thinkingEffort}`,
        `Permission: ${status.permission}`,
        `Plan mode: ${status.planMode ? 'on' : 'off'}`,
        `Swarm mode: ${status.swarmMode === true ? 'on' : 'off'}`,
        `Context: ${status.contextTokens.toLocaleString('en-US')} / ${status.maxContextTokens.toLocaleString('en-US')} tokens (${String(percent)}%)`,
      ].join('\n'),
    };
  },
};

const USAGE: SlashCommandSpec = {
  name: 'usage',
  description: 'Show token usage for this session',
  run: async (runtime) => {
    const usage = await runtime.session.getUsage();
    const total = usage.total;
    if (total === undefined) return { text: 'No usage recorded yet.' };
    const cache = total.inputCacheRead ?? 0;
    return {
      text: [
        `Input: ${total.inputOther.toLocaleString('en-US')} tokens`,
        `Output: ${total.output.toLocaleString('en-US')} tokens`,
        ...(cache > 0 ? [`Cache read: ${cache.toLocaleString('en-US')} tokens`] : []),
        ...(total.inputCacheCreation > 0
          ? [`Cache write: ${total.inputCacheCreation.toLocaleString('en-US')} tokens`]
          : []),
      ].join('\n'),
    };
  },
};

/**
 * `/goal resume` re-activates the goal without starting a turn of its own
 * (`resumeGoal` continues a paused goal only when a live turn can carry it);
 * this is the turn, worded as the TUI words a continuation.
 */
const GOAL_RESUME_PROMPT = 'Continue working on the goal.';

const GOAL: SlashCommandSpec = {
  name: 'goal',
  description: 'Start or manage the long-running goal',
  argumentHint: '[status|pause|resume|cancel|replace] [objective]',
  run: async (runtime, args) => {
    const [verb, ...rest] = args.split(/\s+/).filter((token) => token.length > 0);
    const objective = rest.join(' ').trim();
    switch (verb) {
      case undefined:
      case 'status': {
        const { goal } = await runtime.session.getGoal();
        return { text: goal === null ? 'No goal for this session.' : renderGoal(goal) };
      }
      case 'pause':
        return { text: renderGoal(await runtime.session.pauseGoal()) };
      case 'resume':
        return { text: renderGoal(await runtime.session.resumeGoal()), goal: GOAL_RESUME_PROMPT };
      case 'cancel':
        return { text: renderGoal(await runtime.session.cancelGoal()) };
      case 'replace': {
        if (objective.length === 0) return { text: 'Usage: /goal replace <objective>' };
        return { text: renderGoal(await runtime.session.createGoal({ objective, replace: true })), goal: objective };
      }
      default: {
        const text = args.trim();
        if (text.length === 0) return { text: 'Usage: /goal <objective>' };
        return { text: renderGoal(await runtime.session.createGoal({ objective: text })), goal: text };
      }
    }
  },
};

const SWARM: SlashCommandSpec = {
  name: 'swarm',
  description: 'Toggle swarm mode or run one task with it',
  argumentHint: '[on|off] | <task>',
  run: async (runtime, args) => {
    const command = args.trim().toLowerCase();
    if (command === 'on' || command === 'off') {
      await runtime.session.setSwarmMode(command === 'on', 'manual');
      return { text: `Swarm mode ${command}.` };
    }
    if (command.length === 0) {
      const status = await runtime.session.getStatus();
      const next = status.swarmMode !== true;
      await runtime.session.setSwarmMode(next, 'manual');
      return { text: `Swarm mode ${next ? 'on' : 'off'}.` };
    }
    await runtime.session.setSwarmMode(true, 'manual');
    return {
      text: 'Swarm mode on. Submitting the task.',
      prompt: args.trim(),
    };
  },
};

const TOWER: SlashCommandSpec = {
  name: 'tower',
  description: 'Report or toggle tower mode',
  argumentHint: '[status|on|off]',
  run: async (runtime, args) => {
    const command = args.trim().toLowerCase();
    if (command === 'on' || command === 'off') {
      await runtime.session.setTowerMode(command === 'on');
      return { text: `Tower mode ${command}.` };
    }
    return { text: await runtime.session.getTowerStatus() };
  },
};

const COMPACT: SlashCommandSpec = {
  name: 'compact',
  description: 'Compact the conversation context',
  argumentHint: '[instruction]',
  run: async (runtime, args) => {
    const instruction = args.trim();
    const stopReason = await runtime.compact(
      instruction.length === 0 ? undefined : instruction,
    );
    // Completion and cancellation are already on the transcript as a
    // `compaction_update`; a cancelled prompt must answer as cancelled.
    return stopReason === 'end_turn' ? {} : { stopReason };
  },
};

const INIT: SlashCommandSpec = {
  name: 'init',
  description: 'Create or refresh AGENTS.md for this workspace',
  run: async (runtime) => {
    await runtime.session.init();
    return { text: 'AGENTS.md generation requested.' };
  },
};

const UNDO: SlashCommandSpec = {
  name: 'undo',
  description: 'Undo the last N conversation turns',
  argumentHint: '[count]',
  run: async (runtime, args) => {
    const count = Number.parseInt(args.trim(), 10);
    const resolved = Number.isFinite(count) && count > 0 ? count : 1;
    await runtime.session.undoHistory(resolved);
    return { text: `Undid ${String(resolved)} turn(s).` };
  },
};

const TITLE: SlashCommandSpec = {
  name: 'title',
  description: 'Generate a title, or rename this session',
  argumentHint: '[title]',
  run: async (runtime, args) => {
    const given = args.trim();
    const title = given.length === 0 ? await runtime.generateTitle?.() : given;
    if (title === undefined || title.length === 0) {
      return {
        text:
          given.length === 0
            ? 'Could not generate a title: this session has no prompt to generate it from, or its model did not answer.'
            : 'Usage: /title <title>',
      };
    }
    await (runtime.setTitle?.(title) ?? runtime.harness.renameSession({ id: runtime.sessionId, title }));
    return { text: `Session title: "${title}".` };
  },
};

const ADD_DIR: SlashCommandSpec = {
  name: 'add-dir',
  description: 'Add a directory to this session',
  argumentHint: '<path>',
  // Kept callable, but the client's command palette should not offer it.
  hidden: true,
  run: async (runtime, args) => {
    const path = args.trim();
    if (path.length === 0) return { text: 'Usage: /add-dir <path>' };
    await runtime.session.addAdditionalDir(path);
    return { text: `Added ${path}.` };
  },
};

const TASKS: SlashCommandSpec = {
  name: 'tasks',
  description: 'List background tasks',
  run: async (runtime) => {
    const tasks = await runtime.session.listBackgroundTasks({ limit: 20 });
    if (tasks.length === 0) return { text: 'No background tasks.' };
    return {
      text: tasks
        .map((task) => {
          const record = task as unknown as Record<string, unknown>;
          const id = typeof record['taskId'] === 'string' ? record['taskId'] : '?';
          const status = typeof record['status'] === 'string' ? record['status'] : '?';
          const label =
            typeof record['description'] === 'string'
              ? record['description']
              : typeof record['command'] === 'string'
                ? record['command']
                : typeof record['kind'] === 'string'
                  ? record['kind']
                  : '';
          return `${id} [${status}]${label.length === 0 ? '' : ` — ${label}`}`;
        })
        .join('\n'),
    };
  },
};

const MCP: SlashCommandSpec = {
  name: 'mcp',
  description: 'List this workspace\'s MCP servers',
  run: async (runtime) => {
    const servers = await runtime.session.listMcpServers();
    if (servers.length === 0) return { text: 'No MCP servers configured.' };
    return {
      text: servers
        .map(
          (server) =>
            `${server.name} [${server.status}] ${server.transport} · ${String(server.toolCount)} tool(s)` +
            (server.error === undefined ? '' : `\nerror: ${server.error}`),
        )
        .join('\n'),
    };
  },
};












export const BUILTIN_COMMANDS: readonly SlashCommandSpec[] = [
  STATUS,
  USAGE,
  GOAL,
  SWARM,
  TOWER,
  COMPACT,
  INIT,
  UNDO,
  TITLE,
  ADD_DIR,
  TASKS,
  MCP,
];

/** The commands advertised to the client, in the ACP advertisement shape. */
export function availableBuiltinCommands(): AvailableCommand[] {
  return BUILTIN_COMMANDS.filter((spec) => spec.hidden !== true).map((spec) => ({
    name: spec.name,
    description: spec.description,
    ...(spec.argumentHint === undefined ? {} : { input: { hint: spec.argumentHint } }),
  }));
}

/** Parse `/name args`; null for plain text or for a bare `/`. */
export function parseSlashCommand(text: string): { name: string; args: string } | null {
  const match = /^\/([A-Za-z0-9._:-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (match === null) return null;
  const name = match[1];
  if (name === undefined) return null;
  return { name, args: match[2]?.trim() ?? '' };
}

/** Run a built-in command, or null when the name is not one. */
export async function runBuiltinCommand(
  name: string,
  args: string,
  runtime: CommandRuntime,
): Promise<CommandReply | null> {
  const spec = BUILTIN_COMMANDS.find((candidate) => candidate.name === name.toLowerCase());
  if (spec === undefined) return null;
  return spec.run(runtime, args);
}

function renderGoal(goal: {
  readonly objective: string;
  readonly status: string;
  readonly turnsUsed: number;
  readonly tokensUsed: number;
  readonly completionCriterion?: string;
  readonly terminalReason?: string;
}): string {
  return [
    `Goal: ${goal.objective.split('\n')[0] ?? ''}`,
    `Status: ${goal.status}`,
    `Turns: ${String(goal.turnsUsed)} · Tokens: ${goal.tokensUsed.toLocaleString('en-US')}`,
    ...(goal.completionCriterion === undefined ? [] : [`Done when: ${goal.completionCriterion}`]),
    ...(goal.terminalReason === undefined ? [] : [`Reason: ${goal.terminalReason}`]),
  ].join('\n');
}

/** Plugin commands as `pluginId:name` with their body as the prompt template. */
export async function pluginSlashCommands(
  session: KimiSession,
): Promise<{ advertised: AvailableCommand[]; bodies: Map<string, string> }> {
  const advertised: AvailableCommand[] = [];
  const bodies = new Map<string, string>();
  try {
    const defs = await session.listPluginCommands();
    for (const def of defs) {
      const name = `${def.pluginId}:${def.name}`;
      advertised.push({ name, description: def.description });
      bodies.set(name, def.body);
    }
  } catch {
    // Plugin discovery may be unavailable; commands are simply not offered.
  }
  return { advertised, bodies };
}

/** Expand a plugin command body the way the TUI does: body, then the arguments. */
export function expandPluginBody(body: string, args: string): string {
  if (args.length === 0) return body;
  if (body.includes('$ARGUMENTS')) return body.replaceAll('$ARGUMENTS', args);
  return `${body}\n\n${args}`;
}