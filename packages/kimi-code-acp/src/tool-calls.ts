/**
 * Tool-call projection (ADR 0001, Decision 4).
 *
 * The engine runs tools in-process — including Bash — so the client renders a
 * **shadow** of work it does not own: a tool card plus, for commands, a
 * display terminal fed through the v1 `_meta` channel that codex-acp and
 * claude-agent-acp use and Zed consumes since 1.29:
 *
 *   tool_call._meta.terminal_info            { terminal_id, cwd }
 *   tool_call_update._meta.terminal_output   { terminal_id, data }
 *   tool_call_update._meta.terminal_exit     { terminal_id, exit_code, signal }
 *
 * Degradation (ADR Decision 3): a client without the capability gets the
 * command's output once, in the final update, never a re-sent buffer per chunk.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import type {
  SessionNotification,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolKind,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable';
import type { ToolCallDeltaEvent, ToolCallStartedEvent, ToolResultEvent, ToolUpdatedEvent } from '@moonshot-ai/kimi-code-sdk';
import type { ToolInputDisplay } from '@moonshot-ai/agent-core-v2/tool/toolInputDisplay';

import { isResultParts, partsToAcpContent, resultImageUrls, type AcpImage } from './content';

/** Bytes inspected to tell a text file from a blob. */
const SNIFF_BYTES = 8 * 1024;
/** Characters of a tool result kept in the card; the model has the full text. */
const RESULT_PREVIEW_CHARS = 16 * 1024;
/** Argument growth before another streamed update is worth a re-render. */
const ARG_GROWTH_CHARS = 32;
/** Argument stream stall after which the pending tail is flushed. */
const ARG_STALL_MS = 120;
/** Output bytes buffered before a terminal update is pushed. */
const TERMINAL_FLUSH_CHARS = 8 * 1024;
/** Output age at which a partial terminal update is pushed anyway. */
const TERMINAL_FLUSH_MS = 50;
/**
 * A card with no terminal still shows what its tool prints while it runs
 * (#5525): the editor would otherwise show a command's output only once the
 * command ended — the one moment a long build makes it useless. Bounded to the
 * latest 50,000 characters and to one update per 250 ms per call, the same
 * budget the upstream ACP server uses.
 */
const LIVE_OUTPUT_MAX_CHARS = 50_000;
const LIVE_OUTPUT_FLUSH_MS = 250;
const LIVE_OUTPUT_TRUNCATED_MARKER = '[…truncated]\n';
/**
 * How much of a background task's log is read back per poll and kept to
 * detect overlap with what was already emitted. The engine exposes only a
 * tail, not an offset, so the window bounds each read of a large log.
 */
export const TASK_OUTPUT_WINDOW_CHARS = 262_144;

export function acpToolCallId(turnId: number, toolCallId: string): string {
  return `${turnId}:${toolCallId}`;
}

/** The ACP tool kind for an engine tool name. */
export function toolKind(name: string): ToolKind {
  switch (name) {
    case 'Read':
      return 'read';
    case 'Glob':
    case 'Grep':
      return 'search';
    case 'Write':
    case 'Edit':
      return 'edit';
    case 'Bash':
    case 'Terminal':
      return 'execute';
    case 'FetchURL':
    case 'WebFetch':
    case 'WebSearch':
      return 'fetch';
    case 'Think':
      return 'think';
    case 'EnterPlanMode':
    case 'ExitPlanMode':
      return 'switch_mode';
    default:
      return 'other';
  }
}

function acpStatus(status: string): ToolCallStatus {
  switch (status) {
    case 'running':
    case 'stopping':
      return 'in_progress';
    case 'success':
      return 'completed';
    case 'aborted':
    case 'failed':
      return 'failed';
    default:
      return 'in_progress';
  }
}

