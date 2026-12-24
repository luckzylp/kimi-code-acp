/**
 * `session/load` history replay (ADR 0001, Decision 4).
 *
 * The engine persists a session's context; ACP has no bulk history call, so the
 * loaded session's records are projected into the same `session/update`
 * notifications a live turn produces. Two rules keep replay honest:
 *
 * - **Injected context is not speech.** The engine folds reminders into a user
 *   turn — today's date, the permission mode, todo nudges, AGENTS.md notes — and
 *   wraps them in `<system-reminder>`. Replaying them as the user's words both
 *   leaks instructions nobody typed and shows history the live turn never
 *   showed. They are stripped, and an empty remainder is dropped.
 * - **Engine-started turns read like they did live.** A task notification is
 *   replayed as the same one-line introduction the live turn posts
 *   (`engine-turn.ts`), not as a wall of XML.
 *
 * What the user *did* type is replayed as they typed it (#5510): a slash skill
 * or plugin command as `/name args`, a shell command run in the TUI as
 * `$ command` followed by its output, and a file tool call with the location
 * the editor can open. Their stored form is the engine's prompt text, which is
 * not what the client showed.
 *
 * The record shape is structural on purpose: the SDK's replay type is generated
 * from the engine and this projection only reads the message fields.
 */
import type { SessionNotification } from '@agentclientprotocol/sdk/unstable';

import { goalCard, notice, planNotification, type GoalSnapshotLike, type TodoLike } from './activity';
import { describeEngineTurn, isAutonomousOrigin } from './engine-turn';
import { resultContent, toolCallLocations, toolKind, type DisplayPathLike } from './tool-calls';

/** One content part, as much as this projection reads. */
interface ReplayPart {
  readonly type: string;
  readonly text?: string;
  readonly think?: string;
  readonly hidden?: boolean;
  /** `source` marks a part the product added to a prompt (a skill, a hook). */
  readonly meta?: { readonly source?: string };
}

interface ReplayToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string | null;
}

/** One persisted message, as much as this projection reads. */
interface ReplayMessage {
  readonly role: string;
  readonly content: readonly ReplayPart[];
  readonly origin?: unknown;
  readonly id?: string;
  readonly toolCalls?: readonly ReplayToolCall[];
  readonly toolCallDisplays?: Readonly<Record<string, DisplayPathLike>>;
  readonly toolCallId?: string;
  readonly isError?: boolean;
}

/** The subset of the engine's replay records this projection reads. */
export interface ReplayRecord {
  readonly type: string;
  readonly message?: ReplayMessage;
  /** The engine's user-turn index for `message` records. */
  readonly turnId?: number;
  /** Present on `goal_updated` records. */
  readonly snapshot?: GoalSnapshotLike | null;
  /** Present on `turn_ended` records: how a replayed turn finished (#5617). */
  readonly reason?: string;
  readonly error?: { readonly code?: string; readonly message?: string } | undefined;
}

/** What the projection needs beyond the records themselves. */
export interface ReplayContext {
  /** The session's own directory: a relative tool path resolves against it. */
  readonly cwd?: string;
}

/** The engine user-turn index of each replayed user message, by its id. */
export function replayedTurnIndexByMessageId(
  records: readonly ReplayRecord[],
): Map<string, number> {
  const turns = new Map<string, number>();
  for (const record of records) {
    if (record.type !== 'message' || record.message?.role !== 'user') continue;
    const messageId = record.message.id;
    if (typeof messageId === 'string' && typeof record.turnId === 'number') {
      turns.set(messageId, record.turnId);
    }
  }
  return turns;
}

/** Markers that wrap context nobody typed: reminders, task notices, local commands. */
const STRIP_TAGS = [
  'system-reminder',
  'task-notification',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'local-command-stderr',
];

/**
 * `meta.source` values the engine sets on a part it added to a prompt rather
 * than the user typing it (`@moonshot-ai/core/llm/origin` and
 * `agent/contextMemory/hookParts`). Read structurally so replay needs neither
 * package; a stored message carries them, which is what makes them usable here.
 */
const SKILL_ACTIVATION_PART_SOURCE = 'skill activation';
const USER_PROMPT_SUBMIT_HOOK_SOURCE = 'user prompt submit hook';

