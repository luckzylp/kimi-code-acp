/**
 * ACP v1 → v2 update translation (experimental draft v2).
 *
 * The run model, tool projection and activity cards are written against ACP
 * v1's session updates. v2 keeps the same envelope (`session/update` with
 * `{sessionId, update}`) but changes the update vocabulary:
 *
 * - tool cards and their progress are one `tool_call_update` (there is no
 *   separate `tool_call`), and v2 tool calls carry `name`;
 * - plans are `plan_update` with structured entries;
 * - display terminals are first-class (`terminal_update`,
 *   `terminal_output_chunk`) instead of `_meta.terminal_*`;
 * - foreground state is explicit (`state_update` running/idle), because v2's
 *   `session/prompt` response carries no stop reason.
 *
 * Everything not listed here is dropped rather than guessed at.
 */
import { randomUUID } from 'node:crypto';

import type { SessionNotification } from '@agentclientprotocol/sdk/unstable';

type V2Update = Record<string, unknown>;

/**
 * The whole-entity update a v2 chunk must follow, or undefined for an update
 * that is not a chunk. A v2 client rebuilds an entity from its chunks, so the
 * entity itself has to exist first (ACP-RESUME-205); the empty form is the one
 * that says "the chunks that follow build this from the beginning".
 */
const CHUNK_PRIMERS: Readonly<Record<string, string>> = {
  user_message_chunk: 'user_message',
  agent_message_chunk: 'agent_message',
  agent_thought_chunk: 'agent_thought',
};

export function chunkPrimer(update: Record<string, unknown>): Record<string, unknown> | undefined {
  const kind = update['sessionUpdate'];
  if (typeof kind !== 'string') return undefined;
  const whole = CHUNK_PRIMERS[kind];
  if (whole === undefined) return undefined;
  const messageId = update['messageId'];
  if (typeof messageId !== 'string' || messageId.length === 0) return undefined;
  return { sessionUpdate: whole, messageId, content: [] };
}