/** A regular, readable text file — the only kind of path a location may name. */
function isReadableFile(path: string): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    if (stat.size === 0) return true;
    const fd = openSync(path, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, SNIFF_BYTES));
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      return !buffer.subarray(0, read).includes(0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** What a location or a diff needs from a display block: the path and the edit text. */
export type DisplayPathLike =
  | {
      readonly kind?: string;
      readonly path?: string;
      readonly before?: string;
      readonly after?: string;
      readonly content?: string;
      readonly operation?: string;
    }
  | undefined;

function displayPath(display: DisplayPathLike): string | undefined {
  if (display === undefined) return undefined;
  if (display.kind === 'file_io' || display.kind === 'diff') return display.path;
  return undefined;
}

function argsPath(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const record = args as Record<string, unknown>;
  for (const key of ['file_path', 'path']) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/** The line a Read started at, so the editor opens the file where the model looked. */
function firstLineRead(name: string | undefined, args: unknown): number | undefined {
  if (name !== 'Read' || typeof args !== 'object' || args === null) return undefined;
  const offset = (args as Record<string, unknown>)['line_offset'];
  return typeof offset === 'number' && Number.isInteger(offset) && offset > 0 ? offset : undefined;
}

/** Locations the client may open: absolute paths that are regular text files. */
export function toolCallLocations(
  args: unknown,
  display: DisplayPathLike,
  cwd: string | undefined,
  name?: string,
): ToolCallLocation[] | undefined {
  const line = firstLineRead(name, args);
  for (const candidate of [displayPath(display), argsPath(args)]) {
    if (candidate === undefined) continue;
    // `~` is the user's home in a shell, not in a path, and an attachment URI
    // is a media file the editor cannot open as text (#5510).
    if (candidate.startsWith('~') || candidate.startsWith('kimi-file:')) continue;
    // A relative path means nothing without the session's directory; replay
    // of a session whose directory is unknown still resolves an absolute one.
    const absolute = isAbsolute(candidate) ? candidate : cwd === undefined ? undefined : resolve(cwd, candidate);
    if (absolute !== undefined && isReadableFile(absolute)) {
      return [line === undefined ? { path: absolute } : { path: absolute, line }];
    }
  }
  return undefined;
}

/** The diff a display block carries: an edit or a file write with before/after text. */
export function displayDiff(display: DisplayPathLike): ToolCallContent | undefined {
  if (display === undefined || display.path === undefined) return undefined;
  if (display.kind === 'diff' && display.before !== undefined && display.after !== undefined) {
    return { type: 'diff', path: display.path, oldText: display.before, newText: display.after };
  }
  if (display.kind === 'file_io' && display.before !== undefined && display.after !== undefined) {
    return { type: 'diff', path: display.path, oldText: display.before, newText: display.after };
  }
  return undefined;
}

/** A reviewed plan as a text block; `plan_review` has no diff shape. */
function planReviewText(display: Extract<ToolInputDisplay, { kind: 'plan_review' }>): string | undefined {
  if (display.plan.trim().length === 0) return undefined;
  return display.path === undefined ? display.plan : `Plan saved to: ${display.path}\n\n${display.plan}`;
}

function startContent(event: ToolCallStartedEvent): ToolCallContent[] {
  const content: ToolCallContent[] = [];
  const display = event.display;
  const diff = displayDiff(display);
  if (diff !== undefined) content.push(diff);
  if (display?.kind === 'plan_review') {
    const plan = planReviewText(display);
    if (plan !== undefined) content.push({ type: 'content', content: { type: 'text', text: plan } });
  }
  if (display?.kind === 'command') {
    const cwd = display.cwd === undefined ? '' : `# ${display.cwd}\n`;
    content.push({
      type: 'content',
      content: { type: 'text', text: `${cwd}$ ${display.command}` },
    });
  } else {
    content.push({ type: 'content', content: { type: 'text', text: stringifyArgs(event.args) } });
  }
  return content;
}

/**
 * One bounded preview of a tool result, as a card's content.
 *
 * A command's output is fenced: clients render tool content as markdown, so an
 * unfenced result reads as prose next to the command block the card started
 * with. The omission notice stays outside the fence.
 */
export function resultContent(
  output: unknown,
  options: { readonly codeBlock?: boolean; readonly images?: ReadonlyMap<string, AcpImage> } = {},
): ToolCallContent[] {
  // Multi-part results (a tool that returns text beside an image) keep their
  // shape instead of collapsing to JSON. A plain string still gets the bounded
  // preview and, for commands, the fenced code block.
  if (isResultParts(output)) {
    const content = partsToAcpContent(output, options.images);
    if (content.length > 0) return content;
  }
  const text = resultText(output);
  if (text.length === 0) return [];
  const truncated = text.length > RESULT_PREVIEW_CHARS;
  const omitted = text.length - RESULT_PREVIEW_CHARS;
  const shown = truncated ? trimLeadingSurrogate(text.slice(omitted)) : text;
  const notice = truncated ? `… ${omitted.toLocaleString('en-US')} earlier characters omitted …\n` : '';
  const body = options.codeBlock === true ? `${notice}${fenced(shown)}` : `${notice}${shown}`;
  return [{ type: 'content', content: { type: 'text', text: body } }];
}

/** Drop a low surrogate left at the start of a slice cut between two code units. */
export function trimLeadingSurrogate(text: string): string {
  const code = text.charCodeAt(0);
  return code >= 0xdc00 && code <= 0xdfff ? text.slice(1) : text;
}

/** A fence longer than any backtick run inside `text`, so the block cannot close early. */
function fenced(text: string): string {
  let longest = 0;
  let run = 0;
  for (const character of text) {
    run = character === '`' ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  const ticks = '`'.repeat(Math.max(3, longest + 1));
  return `${ticks}\n${text.replace(/\n$/, '')}\n${ticks}`;
}

function resultText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    return output
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part === 'object' && part !== null) {
          const record = part as Record<string, unknown>;
          if (typeof record['text'] === 'string') return record['text'];
        }
        return '';
      })
      .join('');
  }
  if (output === undefined || output === null) return '';
  try {
    return JSON.stringify(output, null, 2) ?? String(output);
  } catch {
    return String(output);
  }
}