/** Remove every `<tag>…</tag>` marker (nearest matching close), leaving speech. */
export function stripInjectedMarkers(text: string): string {
  let result = '';
  let index = 0;
  while (index < text.length) {
    if (text[index] === '<') {
      const tag = STRIP_TAGS.find((candidate) => text.startsWith(`<${candidate}>`, index));
      if (tag !== undefined) {
        const end = text.indexOf(`</${tag}>`, index + tag.length + 2);
        if (end !== -1) {
          index = end + tag.length + 3;
          continue;
        }
      }
    }
    result += text[index];
    index += 1;
  }
  return result;
}

/**
 * Turn a live session's current context messages into replay records, for a
 * `session/load` that arrives while the session still has work (a running turn
 * or a background task). Reloading the journal would close the live session
 * and stop that work; the in-memory context carries the same conversation
 * facts without touching it. Partially streamed messages are skipped, and user
 * messages are numbered in turn order for fork/rewind indexes.
 */
export function recordsFromContextHistory(history: readonly unknown[]): ReplayRecord[] {
  const records: ReplayRecord[] = [];
  let turnId = 0;
  for (const raw of history) {
    if (typeof raw !== 'object' || raw === null) continue;
    const message = raw as ReplayMessage & { readonly partial?: unknown };
    if (typeof message.role !== 'string' || message.role === 'system') continue;
    if (message.partial === true) continue;
    const record: { type: string; message: ReplayMessage; turnId?: number } = {
      type: 'message',
      message,
    };
    if (message.role === 'user') {
      turnId += 1;
      record.turnId = turnId;
    }
    records.push(record as ReplayRecord);
  }
  return records;
}

/** Project the persisted replay of one agent into ACP notifications, in order. */
export function projectReplay(
  sessionId: string,
  records: readonly ReplayRecord[],
  context: ReplayContext = {},
): SessionNotification[] {
  const out: SessionNotification[] = [];
  let turnId = 0;
  const toolCallTurns = new Map<string, number>();

  for (const record of records) {
    if (record.type === 'goal_updated') {
      if (record.snapshot !== null && record.snapshot !== undefined) {
        out.push(goalCard(sessionId, record.snapshot));
      }
      continue;
    }
    if (record.type === 'turn_ended') {
      // A resumed session must show that an earlier turn failed or was
      // stopped; otherwise history reads as if the agent simply went quiet.
      const line = endedTurnLine(record);
      if (line !== undefined) out.push(notice(sessionId, line));
      continue;
    }
    if (record.type !== 'message') continue;
    const message = record.message;
    if (message === undefined) continue;
    if (message.role === 'user') {
      const texts = userTexts(message);
      for (const text of texts) out.push(userChunk(sessionId, text, message.id));
      continue;
    }
    if (message.role === 'assistant') {
      turnId += 1;
      for (const part of message.content) {
        const update = assistantPart(sessionId, part);
        if (update !== null) out.push(update);
      }
      for (const toolCall of message.toolCalls ?? []) {
        toolCallTurns.set(toolCall.id, turnId);
        if (toolCall.name === 'TodoList') {
          // The todo list is the session's plan, not a card: restore it as one.
          const todos = todoItemsOf(toolCall.arguments);
          const plan = planNotification(sessionId, todos);
          if (plan !== null) out.push(plan);
          continue;
        }
        out.push(
          toolCallCard(sessionId, turnId, toolCall, message.toolCallDisplays?.[toolCall.id], context.cwd),
        );
      }
      continue;
    }
    if (message.role === 'tool') {
      const turn = message.toolCallId === undefined ? undefined : toolCallTurns.get(message.toolCallId);
      if (turn === undefined || message.toolCallId === undefined) continue;
      out.push(toolResultUpdate(sessionId, turn, message.toolCallId, message));
    }
  }
  return out;
}

/** A `<tag>`'s unescaped inner text, when the prompt carries one. */
function tagged(text: string, tag: string): string | undefined {
  const inner = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)?.[1];
  return inner?.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
}

/**
 * What a persisted user message reads as, in the user's own terms (#5510).
 *
 * Most messages are speech, with the product's own parts stripped. Three
 * stored shapes are not speech: a shell command run in the TUI (an input line
 * and an output line), a slash skill or plugin command (whose prompt is the
 * rendered skill body), and reminders (`injection`), which were never typed.
 */