/** Translate one v1 notification into the v2 updates that replace it. */
export function toV2Updates(notification: SessionNotification): V2Update[] {
  const update = notification.update as Record<string, unknown> & { sessionUpdate: string };
  const meta = update['_meta'] as Record<string, unknown> | undefined;
  switch (update['sessionUpdate']) {
    case 'user_message_chunk':
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return [
        {
          sessionUpdate: update['sessionUpdate'],
          messageId: update['messageId'] ?? randomUUID(),
          content: update['content'],
        },
      ];
    case 'tool_call': {
      const terminal = terminalInfo(meta);
      const base: V2Update = {
        sessionUpdate: 'tool_call_update',
        toolCallId: update['toolCallId'],
        ...(typeof update['title'] === 'string' ? { name: update['title'], title: update['title'] } : {}),
        ...(update['kind'] === undefined ? {} : { kind: update['kind'] }),
        ...(update['status'] === undefined ? {} : { status: update['status'] }),
        ...(update['content'] === undefined ? {} : { content: update['content'] }),
        ...(update['locations'] === undefined ? {} : { locations: update['locations'] }),
        ...(update['rawInput'] === undefined ? {} : { rawInput: update['rawInput'] }),
      };
      return terminal === undefined
        ? [base]
        : [base, { sessionUpdate: 'terminal_update', terminalId: terminal.id, ...(terminal.cwd === undefined ? {} : { cwd: terminal.cwd }) }];
    }
    case 'tool_call_update': {
      const base: V2Update = {
        sessionUpdate: 'tool_call_update',
        toolCallId: update['toolCallId'],
        ...(update['status'] === undefined ? {} : { status: update['status'] }),
        ...(update['content'] === undefined ? {} : { content: update['content'] }),
        ...(update['rawOutput'] === undefined ? {} : { rawOutput: update['rawOutput'] }),
        ...(update['locations'] === undefined ? {} : { locations: update['locations'] }),
        ...(update['rawInput'] === undefined ? {} : { rawInput: update['rawInput'] }),
      };
      const out: V2Update[] = [base];
      const output = meta?.['terminal_output'] as { terminal_id?: string; data?: string } | undefined;
      if (typeof output?.terminal_id === 'string' && typeof output.data === 'string') {
        // v2 terminal payloads are base64 (Zed decodes them with STANDARD.decode);
        // v1's `_meta.terminal_output` is raw UTF-8 text.
        out.push({
          sessionUpdate: 'terminal_output_chunk',
          terminalId: output.terminal_id,
          data: Buffer.from(output.data, 'utf8').toString('base64'),
        });
      }
      const exit = meta?.['terminal_exit'] as
        | { terminal_id?: string; exit_code?: number; signal?: string | null }
        | undefined;
      if (typeof exit?.terminal_id === 'string') {
        out.push({
          sessionUpdate: 'terminal_update',
          terminalId: exit.terminal_id,
          exitStatus:
            exit.exit_code === undefined
              ? null
              : { exitCode: exit.exit_code, signal: exit.signal ?? null },
        });
      }
      return out;
    }
    case 'plan':
      return [
        {
          sessionUpdate: 'plan_update',
          plan: {
            type: 'items',
            planId: 'plan',
            entries: update['entries'],
          },
        },
      ];
    case 'config_option_update': {
      const options = Array.isArray(update['configOptions']) ? update['configOptions'] : [];
      return [
        {
          sessionUpdate: 'config_option_update',
          configOptions: toV2ConfigOptions(options as Record<string, unknown>[]),
        },
      ];
    }
    case 'available_commands_update': {
      const commands = Array.isArray(update['availableCommands'])
        ? (update['availableCommands'] as Record<string, unknown>[])
        : [];
      return [
        {
          sessionUpdate: 'available_commands_update',
          availableCommands: commands.map((command) => {
            const input = command['input'] as { hint?: unknown } | undefined;
            return {
              type: 'command',
              name: command['name'],
              description: command['description'],
              ...(typeof input?.hint === 'string'
                ? { input: { type: 'text', hint: input.hint } }
                : {}),
            };
          }),
        },
      ];
    }
    case 'notice':
    case 'compaction_update':
    case 'prompt_suggestions_update':
    case 'session_info_update':
    case 'usage_update':
    // Cursors and their rewind have the same shape in both versions, so a
    // client that declares `session.cursors` / `session.rewind` sees them as
    // they were built for v1.
    case 'cursor_update':
    case 'session_rewound':
      return [{ sessionUpdate: update['sessionUpdate'], ...rest(update) }];
    default:
      return [];
  }
}

/** v1 grouped options carry `group`; the v2 draft renamed that identifier to `groupId`. */
function toV2SelectOptions(options: unknown): unknown {
  if (!Array.isArray(options)) return options;
  return options.map((option) => {
    if (typeof option !== 'object' || option === null) return option;
    const record = option as Record<string, unknown>;
    if (typeof record['group'] !== 'string') return record;
    const { group, ...rest } = record;
    return { groupId: group, ...rest };
  });
}

/** v1 config options → v2 (`configId` instead of `id`). */
export function toV2ConfigOptions(options: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return options.map((option) => ({
    type: 'select',
    configId: option['id'],
    name: option['name'],
    ...(option['category'] === undefined ? {} : { category: option['category'] }),
    currentValue: option['currentValue'],
    options: toV2SelectOptions(option['options']),
  }));
}

/** Foreground state updates: v2 clients learn a turn ended from these. */
export function stateUpdate(
  state: 'running' | 'idle' | 'requires_action',
  stopReason?: string,
): V2Update {
  return state === 'idle'
    ? { sessionUpdate: 'state_update', state, stopReason: stopReason ?? 'end_turn' }
    : { sessionUpdate: 'state_update', state };
}

function terminalInfo(meta: Record<string, unknown> | undefined): { id: string; cwd?: string } | undefined {
  const info = meta?.['terminal_info'] as { terminal_id?: string; cwd?: string } | undefined;
  if (typeof info?.terminal_id !== 'string') return undefined;
  return { id: info.terminal_id, ...(typeof info.cwd === 'string' ? { cwd: info.cwd } : {}) };
}

function rest(update: Record<string, unknown>): Record<string, unknown> {
  const { sessionUpdate: _ignored, ...others } = update;
  return others;
}