function stringifyArgs(args: unknown): string {
  try {
    return JSON.stringify(args) ?? String(args);
  } catch {
    return String(args);
  }
}

/** The same, indented, for a block the user reads inside an approval prompt. */
function stringifyArgsIndented(args: unknown): string {
  try {
    return JSON.stringify(args, undefined, 2) ?? String(args);
  } catch {
    return String(args);
  }
}

/** Per-call state the projection needs across events. */
interface TrackedCall {
  readonly acpId: string;
  /** The engine's per-turn tool call id, for lookups that carry no turn. */
  readonly engineId: string;
  readonly turnId: number;
  readonly name: string;
  readonly title: string;
  readonly kind: ToolKind;
  argsText: string;
  argsLengthAtFlush: number;
  argsTimer: ReturnType<typeof setTimeout> | undefined;
  /** The display block the call rendered: a diff or command names its target. */
  readonly display: ToolInputDisplay | undefined;
  /** The diff the card shows; kept on the completed card so an edit still reads as one. */
  readonly diff: ToolCallContent | undefined;
  readonly terminalId: string | undefined;
  terminalBuffer: string;
  terminalTimer: ReturnType<typeof setTimeout> | undefined;
  /** A card without a terminal streams its output as text content. */
  liveText: string;
  liveTruncated: boolean;
  /** The next `tool.updated` output offset this card expects. */
  liveNextOffset: number;
  liveUnsent: boolean;
  liveTimer: ReturnType<typeof setTimeout> | undefined;
  /** Output bytes already emitted for this call, from `tool.updated` or a task log. */
  outputBytes: number;
  /** The last {@link TASK_OUTPUT_WINDOW_CHARS} characters already emitted for this call. */
  outputTail: string;
  exitCode: number | undefined;
  signal: string | undefined;
  /**
   * The background task this call was detached into. The tool ends with a
   * detach acknowledgment while the task keeps running, so the card's terminal
   * status belongs to the task, not to the tool result.
   */
  taskId: string | undefined;
  readonly startedAt: number;
  finished: boolean;
}

export interface ToolCallsOptions {
  readonly sessionId: string;
  readonly cwd: () => string;
  /** `_meta.terminal_output` is rendered by the client. */
  readonly shadowTerminals: boolean;
  /** The client appends `_meta.terminal_output_delta` chunks itself. */
  readonly terminalOutputDelta?: boolean;
  readonly emit: (notification: SessionNotification) => void;
  /** Resolve a media URL in a tool result to an inline image, when the session can. */
  readonly readImage?: (url: string) => Promise<AcpImage | undefined>;
  readonly now?: () => number;
}