function userTexts(message: ReplayMessage): string[] {
  const origin = (message.origin ?? undefined) as Record<string, unknown> | undefined;
  const kind = typeof origin?.['kind'] === 'string' ? (origin['kind'] as string) : undefined;
  if (origin === undefined) return speechOf(message);
  if (kind === 'shell_command') {
    return shellCommandTexts(message.content, origin['phase'] === 'output');
  }
  if (kind === 'skill_activation') {
    if (origin['trigger'] !== 'user-slash') return [];
    const name = typeof origin['skillName'] === 'string' ? origin['skillName'] : undefined;
    if (name === undefined) return speechOf(message);
    // The command menu advertises a skill as `$name`; replay it that way.
    return [slashText(`$${name}`, origin['skillArgs'], message.content)];
  }
  if (kind === 'plugin_command') {
    const pluginId = typeof origin['pluginId'] === 'string' ? origin['pluginId'] : undefined;
    const commandName = typeof origin['commandName'] === 'string' ? origin['commandName'] : undefined;
    if (pluginId === undefined || commandName === undefined) return speechOf(message);
    return [slashText(`/${pluginId}:${commandName}`, origin['commandArgs'], message.content)];
  }
  if (isAutonomousOrigin(message.origin) || kind === 'system_trigger') {
    const note = describeEngineTurn(message.origin, textOf(message.content));
    return note === undefined ? [] : [note];
  }
  // The rest of the product's own context: a reminder folded into a turn, a
  // compaction summary, a hook result, a retried prompt. None was typed, and
  // the live turn showed none of them as the user's words (#5510).
  if (kind === 'injection' || kind === 'compaction_summary' || kind === 'hook_result' || kind === 'retry') {
    return [];
  }
  return speechOf(message);
}

/** The text the user typed: product parts and folded-in reminders removed. */
function speechOf(message: ReplayMessage): string[] {
  const parts = message.content.filter(
    (part) =>
      part.type === 'text' &&
      part.meta?.['source'] !== SKILL_ACTIVATION_PART_SOURCE &&
      part.meta?.['source'] !== USER_PROMPT_SUBMIT_HOOK_SOURCE,
  );
  const speech = stripInjectedMarkers(textOf(parts) ?? '').trim();
  return speech.length === 0 ? [] : [speech];
}

/** The command line of a TUI shell command, or its output as a fenced block. */
function shellCommandTexts(content: readonly ReplayPart[], isOutput: boolean): string[] {
  const text = textOf(content) ?? '';
  if (!isOutput) {
    const command = (tagged(text, 'bash-input') ?? text).trim();
    return command.length === 0 ? [] : [`$ ${command}\n\n`];
  }
  const output = [tagged(text, 'bash-stdout'), tagged(text, 'bash-stderr')]
    .map((stream) => stream?.trimEnd() ?? '')
    .filter((stream) => stream.length > 0)
    .join('\n');
  return output.length === 0 ? [] : [`${fenceFor(output)}\n\n`];
}