export class ToolCalls {
  /** Keyed by the ACP id (`turn:call`), so a provider that reuses ids cannot cross turns. */
  private readonly calls = new Map<string, TrackedCall>();
  /** Latest call per engine tool-call id, for requests that carry no turn (an approval). */
  private readonly byEngineId = new Map<string, TrackedCall>();
  /** Times a tool-call id was announced in its turn; a repeated id gets its own card. */
  private readonly announcedCounts = new Map<string, number>();
  /** Calls detached into a background task, by task id, until the task ends. */
  private readonly byTask = new Map<string, TrackedCall>();
  private disposed = false;
  private readonly now: () => number;

  constructor(private readonly options: ToolCallsOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * The card to attach a permission request to, while the call is pending.
   *
   * The approval prompt is the one moment a user decides about a command, so
   * it carries the complete command, the directory it runs in and the file it
   * targets — a truncated title is not enough to judge (#5403).
   */
  pendingCall(toolCallId: string): ToolCallUpdate | undefined {
    const call = this.byEngineId.get(toolCallId);
    if (call === undefined) return undefined;
    const args = parseArgs(call.argsText);
    const content: ToolCallContent[] = [];
    if (call.diff !== undefined) {
      content.push(call.diff);
    } else if (call.display?.kind === 'file_io' && call.display.operation === 'write' && call.display.content !== undefined) {
      // A write's approval needs the text being written, not just the path.
      content.push({ type: 'content', content: { type: 'text', text: call.display.content } });
    } else if (call.display?.kind === 'command') {
      content.push({ type: 'content', content: { type: 'text', text: call.display.command } });
      content.push({
        type: 'content',
        content: { type: 'text', text: `Working directory\n${commandCwd(call.display, this.options.cwd())}` },
      });
    } else if (call.display?.kind === 'generic' && call.display.detail !== undefined) {
      // An MCP call's arguments are its display: show them formatted.
      content.push({ type: 'content', content: { type: 'text', text: stringifyArgsIndented(call.display.detail) } });
    }
    const locations = toolCallLocations(args, call.display, this.options.cwd(), call.name);
    return {
      toolCallId: call.acpId,
      title: call.title,
      kind: call.kind,
      status: 'in_progress',
      rawInput: args,
      ...(content.length === 0 ? {} : { content }),
      ...(locations === undefined ? {} : { locations }),
    };
  }

  started(event: ToolCallStartedEvent): void {
    const baseKey = acpToolCallId(event.turnId, event.toolCallId);
    const count = (this.announcedCounts.get(baseKey) ?? 0) + 1;
    this.announcedCounts.set(baseKey, count);
    // A command after a compaction can reuse the same engine call id: give the
    // new card its own id instead of replacing the older card's content.
    const acpId = count === 1 ? baseKey : `${baseKey}:${count}`;
    const kind = toolKind(event.name);
    const command = commandOf(event.display, event.args);
    // Zed renders an execute tool's title as the command (a wrapping code block
    // in the card, and the display terminal's label), so the title must be the
    // command itself; a verb like "Running" would hide it.
    const title =
      event.display?.kind === 'command' && command !== undefined
        ? command
        : event.description ?? event.name;
    const terminalId = this.options.shadowTerminals && kind === 'execute' && command !== undefined ? acpId : undefined;
    const call: TrackedCall = {
      acpId,
      engineId: event.toolCallId,
      turnId: event.turnId,
      name: event.name,
      title,
      kind,
      argsText: stringifyArgs(event.args),
      argsLengthAtFlush: stringifyArgs(event.args).length,
      argsTimer: undefined,
      display: event.display as ToolInputDisplay | undefined,
      diff: displayDiff(event.display as ToolInputDisplay | undefined),
      terminalId,
      terminalBuffer: '',
      terminalTimer: undefined,
      liveText: '',
      liveTruncated: false,
      liveNextOffset: 0,
      liveUnsent: false,
      liveTimer: undefined,
      outputBytes: 0,
      outputTail: '',
      exitCode: undefined,
      signal: undefined,
      taskId: undefined,
      startedAt: this.now(),
      finished: false,
    };
    this.calls.set(acpId, call);
    this.byEngineId.set(event.toolCallId, call);

    // A call with a display terminal carries the terminal and nothing else.
    // `content` in an update *replaces* the collection (ACP schema), so any
    // text block sent beside it would drop the terminal on the next update and
    // leave the output as prose. The command is the card's title already.
    const content: ToolCallContent[] =
      terminalId === undefined ? startContent(event) : [{ type: 'terminal', terminalId }];
    this.emit({
      sessionId: this.options.sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: acpId,
        title,
        kind,
        status: 'pending',
        content,
        rawInput: event.args,
        locations: toolCallLocations(event.args, event.display, this.options.cwd(), event.name),
        ...(terminalId === undefined
          ? {}
          : { _meta: { terminal_info: { terminal_id: terminalId, cwd: commandCwd(event.display, this.options.cwd()) } } }),
      },
    });
  }

  /** The live card for an engine call id, following a repeated announcement's newest card. */
  private currentCall(turnId: number, toolCallId: string): TrackedCall | undefined {
    const baseKey = acpToolCallId(turnId, toolCallId);
    const count = this.announcedCounts.get(baseKey) ?? 1;
    return this.calls.get(count === 1 ? baseKey : `${baseKey}:${count}`);
  }

  /** Argument deltas, streamed coarsely — the started upgrade carries the full set. */
  delta(event: ToolCallDeltaEvent): void {
    const call = this.currentCall(event.turnId, event.toolCallId);
    if (call === undefined) return;
    call.argsText += event.argumentsPart ?? '';
    if (call.argsText.length - call.argsLengthAtFlush < ARG_GROWTH_CHARS) {
      call.argsTimer ??= this.armArgsFlush(call);
      return;
    }
    this.flushArgs(call);
  }

  updated(event: ToolUpdatedEvent): void {
    const call = this.currentCall(event.turnId, event.toolCallId);
    if (call === undefined) return;
    // A detached tool ends with an acknowledgment while its task keeps running:
    // remember the binding before the result arrives, and never let this
    // update reach a terminal status. The card follows the task from here.
    if (event.detached === true && typeof event.taskId === 'string' && event.taskId.length > 0) {
      this.bindTask(event.toolCallId, event.taskId);
    }
    const task = event.fields['task'];
    if (typeof task === 'object' && task !== null) {
      const record = task as Record<string, unknown>;
      if (typeof record['exitCode'] === 'number') call.exitCode = record['exitCode'];
    }
    if (typeof event.fields['signal'] === 'string') call.signal = event.fields['signal'];

    if (event.output !== undefined && event.output.text.length > 0) {
      call.outputBytes = Math.max(
        call.outputBytes,
        event.output.offset + Buffer.byteLength(event.output.text),
      );
      if (call.terminalId !== undefined) this.appendTerminal(call, event.output.text);
      else this.appendLiveOutput(call, event.output);
      this.appendOutputTail(call, event.output.text);
    }

    this.emit({
      sessionId: this.options.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: call.acpId,
        status: call.taskId === undefined ? acpStatus(event.status) : 'in_progress',
        ...(event.detached ? { _meta: { detached: true } } : {}),
      },
    });
  }

  result(event: ToolResultEvent): void {
    const call = this.currentCall(event.turnId, event.toolCallId);
    if (call === undefined || call.finished) return;
    if (call.taskId !== undefined) {
      // The tool ended, but its task did not: the card and the terminal stay
      // open until the task itself ends. The output of this result has already
      // streamed through `tool.updated`, so appending it here would repeat it.
      this.flushArgs(call);
      this.flushTerminal(call);
      this.emit({
        sessionId: this.options.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: call.acpId,
          status: 'in_progress',
          _meta: { detached: true },
        },
      });
      return;
    }
    // Same replacement rule: a terminal card keeps its terminal, and the
    // output arrives through `_meta.terminal_output`; a card without one gets
    // the result as text (fenced for a command, so it reads like the command).
    // An edit keeps its diff beside the result: the diff was the card's content
    // while the call ran, and replacing it with a one-line result would lose it.
    const status = event.isError === true ? 'failed' : 'completed';
    const base =
      call.terminalId === undefined ? resultContent(event.output, { codeBlock: call.kind === 'execute' }) : [];
    const content = call.diff === undefined || event.isError === true ? base : [call.diff, ...base];
    this.finishCall(call, status, {
      content,
      rawOutput: event.output,
      exitCode: call.exitCode ?? (event.isError === true ? 1 : 0),
    });
    // Images in a tool result arrive after the text: resolving them reads the
    // session's media store, so the result goes out first and is replaced by
    // the same completed card with its image blocks once they are ready.
    const urls = resultImageUrls(event.output);
    if (call.terminalId === undefined && urls.length > 0 && this.options.readImage !== undefined) {
      void this.emitResultImages(call.acpId, call.kind, event.output, status, call.diff, event.isError === true);
    }
  }

  private async emitResultImages(
    acpId: string,
    kind: ToolKind,
    output: unknown,
    status: 'completed' | 'failed',
    diff: ToolCallContent | undefined,
    isError: boolean,
  ): Promise<void> {
    const urls = resultImageUrls(output);
    const images = new Map<string, AcpImage>();
    for (const url of new Set(urls)) {
      const image = await this.options.readImage?.(url).catch(() => undefined);
      if (image !== undefined) images.set(url, image);
    }
    if (this.disposed || images.size === 0) return;
    const base = resultContent(output, { codeBlock: kind === 'execute', images });
    const content = diff === undefined || isError ? base : [diff, ...base];
    this.emit({
      sessionId: this.options.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: acpId,
        status,
        content,
      },
    });
  }

  /**
   * Bind a call to the background task it was detached into. Called from the
   * tool update that carries the detach, and again from the task's start event
   * (`parentToolCallId`) for a task that never went through one.
   */
  bindTask(toolCallId: string, taskId: string): void {
    const call = this.byEngineId.get(toolCallId);
    if (call === undefined || call.finished) return;
    if (call.taskId === taskId) return;
    if (call.taskId !== undefined) this.byTask.delete(call.taskId);
    call.taskId = taskId;
    this.byTask.set(taskId, call);
  }

  /**
   * Stream a detached task's log tail into its card.
   *
   * Since 2.10.1 a background command writes to its task log file rather than
   * through the parent's pipe, and `tool.updated` output stops when the
   * foreground call detaches. The caller reads a bounded tail of the log; only
   * the characters past what the card already holds are emitted, so polling
   * cannot repeat output. When the log outgrows the window the overlap with
   * the previous tail finds the new suffix.
   */
  streamTaskOutput(taskId: string, snapshot: string): void {
    const call = this.byTask.get(taskId);
    if (call === undefined || call.finished) return;
    if (snapshot.length === 0) return;
    const overlap = suffixPrefixOverlap(call.outputTail, snapshot);
    const text = snapshot.slice(overlap);
    if (text.length === 0) return;
    if (call.terminalId !== undefined) this.appendTerminal(call, text);
    else this.appendLiveOutput(call, { offset: call.outputBytes, text });
    call.outputBytes += Buffer.byteLength(text);
    this.appendOutputTail(call, text);
  }

  /**
   * The background task behind a card ended: this is the card's real outcome.
   * A terminal card closes with the task's exit code; a card without one just
   * takes its final status.
   */
  finishTask(taskId: string, info: { readonly status?: string; readonly exitCode?: number | null }): void {
    const call = this.byTask.get(taskId);
    if (call === undefined || call.finished) return;
    const exitCode = typeof info.exitCode === 'number' ? info.exitCode : undefined;
    const failed = info.status !== undefined && info.status !== 'completed'
      ? true
      : exitCode !== undefined && exitCode !== 0;
    this.finishCall(call, failed ? 'failed' : 'completed', {
      ...(exitCode === undefined ? {} : { exitCode }),
    });
  }

  /**
   * Emit a card's one terminal update and forget the call. Every path that
   * ends a card goes through here, so a late event cannot overwrite it.
   */
  private finishCall(
    call: TrackedCall,
    status: 'completed' | 'failed',
    options: {
      readonly content?: ToolCallContent[];
      readonly rawOutput?: unknown;
      readonly exitCode?: number | null;
    } = {},
  ): void {
    if (call.finished) return;
    this.flushArgs(call);
    this.flushTerminal(call);
    // The result replaces the card's content; live output stops here so a late
    // chunk cannot overwrite the finished result with a partial stream.
    this.endLiveOutput(call);
    const exitCode = options.exitCode ?? call.exitCode ?? (status === 'failed' ? 1 : 0);
    const meta =
      call.terminalId === undefined
        ? {}
        : {
            terminal_exit: {
              terminal_id: call.terminalId,
              exit_code: exitCode,
              signal: call.signal ?? null,
            },
          };
    this.emit({
      sessionId: this.options.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: call.acpId,
        status,
        ...(options.content === undefined || options.content.length === 0 ? {} : { content: options.content }),
        ...(options.rawOutput === undefined ? {} : { rawOutput: options.rawOutput }),
        ...(Object.keys(meta).length === 0 ? {} : { _meta: meta }),
      },
    });
    call.finished = true;
    this.clear(call);
    this.calls.delete(call.acpId);
    if (this.byEngineId.get(call.engineId) === call) this.byEngineId.delete(call.engineId);
    if (call.taskId !== undefined && this.byTask.get(call.taskId) === call) this.byTask.delete(call.taskId);
  }

  /**
   * Close calls of a turn that ended without a result event (interrupted or
   * detached). A client keeps a stale in-progress card — and may keep the
   * composer disabled — until every call reaches a terminal status.
   */
  settleTurn(turnId: number, status: 'completed' | 'failed'): void {
    for (const call of [...this.calls.values()]) {
      if (call.finished || call.turnId !== turnId) continue;
      // A detached command's card belongs to its task, not to the turn: the
      // task outlives the turn, so closing the card here would mark a still
      // running command completed (or failed) the moment its turn ended.
      if (call.taskId !== undefined) continue;
      this.finishCall(call, status);
    }
  }

  /** Drop timers for every in-flight call, e.g. when the session closes. */
  dispose(): void {
    this.disposed = true;
    for (const call of this.calls.values()) this.clear(call);
    this.calls.clear();
    this.byEngineId.clear();
    this.byTask.clear();
    this.announcedCounts.clear();
  }

  private clear(call: TrackedCall): void {
    if (call.argsTimer !== undefined) clearTimeout(call.argsTimer);
    if (call.terminalTimer !== undefined) clearTimeout(call.terminalTimer);
    this.endLiveOutput(call);
  }

  private armArgsFlush(call: TrackedCall): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      call.argsTimer = undefined;
      this.flushArgs(call);
    }, ARG_STALL_MS);
    timer.unref?.();
    return timer;
  }

  private flushArgs(call: TrackedCall): void {
    if (call.argsTimer !== undefined) {
      clearTimeout(call.argsTimer);
      call.argsTimer = undefined;
    }
    if (call.argsText.length === call.argsLengthAtFlush) return;
    call.argsLengthAtFlush = call.argsText.length;
    // The terminal owns the content of a command card; replacing it with the
    // streaming arguments would take the running output off the screen. Live
    // output owns it once it starts for the same reason (#5525).
    if (call.terminalId !== undefined || call.liveText.length > 0) return;
    this.emit({
      sessionId: this.options.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: call.acpId,
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: call.argsText } }],
      },
    });
  }

  private armTerminalFlush(call: TrackedCall): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      call.terminalTimer = undefined;
      this.flushTerminal(call);
    }, TERMINAL_FLUSH_MS);
    timer.unref?.();
    return timer;
  }

  private appendTerminal(call: TrackedCall, text: string): void {
    call.terminalBuffer += text;
    if (call.terminalBuffer.length >= TERMINAL_FLUSH_CHARS) {
      this.flushTerminal(call);
    } else {
      call.terminalTimer ??= this.armTerminalFlush(call);
    }
  }

  private appendOutputTail(call: TrackedCall, text: string): void {
    const combined = call.outputTail + text;
    call.outputTail =
      combined.length > TASK_OUTPUT_WINDOW_CHARS
        ? combined.slice(-TASK_OUTPUT_WINDOW_CHARS)
        : combined;
  }

  private flushTerminal(call: TrackedCall): void {
    if (call.terminalTimer !== undefined) {
      clearTimeout(call.terminalTimer);
      call.terminalTimer = undefined;
    }
    if (call.terminalBuffer.length === 0 || call.terminalId === undefined) return;
    const data = call.terminalBuffer;
    call.terminalBuffer = '';
    this.emit({
      sessionId: this.options.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: call.acpId,
        _meta:
          this.options.terminalOutputDelta === true
            ? { terminal_output_delta: { terminal_id: call.terminalId, data } }
            : { terminal_output: { terminal_id: call.terminalId, data } },
      },
    });
  }

  /**
   * A card without a display terminal streams what its tool prints while the
   * tool runs (#5525). The text is what the editor shows in place of the
   * arguments once output starts; it is bounded to the latest
   * {@link LIVE_OUTPUT_MAX_CHARS} and pushed at most once per
   * {@link LIVE_OUTPUT_FLUSH_MS} per call.
   */
  private appendLiveOutput(call: TrackedCall, output: { readonly offset: number; readonly text: string }): void {
    if (output.text.length === 0 || output.offset !== call.liveNextOffset) return;
    call.liveNextOffset += Buffer.byteLength(output.text);
    const combined = call.liveText + output.text;
    call.liveTruncated ||= combined.length > LIVE_OUTPUT_MAX_CHARS;
    call.liveText =
      combined.length > LIVE_OUTPUT_MAX_CHARS
        ? trimLeadingSurrogate(combined.slice(-LIVE_OUTPUT_MAX_CHARS))
        : combined;
    call.liveUnsent = true;
    // The first chunk goes out at once: a card that waits 250 ms for its first
    // line looks stalled, and the interval only exists to bound the rate.
    if (call.liveTimer === undefined) this.flushLiveOutput(call);
  }

  private flushLiveOutput(call: TrackedCall): void {
    if (call.liveTimer !== undefined) {
      clearTimeout(call.liveTimer);
      call.liveTimer = undefined;
    }
    if (!call.liveUnsent || call.liveText.length === 0) return;
    call.liveUnsent = false;
    const text = call.liveTruncated ? `${LIVE_OUTPUT_TRUNCATED_MARKER}${call.liveText}` : call.liveText;
    this.emit({
      sessionId: this.options.sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: call.acpId,
        content: [{ type: 'content', content: { type: 'text', text } }],
      },
    });
    const timer = setTimeout(() => {
      call.liveTimer = undefined;
      // Only a chunk that arrived meanwhile earns another update; an idle card
      // must not keep a timer alive for the rest of the turn.
      if (call.liveUnsent) this.flushLiveOutput(call);
    }, LIVE_OUTPUT_FLUSH_MS);
    timer.unref?.();
    call.liveTimer = timer;
  }

  private endLiveOutput(call: TrackedCall): void {
    if (call.liveTimer !== undefined) {
      clearTimeout(call.liveTimer);
      call.liveTimer = undefined;
    }
    call.liveUnsent = false;
  }

  private emit(notification: SessionNotification): void {
    this.options.emit(notification);
  }
}