/** A fence longer than any backtick run in `text`, so the block cannot close early. */
function fenceFor(text: string): string {
  let longest = 0;
  let run = 0;
  for (const character of text) {
    run = character === '`' ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  const ticks = '`'.repeat(Math.max(3, longest + 1));
  return `${ticks}\n${text}\n${ticks}`;
}

/**
 * A slash command as typed, plus whatever the user attached to it. The stored
 * content starts with the rendered command body, which the client never showed;
 * the model-tool and nested-skill activations are not typed speech at all.
 */
function slashText(command: string, args: unknown, content: readonly ReplayPart[]): string {
  const caller = content
    .slice(1)
    .flatMap((part) => (part.type === 'text' && part.meta?.['source'] === undefined ? [part.text ?? ''] : []))
    .join('')
    .trim();
  const typed = typeof args === 'string' ? args.trim() : '';
  if (caller.length > 0) return `${command} ${caller}`;
  return typed.length === 0 ? command : `${command} ${typed}`;
}

/** How a replayed turn ended, when the client was not already told. */
function endedTurnLine(record: ReplayRecord): string | undefined {
  if (record.reason === 'cancelled') return '[kimi-code] The turn was stopped.';
  if (record.reason !== 'failed') return undefined;
  const message = record.error?.message;
  return message === undefined || message.length === 0
    ? '[kimi-code] The turn failed.'
    : `[kimi-code] The turn failed: ${message}`;
}

function textOf(content: readonly ReplayPart[]): string | undefined {
  const text = content.map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('');
  return text.length === 0 ? undefined : text;
}

function userChunk(sessionId: string, text: string, messageId?: string): SessionNotification {
  return {
    sessionId,
    update: {
      sessionUpdate: 'user_message_chunk',
      ...(messageId === undefined ? {} : { messageId }),
      content: { type: 'text', text },
    },
  };
}

/** The message fields a first prompt is read from; replay records and live context both fit. */
interface PromptMessage {
  readonly role: string;
  readonly content: readonly { readonly type: string; readonly text?: string | undefined }[];
  readonly origin?: unknown;
}

/**
 * The first thing the user actually typed in a message list. Injected context
 * and engine-started prompts are skipped: they are not the user's words. `/title`
 * reads it for a loaded session (replay records) and a resumed one (the stored
 * context), so both name the same prompt. A slash skill reads as the command
 * the user typed, not as the skill body it expanded into (#5618) — otherwise
 * the title is the first line of a prompt nobody wrote.
 */
export function firstTypedPrompt(messages: readonly PromptMessage[]): string | undefined {
  for (const message of messages) {
    if (message.role !== 'user' || isAutonomousOrigin(message.origin)) continue;
    const [first] = userTexts(message as ReplayMessage);
    const text = first?.trim() ?? '';
    if (text.length > 0) return text;
  }
  return undefined;
}

/** The first user prompt in a replayed history. */
export function firstUserText(records: readonly ReplayRecord[]): string | undefined {
  const messages = records.flatMap((record) =>
    record.type === 'message' && record.message !== undefined ? [record.message] : [],
  );
  return firstTypedPrompt(messages);
}

/** Ids of the user prompts in a replay, in order, for cursor announcements. */
export function replayedUserMessageIds(records: readonly ReplayRecord[]): string[] {
  const ids: string[] = [];
  for (const record of records) {
    if (record.type !== 'message' || record.message === undefined) continue;
    const message = record.message;
    if (message.role !== 'user') continue;
    if (!isAutonomousOrigin(message.origin)) {
      const id = message.id;
      if (typeof id === 'string' && id.length > 0) ids.push(id);
    }
  }
  return ids;
}

function assistantPart(sessionId: string, part: ReplayPart): SessionNotification | null {
  if (part.type === 'text' && (part.text ?? '').length > 0) {
    return {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text ?? '' } },
    };
  }
  if (part.type === 'think' && (part.think ?? '').length > 0 && part.hidden !== true) {
    return {
      sessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: part.think ?? '' } },
    };
  }
  return null;
}

/**
 * A replayed tool card, with the location the editor can open (#5510): the
 * card is part of the history the user scrolls back to, and a path they can
 * click is the difference between a log line and a place to look.
 */
function toolCallCard(
  sessionId: string,
  turnId: number,
  toolCall: ReplayToolCall,
  display: DisplayPathLike,
  cwd: string | undefined,
): SessionNotification {
  const args = parseArguments(toolCall.arguments);
  const locations = toolCallLocations(args, display, cwd);
  return {
    sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: `${turnId}:${toolCall.id}`,
      title: toolCall.name,
      kind: toolKind(toolCall.name),
      status: 'pending',
      rawInput: args,
      ...(locations === undefined ? {} : { locations }),
    },
  };
}

function toolResultUpdate(
  sessionId: string,
  turnId: number,
  toolCallId: string,
  message: ReplayMessage,
): SessionNotification {
  return {
    sessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: `${turnId}:${toolCallId}`,
      status: message.isError === true ? 'failed' : 'completed',
      content: resultContent(textOf(message.content) ?? ''),
    },
  };
}

/** The `todos` a TodoList call persisted, when its arguments still parse. */
function todoItemsOf(args: string | null): TodoLike[] {
  const parsed = parseArguments(args);
  if (typeof parsed !== 'object' || parsed === null) return [];
  const todos = (parsed as { todos?: unknown }).todos;
  if (!Array.isArray(todos)) return [];
  return todos.flatMap((item): TodoLike[] => {
    if (typeof item !== 'object' || item === null) return [];
    const record = item as Record<string, unknown>;
    const title = record['title'];
    const status = record['status'];
    return typeof title === 'string' && typeof status === 'string' ? [{ title, status }] : [];
  });
}

function parseArguments(args: string | null): unknown {
  if (args === null) return undefined;
  try {
    return JSON.parse(args) as unknown;
  } catch {
    return args;
  }
}