function parseArgs(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** The longest suffix of `previous` that is a prefix of `next` (KMP). */
function suffixPrefixOverlap(previous: string, next: string): number {
  const limit = Math.min(previous.length, next.length);
  if (limit === 0) return 0;
  const pattern = next.slice(0, limit);
  const table = new Array<number>(pattern.length).fill(0);
  for (let index = 1; index < pattern.length; index += 1) {
    let matched = table[index - 1]!;
    while (matched > 0 && pattern[index] !== pattern[matched]) matched = table[matched - 1]!;
    if (pattern[index] === pattern[matched]) matched += 1;
    table[index] = matched;
  }
  let matched = 0;
  for (let index = 0; index < previous.length; index += 1) {
    while (matched > 0 && previous[index] !== pattern[matched]) matched = table[matched - 1]!;
    if (previous[index] === pattern[matched]) matched += 1;
    if (matched === pattern.length && index < previous.length - 1) matched = table[matched - 1]!;
  }
  return matched;
}

function commandOf(display: ToolInputDisplay | undefined, args: unknown): string | undefined {
  if (display?.kind === 'command') return display.command;
  if (typeof args === 'object' && args !== null) {
    const command = (args as Record<string, unknown>)['command'];
    if (typeof command === 'string' && command.length > 0) return command;
  }
  return undefined;
}

function commandCwd(display: ToolInputDisplay | undefined, fallback: string): string {
  if (display?.kind === 'command' && display.cwd !== undefined) return display.cwd;
  return fallback;
}
