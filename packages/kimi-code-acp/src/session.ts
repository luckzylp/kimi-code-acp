/**
 * One ACP session bound to one engine session (ADR 0001, Decisions 2 and 4).
 *
 * The unit of work is a **run**: one `session/prompt`. Engine 2.9 runs a prompt
 * as one turn (model steps and tool calls are steps inside it), so the run ends
 * when that turn ends; only a goal run outlives its turns. A command the turn
 * moved to the background keeps running and reports later in a turn of its
 * own — a turn no request asked for. The adapter **adopts** such a turn as a
 * run of its own: a v1 client learns that work is happening only from the
 * `session/prompt` it is waiting on, so an unowned turn would stream into an
 * idle composer and a Stop pressed then would have nothing to cancel. The
 * adopted run makes `isBusy()` true, routes a prompt sent meanwhile into the
 * steer queue, and settles from its own `turn.ended` like any run; it answers
 * no request, and is introduced by one note that says what set the agent off.
 *
 * Every update goes through one ordered outbox; a run's response is only
 * answered after the outbox has drained, so the client never sees the answer
 * before the text and tool cards that produced it.
 */
import { randomUUID } from 'node:crypto';

import type {
  AvailableCommand,
  SessionNotification,
  StopReason,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable';
import { parseDaemonFileUrl, parseImageDataUrl } from '@moonshot-ai/kimi-code-sdk';
import type { Event, PromptPart, Session as KimiSession } from '@moonshot-ai/kimi-code-sdk';

import {
  compactionUpdate,
  structuredNotice,
  goalCard,
  goalChange,
  goalCleared,
  notice,
  planNotification,
  retryDescription,
  type TodoLike,
  subagentAnnouncement,
  subagentCard,
  subagentSessionId,
  subagentUpdate,
  type GoalSnapshotLike,
  type SubagentSpawnedLike,
} from './activity';
import { TextCoalescer } from './coalesce';
import { modeOf, type AcpModeId } from './config-options';
import { describeEngineTurn } from './engine-turn';
import { log } from './log';
import { Outbox } from './outbox';
import { airMeta } from './air-extension';
import {
  cursorUpdate,
  liveCursorUpdate,
  messageIdOfCursor,
  sessionRewound,
  type CursorEntity,
} from './rewind';
import type { AcpImage } from './content';
import { acpToolCallId, TASK_OUTPUT_WINDOW_CHARS, ToolCalls } from './tool-calls';
import { answerForTurnEnd, type TurnAnswer, type TurnEndError } from './turn-end';
import { planIdleStatus, planPromptEnd, planTurnEnd, turnOwnsRun } from './turn-ledger';

interface Run {
  readonly resolve: (reason: StopReason) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
  /** The engine's id for the prompt this run owns: how a turn is told apart from an orphan. */
  promptId?: string;
  /** Settled by a cancel that had no turn to end: its turn may still come. */
  cancelled?: boolean;
  /**
   * A Stop the user pressed while this run owned a live turn. The engine tears
   * the request down and can report that teardown as `failed`; the answer must
   * still read as `cancelled`, not as an error the user did not cause (#5357).
   */
  cancelRequested?: boolean;
  /** A goal run: its turns end, the goal keeps going, so the run outlives them. */
  goal?: boolean;
  /** Report the first completed turn's assistant text, once, for titling. */
  onFirstTurnText?: ((text: string) => void) | undefined;
  /** Whether that first-turn text has already been reported. */
  firstTurnTextReported?: boolean;
  /** The turn that was already running when this run's prompt was submitted. */
  skipTurnId?: number;
  /** Whether a turn of this run's own prompt has started (its prompts can queue behind engine turns). */
  ownTurnSeen?: boolean;
  /**
   * An engine-started turn with no request, adopted so the client sees a live
   * run; its settlement answers nobody.
   */
  adopted?: boolean;
}

/** A goal run between its turns: it settles when the goal stops. */
interface GoalHold {
  readonly run: Run;
  readonly answer: TurnAnswer;
}

/** A v1 run waiting for the turn that reports a background task's result. */
interface TaskHold {
  readonly run: Run;
  readonly answer: TurnAnswer;
  /** Overrides the grace that `settleWhenTasksDone` would pick. */
  readonly graceMs?: number;
}

/**
 * A `/compact` prompt waiting for the engine's compaction to finish. The
 * prompt is answered only at `compaction.completed|cancelled|blocked`, so a v1
 * client keeps showing Stop instead of going idle when compaction starts.
 */
interface CompactionWait {
  readonly promise: Promise<StopReason>;
  readonly resolve: (reason: StopReason) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
}

/**
 * How long a v1 run waits for the result turn after its last task ended. The
 * engine starts that turn as soon as the task ends; this only covers the
 * scheduling gap, so a dropped notification cannot suspend the prompt forever.
 */
const TASK_FOLLOW_UP_GRACE_MS = 1_000;

/**
 * How long a v1 run waits for the turn that consumes a task-completed
 * notification already queued by the engine. The notification is delivered at
 * the next turn boundary, which can be after the turn it arrived in; the
 * engine starts that turn as soon as the boundary is reached.
 */
const TASK_NOTICE_GRACE_MS = 30_000;

/**
 * How long a v1 run waits for its own turn after an engine-started turn (a
 * killed task's notification) ended in front of it. The engine runs the queued
 * prompt at the next boundary, so this only covers the scheduling gap.
 */
const RUN_TURN_GRACE_MS = 5_000;

/** How often a running background task's log is polled into its terminal card. */
const TASK_OUTPUT_POLL_MS = 250;

/** The `session.meta.updated` patch fields that tell a real title from a placeholder. */
interface TitlePatch {
  readonly isCustomTitle?: unknown;
  readonly lastPrompt?: unknown;
}

/**
 * Whether a `session.meta.updated` title is one the client should show.
 *
 * The engine titles a session that has none with its first prompt
 * (`lastPrompt` set, `isCustomTitle: false`) so the TUI's list is never empty.
 * That is a placeholder: publishing it names the thread after the user's first
 * message until the adapter's own title lands, and forever when the model
 * cannot summarize. Only a real title crosses — a custom one (the adapter's
 * rename, the user's `/title`) or a generated one.
 */
export function isPublishableTitle(patch: TitlePatch | undefined, title: string | undefined): boolean {
  if (title === undefined || title.trim().length === 0) return false;
  if (patch === undefined) return true;
  return patch.lastPrompt === undefined || patch.isCustomTitle === true;
}

/**
 * The title a client should show for a stored session summary, if any.
 *
 * The engine titles a session that has none with its first prompt, cut at
 * 200 characters (`titleFromPromptMetadataText`), and keeps that prompt as
 * `lastPrompt`. A live or restored session says so (`titleKind` is
 * `replaceable`); a listed one carries no kind, so the placeholder is
 * recognized by being exactly that cut — a generated title is never the whole
 * first 200 characters of the prompt, and a prefix match would misread short
 * prompts whose title starts with the same words.
 */
export function displayTitle(summary: {
  readonly title?: string | undefined;
  readonly titleKind?: string | undefined;
  readonly lastPrompt?: string | undefined;
} | undefined): string | undefined {
  const title = summary?.title;
  if (typeof title !== 'string' || title.trim().length === 0) return undefined;
  if (summary?.titleKind !== undefined) return summary.titleKind === 'replaceable' ? undefined : title;
  const prompt = summary?.lastPrompt;
  return typeof prompt === 'string' && title === prompt.slice(0, PLACEHOLDER_TITLE_CHARS) ? undefined : title;
}

/** The engine's `MAX_TITLE_LENGTH` for a prompt-derived title. */
const PLACEHOLDER_TITLE_CHARS = 200;

/**
 * How many cancelled prompt ids to keep waiting for. A cancelled prompt's turn
 * starts within moments of the cancel; keeping the last few is ample, and it
 * keeps a session that is cancelled over and over bounded.
 */
const MAX_CANCELLED_PROMPTS = 16;

/** The background-task facts this bridge reads (`background.task.*` payloads). */
interface BackgroundTaskInfoLike {
  readonly taskId?: unknown;
  readonly kind?: unknown;
  readonly parentToolCallId?: unknown;
  readonly status?: unknown;
  readonly exitCode?: unknown;
}

export interface SessionBridgeOptions {
  readonly sessionId: string;
  readonly session: KimiSession;
  /** `_meta.terminal_output` is rendered by this client. */
  readonly shadowTerminals: boolean;
  /** The client appends `_meta.terminal_output_delta` chunks itself. */
  readonly terminalOutputDelta?: boolean;
  /** The client renders a predicted next prompt (`session.promptSuggestions`). */
  readonly promptSuggestions?: boolean;
  /** The client accepts `cursor_update` and may rewind (`session.cursors`). */
  readonly cursors?: boolean;
  /** The client accepts `session_rewound` (`session.rewind`). */
  readonly rewind?: boolean;
  /** The client renders structured notices (`session.notices`). */
  readonly notices?: boolean;
  /** The client renders `compaction_update` (`session.compaction`). */
  readonly compaction?: boolean;
  /** The client is JetBrains AIR and takes the `jetbrains.air` payloads. */
  readonly air?: boolean;
  /** The client declared `subagents`: it gets `subagent_update` and child traffic. */
  readonly subagents?: boolean;
  /** The session's working directory, reported for a child that inherits it. */
  readonly cwd?: string;
  /**
   * v1 only: keep a run open while the engine still owes it a turn — a task
   * that already ended (its result turn is next), a queued task notice, a
   * child turn, a subagent or a compaction. A v1 client derives "generating"
   * from its pending prompt, so settling early would leave it idle (grey send,
   * no Stop) while that turn streams. A background task that is still running
   * is deliberately not part of the hold: it owes no turn until it ends, and a
   * watcher may never end. v2 clients get explicit `state_update`s and do not
   * need the hold; defaults to false and is enabled by the v1 session factory.
   */
  readonly holdForTaskResults?: boolean;
  /** Grace before a finished task's result turn is expected (tests shrink it). */
  readonly followUpGraceMs?: number;
  /** Grace for a task-completed notice the engine has not delivered (tests shrink it). */
  readonly taskNoticeGraceMs?: number;
  /** Grace before the turn a queued prompt gets is expected (tests shrink it). */
  readonly runTurnGraceMs?: number;
  /**
   * The engine reported a title the user set — including one set by another
   * client. It is final, so automatic title generation must stand down.
   */
  readonly onUserTitle?: (() => void) | undefined;
  /**
   * A turn finished. The connection uses it to refresh the account's quota: a
   * model call is what consumes it, so this is when a snapshot can have changed.
   */
  readonly onTurnEnded?: (() => void) | undefined;
  readonly send: (notification: SessionNotification) => Promise<void> | void;
}

export class SessionBridge {
  private readonly outbox: Outbox;
  private readonly assistant: TextCoalescer;
  private readonly thought: TextCoalescer;
  /** The mode the client last showed, so only a real move is published. */
  private publishedMode: AcpModeId | undefined;
  private readonly toolCalls: ToolCalls;
  private readonly unsubscribe: () => void;
  private run: Run | undefined;
  /** Runs for prompts steered behind the running turn, in submission order. */
  private readonly queuedRuns: Run[] = [];
  /** The last turn id the engine reported, for `predictNextPrompt`. */
  private lastTurnId: number | undefined;
  /** The latest step hit the model's output limit (`finishReason: 'truncated'`). */
  private turnTruncated = false;
  /** User message ids in order, for cursor announcements and rewind. */
  private readonly userMessageIds: string[] = [];
  /** The last entity the client holds, for anchoring live cursors. */
  private lastEntity: CursorEntity | undefined;
  /** Message ids of child agents' streams, by agent id (reset per child turn). */
  private readonly childMessageIds = new Map<string, string>();
  /** The compaction on screen, for `compaction_update` lifecycle pushes. */
  private compactionId: string | undefined;
  private disposed = false;
  private messageId: string | undefined;
  /** The goal currently on screen, so changes update its card instead of adding one. */
  private goalId: string | undefined;
  /** Whether a main-agent turn is running, i.e. the run has live work. */
  private turnActive = false;
  /** The turn currently running, so a late end of it cannot settle a newer run. */
  private activeTurnId: number | undefined;
  /**
   * What the running turn says about itself: the prompt id it names and why it
   * started. A prompt submitted while the engine still owes a turn is queued
   * behind that turn, so its end must not answer the new run.
   */
  private turnPromptId: string | undefined;
  private turnOriginKind: string | undefined;
  /** Prompt id announced before its `turn.started` arrives. */
  private pendingPromptId: string | undefined;
  /** Engine user-turn index of each user message, for `session/fork` at a cursor. */
  private readonly turnByMessageId = new Map<string, number>();
  /** A turn the cancel already answered and is being stopped: its output is dropped. */
  private cancelledTurnId: number | undefined;
  /** Assistant text of the turn in progress, for the first-turn title context. */
  private turnAssistantText = '';
  /** The last todo list sent as the session plan, so idle can close it out. */
  private lastPlan: TodoLike[] | undefined;
  /** Main-agent processes/subagents still running: cancel/close can stop them. */
  private readonly backgroundTasks = new Set<string>();
  /**
   * Callbacks waiting for a task's `background.task.terminated` event. The
   * engine's stop RPC can resolve before that event has been delivered, so a
   * prompt sent right after a cancel waits for it before being submitted.
   */
  private readonly taskTerminationWaiters = new Map<string, Array<() => void>>();
  /** Output polling timers for running background tasks, by task id. */
  private readonly taskOutputTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * The engine's last cancel request. A prompt sent right after a cancel must
   * wait for it: the engine's cancel is an RPC, and a prompt submitted before
   * it lands can be cancelled with the old work.
   */
  private cancelInFlight: Promise<void> | undefined;
  /** Child agents currently running; their work keeps the v1 run open. */
  private readonly activeSubagents = new Set<string>();
  /** Child agents with a live turn (swarm members may not emit subagent.*). */
  private readonly activeChildTurns = new Set<string>();
  /** A conversation compaction in progress. */
  private compacting = false;
  /** The `/compact` prompt awaiting that compaction, when one was requested. */
  private compactionWait: CompactionWait | undefined;
  /** Last usage snapshot sent, so an unchanged refresh is not repeated. */
  private lastUsage: { used: number; size: number } | undefined;
  /** Trailing coalescer for step/tool usage refreshes. */
  private usageTimer: ReturnType<typeof setTimeout> | undefined;
  private usageInFlight = false;
  private usageQueued = false;
  private usageForce = false;
  private usageUsed: number | undefined;
  /** Task-completed notifications queued by the engine, not yet in a turn. */
  private readonly pendingTaskNotices = new Set<string>();
  /**
   * A task ended since the current turn began. The engine starts the result
   * turn at the next boundary; the flag covers a task that ends in the same
   * tick as `turn.ended`, where the notice may not have been delivered yet.
   */
  private taskEndedSinceTurn = false;
  /** A goal run between its turns: it settles when the goal stops, not at a turn end. */
  private goalHold: GoalHold | undefined;
  /** A v1 run waiting for its background task's result turn. */
  private deferred: TaskHold | undefined;
  private deferredTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Prompt ids of runs cancelled before their turn ran. The engine cannot
   * cancel a prompt with no active turn and keeps going with a queued user
   * prompt after a cancel, so that turn still starts later — as an orphan,
   * since its run was already answered. Recognized by id, it is stopped then.
   */
  private readonly cancelledPrompts = new Set<string>();
  /** Callbacks run when the turn is cancelled, so open client requests can close. */
  private readonly cancelListeners = new Set<() => void>();
  /** Client dialogs (permission, question) that currently block a steer. */
  private userInputs = 0;
  /** Steers waiting for the open dialogs to settle. */
  private readonly userInputWaiters: Array<() => void> = [];

  constructor(private readonly options: SessionBridgeOptions) {
    this.outbox = new Outbox((notification) => options.send(notification as SessionNotification));
    this.assistant = new TextCoalescer((text) => this.emitText('agent_message_chunk', text));
    this.thought = new TextCoalescer((text) => this.emitText('agent_thought_chunk', text));
    this.toolCalls = new ToolCalls({
      sessionId: options.sessionId,
      cwd: () => options.session.workDir,
      shadowTerminals: options.shadowTerminals,
      terminalOutputDelta: options.terminalOutputDelta === true,
      emit: (notification) => {
        void this.outbox.push(notification);
      },
      readImage: (url) => readSessionImage(options.session, url),
    });
    this.unsubscribe = options.session.onEvent((event) => {
      this.handleEvent(event);
    });
  }

  get sessionId(): string {
    return this.options.sessionId;
  }

  /** Post one notification through the ordered outbox (used by `session/load` replay). */
  post(notification: SessionNotification): Promise<void> {
    // A client may close right after a response; late pushes are dropped rather
    // than surfacing "Session is closed" in the transcript.
    if (this.disposed) return Promise.resolve();
    return this.outbox.push(notification);
  }

  /**
   * True while work the session started is still live: a run, a background
   * task, a subagent or a child turn. `isBusy()` deliberately excludes a task
   * that owes no turn; a load must not close the engine session under it.
   */
  hasLiveWork(): boolean {
    return (
      this.isBusy() ||
      this.backgroundTasks.size > 0 ||
      this.activeSubagents.size > 0 ||
      this.activeChildTurns.size > 0
    );
  }

  /**
   * True while a run owns the session — a live `session/prompt`, an adopted
   * engine turn, or a held goal — or a steered prompt awaits its turn. A
   * prompt that arrives now is steered, never submitted concurrently.
   */
  isBusy(): boolean {
    return (
      this.turnActive ||
      (this.run !== undefined && !this.run.settled) ||
      this.queuedRuns.some((run) => !run.settled)
    );
  }

  /**
   * A prompt that arrives during a run. The engine queues it (`prompt.queued`),
   * ends the running turn at the step boundary and runs this message as the
   * next turn, so the returned promise settles with that follow-up turn's own
   * outcome — the same per-request settlement a queued `session/prompt` has in
   * claude-code-acp.
   */
  steerAsRun(
    input: string | readonly PromptPart[],
    options: {
      readonly onFirstTurnText?: (text: string) => void;
      readonly promptId?: string;
    } = {},
  ): Promise<StopReason> {
    return new Promise<StopReason>((resolve, reject) => {
      // Our own id (or the caller's), so this prompt's turn can be told from any other.
      const promptId = options.promptId ?? randomUUID();
      const run: Run = {
        resolve,
        reject,
        settled: false,
        promptId,
        ...(this.turnActive && this.activeTurnId !== undefined ? { skipTurnId: this.activeTurnId } : {}),
        ...(options.onFirstTurnText === undefined ? {} : { onFirstTurnText: options.onFirstTurnText }),
      };
      this.queuedRuns.push(run);
      // Keep submission synchronous when no dialog is open: the engine names
      // the prompt at the turn's first step, and the run must own its turn.
      if (this.userInputs === 0) {
        this.injectSteer(run, input, promptId);
        return;
      }
      void (async () => {
        await this.waitForUserInput();
        if (run.settled || this.disposed) return;
        this.injectSteer(run, input, promptId);
      })();
    });
  }

  /** Settle the run holding this session for a goal, if there is one. */
  private settleGoalRun(reason: StopReason): void {
    const run = this.run;
    if (run === undefined || run.goal !== true || run.settled) return;
    const answer = this.goalHold?.run === run ? this.goalHold.answer : { stopReason: reason };
    this.settleAnswer(run, answer);
  }

  /** A cancelled run's turn started after all: stop it, unless a live run owns the session. */
  private stopOrphanTurn(): void {
    if (this.run !== undefined && !this.run.settled) return;
    this.requestEngineCancel();
  }

  /**
   * Ask the engine to cancel and stop the session's background tasks,
   * serializing with a previous cancel still in flight. A prompt submitted
   * right after a cancel waits for the engine to finish stopping the old work:
   * submitting it earlier can make the engine run it as an empty turn ahead of
   * the killed task's notification.
   */
  private requestEngineCancel(): void {
    this.trackCancel([
      this.cancelEngine(),
      ...[...this.backgroundTasks].map((taskId) => this.stopTask(taskId)),
    ]);
  }

  private cancelEngine(): Promise<void> {
    return this.options.session.cancel().catch((error: unknown) => {
      log.warn('acp: cancel failed', { sessionId: this.sessionId, error: describe(error) });
    });
  }

  private trackCancel(works: readonly Promise<void>[]): void {
    const previous = this.cancelInFlight;
    const request = (previous ?? Promise.resolve()).then(async () => {
      await Promise.all(works);
    });
    const tracked = request.finally(() => {
      if (this.cancelInFlight === tracked) this.cancelInFlight = undefined;
    });
    this.cancelInFlight = tracked;
  }

  /** Whether a steered prompt is still waiting for its turn. */
  private hasQueuedRun(): boolean {
    return this.queuedRuns.some((run) => !run.settled);
  }

  /**
   * A goal run held between its turns steps aside for a steered prompt: the
   * engine runs that prompt as the next turn, and the turn must be its own.
   * The held run settles with the outcome of the turn it did have.
   */
  private yieldHoldToQueued(originKind: string | undefined): void {
    if (originKind !== undefined && originKind !== 'user') return;
    const hold = this.deferred ?? this.goalHold;
    if (hold === undefined || !this.hasQueuedRun()) return;
    if (hold === this.deferred) {
      this.deferred = undefined;
      this.cancelDeferredTimer();
    }
    this.settleAnswer(hold.run, hold.answer);
  }

  /**
   * Hand the session to the first steered prompt once no run owns it. A
   * steered run whose turn the engine already started (it names the prompt
   * id at `turn.started`, or this `turn.prompt` carries it) takes precedence
   * over one still waiting, so a turn never runs under the wrong request.
   */
  private promoteQueued(promptId?: string): void {
    if (this.run !== undefined && !this.run.settled) return;
    let next: Run | undefined;
    if (promptId === undefined) {
      next = this.queuedRuns.shift();
    } else {
      const index = this.queuedRuns.findIndex((run) => !run.settled && run.promptId === promptId);
      // A named turn that no queued run owns is not a steered prompt's turn
      // (an injected `_session/steering` message, say): leave the queue alone.
      if (index === -1) return;
      next = this.queuedRuns.splice(index, 1)[0];
    }
    if (next === undefined || next.settled) return;
    next.skipTurnId = undefined;
    this.run = next;
  }

  /** Send a queued run's prompt once it may be injected. */
  private injectSteer(
    run: Run,
    input: string | readonly PromptPart[],
    promptId: string,
  ): void {
    void this.options.session
      .steer(input as string | PromptPart[], { promptId })
      .catch((error: unknown) => {
        const index = this.queuedRuns.indexOf(run);
        if (index !== -1) this.queuedRuns.splice(index, 1);
        this.fail(run, error);
      });
  }

  /** Inject a message into the running turn (ACP `_session/steering`). */
  async steer(parts: readonly PromptPart[]): Promise<void> {
    if (this.userInputs > 0) await this.waitForUserInput();
    if (this.disposed) throw new Error('session is closed');
    await this.options.session.steer(parts as PromptPart[]);
  }

  /** Publish the session title/updatedAt (the ACP session index metadata). */
  async publishSessionInfo(title?: string, updatedAt?: string): Promise<void> {
    const info: Record<string, unknown> = {
      sessionUpdate: 'session_info_update',
      ...(title === undefined ? {} : { title }),
      updatedAt: updatedAt ?? new Date().toISOString(),
    };
    await this.post({ sessionId: this.options.sessionId, update: info } as never);
  }

  /** Publish the AIR goal payload (the client renders its goal panel from it). */
  async publishAirGoal(goal: unknown): Promise<void> {
    if (this.options.air !== true) return;
    await this.post({
      sessionId: this.options.sessionId,
      update: {
        sessionUpdate: 'session_info_update',
        _meta: airMeta({ goal }),
      },
    });
  }

  /** Record a user message and announce a rewind cursor for it. */
  /**
   * Record a user message the engine can undo to. Every anchor is recorded;
   * the cursor is announced only where the client holds an entity to anchor it
   * to (replayed messages anchor before themselves, live ones after the
   * previous entity — the first live prompt has neither and gets no cursor).
   */
  trackUserMessage(messageId: string, options: { anchor?: CursorEntity; announce: boolean }): void {
    if (messageId.length === 0 || this.userMessageIds.includes(messageId)) return;
    this.userMessageIds.push(messageId);
    // The first user message has no position before it, so it has no cursor (and
    // therefore no `fork` capability a client could not use).
    if (this.userMessageIds.length <= 1) return;
    if (!options.announce || this.options.cursors !== true || this.disposed) return;
    const canRewind = this.options.rewind === true;
    void this.post(
      options.anchor === undefined
        ? cursorUpdate(this.options.sessionId, messageId, canRewind)
        : liveCursorUpdate(this.options.sessionId, messageId, options.anchor, canRewind),
    );
  }

  /** The index of the user message a cursor lies before, if it names one. */
  rewindIndex(cursorId: string): number | undefined {
    const messageId = messageIdOfCursor(cursorId);
    if (messageId === undefined) return undefined;
    const index = this.userMessageIds.indexOf(messageId);
    return index === -1 ? undefined : index;
  }

  userMessageCount(): number {
    return this.userMessageIds.length;
  }

  /** Add persisted user-message → turn indexes read from a replay. */
  mergeTurnIndexes(turns: ReadonlyMap<string, number>): void {
    for (const [messageId, turnId] of turns) {
      if (!this.turnByMessageId.has(messageId)) this.turnByMessageId.set(messageId, turnId);
    }
  }

  /**
   * The `turnIndex` that forks the history before `cursorId`, or undefined
   * when the cursor names no forkable turn boundary. The engine retains turns
   * up to and including the index, so a cursor on turn N forks through N-1.
   */
  forkTurnIndex(cursorId: string): number | undefined {
    const messageId = messageIdOfCursor(cursorId);
    if (messageId === undefined) return undefined;
    const index = this.userMessageIds.indexOf(messageId);
    if (index <= 0) return undefined;
    const cursorTurn = this.turnByMessageId.get(messageId);
    const previousTurn = this.turnByMessageId.get(this.userMessageIds[index - 1]!);
    if (cursorTurn === undefined || previousTurn === undefined) return undefined;
    if (previousTurn >= cursorTurn) return undefined;
    return previousTurn;
  }

  /** Forget the messages from `index` on after they were undone. */
  truncateUserMessages(index: number): void {
    this.userMessageIds.length = Math.max(0, index);
  }

  /**
   * Tell the client its history was cut, for `session/rewind`.
   *
   * Only a client that declared `session.rewind` may receive it, and it has to
   * arrive before the response that reports the rewind: the update is what
   * makes the client drop the history, so a client that answers first would
   * hold entities the engine no longer has.
   */
  async publishRewind(cursorId: string): Promise<void> {
    if (this.options.rewind !== true) return;
    await this.post(sessionRewound(this.options.sessionId, cursorId));
    await this.flush();
  }

  /**
   * Wait until no run owns the session, at most `timeoutMs`. False on timeout.
   *
   * `session/rewind` must cancel a running turn and rewind after it stopped.
   * The predicate that decides "stopped" (`isBusy`) flips in several places —
   * a run settling, a turn ending, a queued run promoted or dropped, a goal
   * hold closing — so it is read here rather than kept as a waiter that every
   * one of those places would have to remember to release.
   */
  async waitUntilIdle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.isBusy()) {
      if (Date.now() >= deadline) return false;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 10);
      });
    }
    return true;
  }

  /** The goal whose card is currently on screen, if any. */
  currentGoalId(): string | undefined {
    return this.goalId;
  }

  /** Close a goal's card; used when the goal is cleared without a `goal.updated`. */
  async clearGoalCard(goalId: string, reason: string): Promise<void> {
    await this.post(goalCleared(this.options.sessionId, goalId, reason));
    if (this.goalId === goalId) this.goalId = undefined;
  }

  /** Report a system event: a structured notice when supported, else a message. */
  async notify(
    severity: 'info' | 'warning' | 'error',
    title: string,
    description?: string,
  ): Promise<void> {
    if (this.options.notices === true) {
      await this.post(structuredNotice(this.options.sessionId, severity, title, description));
      return;
    }
    await this.note(description === undefined ? title : `${title}: ${description}`);
  }

  /** Write a one-line system message into the transcript. */
  async note(text: string): Promise<void> {
    await this.post(notice(this.options.sessionId, text));
  }

  /** Resolve once every queued update has been written. */
  async flush(): Promise<void> {
    this.assistant.flushNow();
    this.thought.flushNow();
    await this.outbox.drain();
  }

  /** The card for a tool call awaiting approval, when it is one we already streamed. */
  pendingCall(toolCallId: string | undefined): ToolCallUpdate | undefined {
    return toolCallId === undefined ? undefined : this.toolCalls.pendingCall(toolCallId);
  }

  /**
   * The mode the client last saw for this session. A status change announces
   * itself only when it differs, so a session opened with Plan already on does
   * not push a redundant update (#5404).
   */
  primeMode(modeId: AcpModeId): void {
    this.publishedMode = modeId;
  }

  /** Tell the client its mode picker moved. */
  async publishMode(modeId: AcpModeId): Promise<void> {
    if (this.publishedMode === modeId) return;
    this.publishedMode = modeId;
    await this.post({
      sessionId: this.options.sessionId,
      update: { sessionUpdate: 'current_mode_update', currentModeId: modeId },
    });
  }

  /**
   * Plan mode is not only set by `session/set_mode`: the engine enters and
   * leaves it on its own — the user approves a reviewed plan, a restored
   * session comes back in Plan, a slash command changes the permission mode.
   * The picker follows the engine, not just our own writes (#5404).
   */
  private async syncMode(status?: { readonly planMode?: boolean; readonly permission?: string }): Promise<void> {
    if (typeof status?.planMode === 'boolean' && typeof status.permission === 'string') {
      await this.publishMode(modeOf({ planMode: status.planMode, permission: status.permission }));
      return;
    }
    const read = await this.options.session.getStatus().catch(() => undefined);
    if (read === undefined) return;
    await this.publishMode(modeOf(read));
  }

  /**
   * Submit one prompt and resolve when its run settles.
   *
   * The engine acknowledges the submission before the run is over, so the
   * response comes from the events below, not from `prompt()` itself.
   */
  prompt(
    input: string | readonly PromptPart[],
    skill?: { readonly name: string; readonly args?: string },
    options: {
      readonly goal?: boolean;
      readonly onFirstTurnText?: (text: string) => void;
      readonly promptId?: string;
    } = {},
  ): Promise<StopReason> {
    if (this.run !== undefined && !this.run.settled) {
      return Promise.reject(new Error('a run is already in progress in this session'));
    }
    return new Promise<StopReason>((resolve, reject) => {
      // Name the prompt ourselves: the SDK's prompt() returns void, so an id
      // assigned by the engine would never reach the run, and a prompt that
      // fails or is blocked before its turn starts could only be settled by
      // its `prompt.completed` event — which matches on that id.
      const promptId = options.promptId ?? randomUUID();
      const run: Run = {
        resolve,
        reject,
        settled: false,
        promptId,
        ...(options.goal === true ? { goal: true } : {}),
        ...(this.turnActive && this.activeTurnId !== undefined ? { skipTurnId: this.activeTurnId } : {}),
        ...(options.onFirstTurnText === undefined ? {} : { onFirstTurnText: options.onFirstTurnText }),
      };
      this.run = run;
      const submit = (): void => {
        const submission =
          skill === undefined
            ? this.options.session.prompt(input as string | PromptPart[], { promptId })
            : this.options.session.promptWithSkills(input as string | PromptPart[], [skill], { promptId });
        submission.then(
          (accepted) => {
            if (typeof accepted?.promptId === 'string') run.promptId = accepted.promptId;
          },
          (error: unknown) => {
            this.fail(run, error);
          },
        );
      };
      if (this.cancelInFlight === undefined) submit();
      else {
        void (async () => {
          while (this.cancelInFlight !== undefined && !run.settled && !this.disposed) {
            await this.cancelInFlight;
          }
          if (!run.settled && !this.disposed) submit();
        })();
      }
    });
  }

  /**
   * Start a compaction and resolve when the engine reports its outcome.
   *
   * `session.compact()` only launches the compaction in the background, so the
   * `/compact` prompt is held until the engine's lifecycle event arrives (or a
   * cancel settles it). This keeps the client's Stop control on screen for the
   * whole compaction instead of only for the moment the request was accepted.
   */
  compact(instruction?: string): Promise<StopReason> {
    if (this.disposed) return Promise.reject(new Error('session is closed'));
    // A second `/compact` while one is running joins the wait: the engine
    // treats the extra request as a no-op.
    if (this.compactionWait !== undefined) return this.compactionWait.promise;
    let resolve!: (reason: StopReason) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<StopReason>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.compactionWait = { promise, resolve, reject, settled: false };
    void this.options.session
      .compact(instruction === undefined || instruction.length === 0 ? {} : { instruction })
      .catch((error: unknown) =>
        this.finishCompactionWait(error instanceof Error ? error : new Error(String(error))),
      );
    return promise;
  }

  /**
   * Retire the `/compact` prompt exactly once, after the updates already queued
   * (the completion notice) have been written, so a client cannot see the
   * prompt answered before the compaction result.
   */
  private finishCompactionWait(outcome: StopReason | Error): void {
    const wait = this.compactionWait;
    if (wait === undefined || wait.settled) return;
    wait.settled = true;
    this.compactionWait = undefined;
    void this.outbox.drain().then(() => {
      if (outcome instanceof Error) wait.reject(outcome);
      else wait.resolve(outcome);
    });
  }

  /**
   * Push `usage_update` from the engine's live context counters.
   *
   * Reads are coalesced: one is in flight at a time, and a step/tool refresh
   * waits at most 250 ms. A forced refresh (turn end, compaction) bypasses the
   * throttle. An unchanged snapshot is skipped unless forced.
   */
  async emitUsage(options: { force?: boolean; used?: number } = {}): Promise<void> {
    if (this.disposed) return;
    if (options.force === true) this.cancelUsageTimer();
    if (this.usageInFlight) {
      this.usageQueued = true;
      this.usageForce ||= options.force === true;
      if (options.used !== undefined) this.usageUsed = options.used;
      return;
    }
    this.usageInFlight = true;
    try {
      let size: number;
      let used: number;
      try {
        const status = await this.options.session.getStatus();
        size = status.maxContextTokens;
        used = options.used ?? status.contextTokens;
      } catch (error) {
        if (options.used === undefined || this.lastUsage === undefined) {
          log.warn('acp: failed to push usage_update', {
            sessionId: this.sessionId,
            error: describe(error),
          });
          return;
        }
        // A compaction result can carry the post-compaction count even when the
        // status read races the engine's own bookkeeping.
        size = this.lastUsage.size;
        used = options.used;
      }
      if (size <= 0) return;
      if (!options.force && this.lastUsage?.used === used && this.lastUsage.size === size) {
        return;
      }
      this.lastUsage = { used, size };
      await this.post({
        sessionId: this.options.sessionId,
        update: {
          sessionUpdate: 'usage_update',
          used,
          size,
        },
      });
    } catch (error) {
      log.warn('acp: failed to push usage_update', { sessionId: this.sessionId, error: describe(error) });
    } finally {
      this.usageInFlight = false;
      if (this.usageQueued) {
        this.usageQueued = false;
        const force = this.usageForce;
        this.usageForce = false;
        const used = this.usageUsed;
        this.usageUsed = undefined;
        void this.emitUsage({ force, ...(used === undefined ? {} : { used }) });
      }
    }
  }

  /** Coalesce a usage refresh from a step or tool result. */
  private scheduleUsage(): void {
    if (this.disposed || this.usageTimer !== undefined) return;
    this.usageTimer = setTimeout(() => {
      this.usageTimer = undefined;
      void this.emitUsage();
    }, 250);
    this.usageTimer.unref?.();
  }

  private cancelUsageTimer(): void {
    if (this.usageTimer === undefined) return;
    clearTimeout(this.usageTimer);
    this.usageTimer = undefined;
  }

  /** Advertise the session's skills as slash commands. */
  async emitCommands(commands: readonly AvailableCommand[]): Promise<void> {
    if (this.disposed) return;
    try {
      await this.post({
        sessionId: this.options.sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [...commands],
        },
      });
    } catch (error) {
      log.warn('acp: failed to push available_commands_update', {
        sessionId: this.sessionId,
        error: describe(error),
      });
    }
  }

  /**
   * Register a callback for a cancelled turn or a disposed bridge. The question
   * handler uses it to cancel the elicitation still open on the client, so a
   * stopped turn does not leave a dialog behind (`$/cancel_request`).
   */
  onCancel(listener: () => void): () => void {
    this.cancelListeners.add(listener);
    return () => this.cancelListeners.delete(listener);
  }

  private notifyCancel(): void {
    for (const listener of this.cancelListeners) {
      try {
        listener();
      } catch {
        // A listener must never keep a cancel from stopping the run.
      }
    }
  }

  /**
   * Track a client dialog until `end` is called. Steering waits for it:
   * injecting a message while the user is answering would make the answer
   * arrive in a turn that has already moved on.
   */
  beginUserInput(): () => void {
    if (this.disposed) return () => undefined;
    this.userInputs += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.userInputs = Math.max(0, this.userInputs - 1);
      if (this.userInputs === 0) this.releaseUserInputWaiters();
    };
  }

  private releaseUserInputWaiters(): void {
    for (const release of this.userInputWaiters.splice(0)) release();
  }

  private async waitForUserInput(): Promise<void> {
    if (this.userInputs === 0) return;
    await new Promise<void>((resolve) => this.userInputWaiters.push(resolve));
  }

  /**
   * Ask the engine to stop the run. The turn's `cancelled` outcome settles it;
   * a goal held between turns settles here. Cancel also stops every background
   * task the session started, including one whose prompt already settled.
   */
  cancel(): void {
    this.notifyCancel();
    // A `/compact` waiting for its lifecycle event must stop the compaction
    // itself: `session.cancel()` cancels turns, not the background summarizer.
    const compactionWaiting = this.compactionWait !== undefined;
    const stopping = this.run;
    if (stopping !== undefined && !stopping.settled) stopping.cancelRequested = true;
    // A goal keeps relaunching continuations: cancel means stop it, not just
    // its current turn (ADR 0001, Decision 2, rule 8).
    if (this.run?.goal === true && !this.run.settled) {
      void this.options.session.pauseGoal().catch((error: unknown) => {
        log.warn('acp: failed to pause the goal', { sessionId: this.sessionId, error: describe(error) });
      });
    }
    this.requestEngineCancel();
    if (compactionWaiting) {
      void this.options.session.cancelCompaction().catch((error: unknown) => {
        log.warn('acp: compaction cancel failed', { sessionId: this.sessionId, error: describe(error) });
      });
    }
    this.pendingTaskNotices.clear();
    this.taskEndedSinceTurn = false;
    this.activeSubagents.clear();
    this.activeChildTurns.clear();
    this.compacting = false;
    this.finishCompactionWait('cancelled');
    const deferred = this.deferred;
    this.deferred = undefined;
    this.cancelDeferredTimer();
    if (deferred !== undefined && !deferred.run.settled) this.settleAnswer(deferred.run, { stopReason: 'cancelled' });
    const goalHold = this.goalHold;
    this.goalHold = undefined;
    if (goalHold !== undefined && !goalHold.run.settled) this.settleAnswer(goalHold.run, { stopReason: 'cancelled' });
    // A cancel every live turn answers itself (`turn.ended` cancelled). A run
    // with no turn behind it has no such event: one waiting for the steered
    // turn the engine just cancelled, or a prompt still being submitted. Left
    // alone it would hold its `session/prompt` open forever, so the client's
    // composer stays busy and the session looks stopped. Settle those here.
    const run = this.run;
    if (run !== undefined && !run.settled && !this.turnActive) {
      this.rememberCancelled(run);
      this.settle(run, 'cancelled');
    }
    for (const queued of this.queuedRuns.splice(0)) {
      if (queued.settled) continue;
      this.rememberCancelled(queued);
      this.settle(queued, 'cancelled');
    }
  }

  /** Remember a run the cancel answers without a turn, so that turn is stopped when it starts. */
  private rememberCancelled(run: Run): void {
    run.cancelled = true;
    if (run.promptId !== undefined) this.rememberCancelledPrompt(run.promptId);
  }

  /**
   * Keep a cancelled prompt id until its turn starts. The wait is short, so the
   * set is capped: a session cancelled over and over without its turns ever
   * starting must not grow it without bound.
   */
  private rememberCancelledPrompt(promptId: string): void {
    this.cancelledPrompts.add(promptId);
    while (this.cancelledPrompts.size > MAX_CANCELLED_PROMPTS) {
      const oldest = this.cancelledPrompts.values().next().value;
      if (oldest === undefined) return;
      this.cancelledPrompts.delete(oldest);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.notifyCancel();
    this.cancelListeners.clear();
    this.releaseUserInputWaiters();
    this.unsubscribe();
    this.toolCalls.dispose();
    this.assistant.flushNow();
    this.thought.flushNow();
    await this.outbox.drain();
    for (const taskId of this.backgroundTasks) this.stopTask(taskId);
    for (const taskId of [...this.taskOutputTimers.keys()]) this.stopTaskOutputPolling(taskId);
    this.backgroundTasks.clear();
    this.pendingTaskNotices.clear();
    this.taskEndedSinceTurn = false;
    this.activeSubagents.clear();
    this.activeChildTurns.clear();
    this.compacting = false;
    this.finishCompactionWait('cancelled');
    this.deferred = undefined;
    this.cancelDeferredTimer();
    this.cancelUsageTimer();
    this.goalHold = undefined;
    this.cancelledPrompts.clear();
    const run = this.run;
    if (run !== undefined && !run.settled) this.settle(run, 'cancelled');
    for (const queued of this.queuedRuns.splice(0)) {
      if (!queued.settled) this.settle(queued, 'cancelled');
    }
  }

  private handleEvent(event: Event): void {
    if (process.env['KIMI_ACP_EVENTS'] === '1') {
      // Turn ownership is the first thing a triage needs: which prompt a turn
      // belongs to, and why it ended. Only the ids, never the prompt text.
      const turn = event as {
        readonly turnId?: unknown;
        readonly promptId?: unknown;
        readonly origin?: { readonly kind?: unknown };
        readonly reason?: unknown;
      };
      log.info('acp: engine event', {
        type: event.type,
        agentId: (event as { agentId?: unknown }).agentId,
        ...(typeof turn.turnId === 'number' ? { turnId: turn.turnId } : {}),
        ...(typeof turn.promptId === 'string' ? { promptId: turn.promptId } : {}),
        ...(typeof turn.origin?.kind === 'string' ? { origin: turn.origin.kind } : {}),
        ...(typeof turn.reason === 'string' ? { reason: turn.reason } : {}),
      });
    }
    // The engine runs subagents in the same session: their lifecycle events
    // are session-level, their live traffic carries the child's agent id.
    if ((event.type as string).startsWith('subagent.')) {
      this.handleSubagentEvent(event);
      return;
    }
    // Background tasks outlive the tool call that started them, so they are
    // read before the child-agent routing drops non-text child events.
    if ((event.type as string).startsWith('background.task.')) {
      this.handleBackgroundTask(event);
      return;
    }
    const agentId = (event as { agentId?: unknown }).agentId;
    if (typeof agentId === 'string' && agentId !== 'main') {
      this.handleChildEvent(agentId, event);
      return;
    }
    // `turn.prompt` names the engine prompt that just started; the SDK's Event
    // union does not list it, but the engine emits it (and it carries the id a
    // cursor needs).
    if ((event.type as string) === 'turn.prompt') {
      const prompt = event as unknown as {
        readonly origin?: { readonly kind?: string; readonly trigger?: string };
        readonly trigger?: string;
        readonly promptId?: string;
      };
      // A turn the engine starts for a steered prompt belongs to that prompt's
      // run: a held goal steps aside for it, and the run is promoted here when
      // `turn.started` did not already name the prompt id.
      this.yieldHoldToQueued(prompt.origin?.kind);
      if (typeof prompt.promptId === 'string') {
        this.pendingPromptId = prompt.promptId;
        this.pendingTaskNotices.delete(prompt.promptId);
      }
      this.promoteQueued(prompt.promptId);
      // The same prompts the engine counts as undo anchors (its turnUndo.ts),
      // so a rewind drops exactly what the client was shown a cursor for.
      if (isUndoAnchor(prompt.origin, prompt.trigger)) {
        this.trackUserMessage(prompt.promptId ?? randomUUID(), {
          anchor: this.lastEntity,
          announce: this.lastEntity !== undefined,
        });
      }
      return;
    }
    switch (event.type) {
      case 'turn.started': {
        this.turnActive = true;
        this.activeTurnId = event.turnId;
        this.cancelledTurnId = undefined;
        const startedPromptId = (event as { readonly promptId?: unknown }).promptId;
        const announcedPromptId = this.pendingPromptId;
        if (announcedPromptId !== undefined) {
          // Only when this turn is the one that prompt announced; a turn with a
          // different prompt id makes the pending one a stale cancellation.
          if (typeof startedPromptId !== 'string' || startedPromptId === announcedPromptId) {
            this.turnByMessageId.set(announcedPromptId, event.turnId);
          }
          this.pendingPromptId = undefined;
        }
        if (typeof startedPromptId === 'string') {
          this.turnByMessageId.set(startedPromptId, event.turnId);
          this.pendingTaskNotices.delete(startedPromptId);
        }
        this.turnPromptId = typeof startedPromptId === 'string' ? startedPromptId : announcedPromptId;
        this.turnOriginKind = (event as { readonly origin?: { readonly kind?: unknown } }).origin?.kind as
          | string
          | undefined;
        this.taskEndedSinceTurn = false;
        this.turnAssistantText = '';
        this.turnTruncated = false;
        // A turn that started after a task ended owns the next stretch of work;
        // the grace timer must not settle the run behind its back.
        this.cancelDeferredTimer();
        // A turn the cancel already answered (its run was cancelled before the
        // turn started) is stopped here: the engine could not stop it at the
        // time, and it must not run as an orphan. The run named its prompt when
        // it was created, so the cancelled set identifies its turn.
        let cancelledTurn = false;
        if (this.run === undefined || this.run.settled) {
          const promptId = (event as { readonly promptId?: unknown }).promptId;
          if (typeof promptId === 'string' && this.cancelledPrompts.has(promptId)) {
            this.cancelledPrompts.delete(promptId);
            this.stopOrphanTurn();
            cancelledTurn = true;
            this.cancelledTurnId = event.turnId;
          }
        }
        this.messageId = undefined;
        if (!cancelledTurn && (this.run === undefined || this.run.settled)) {
          // A turn the engine names by one of our steered prompt ids is that
          // prompt's own turn: its run takes the session, as at `turn.prompt`.
          const startedId = (event as { readonly promptId?: unknown }).promptId;
          if (typeof startedId === 'string' && this.queuedRuns.some((run) => !run.settled && run.promptId === startedId)) {
            this.promoteQueued(startedId);
            return;
          }
          // Nobody prompted this turn: say what set the agent off (Decision 2, rule 2).
          // A turn inside a run is continuation bookkeeping and stays silent.
          const note = describeEngineTurn(event.origin, event.prompt);
          if (note !== undefined) {
            void this.outbox.push({
              sessionId: this.options.sessionId,
              update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: note } },
            });
          }
          // A v1 client (Zed) learns that work is happening only from the
          // `session/prompt` it is waiting on: an engine-started turn with no
          // owning request streams into an idle composer, and a Stop pressed
          // then has no request to cancel. Adopt the turn: it settles the way
          // a run does, from its own `turn.ended`, so the client stays in its
          // generating state for exactly as long as the agent works. A steered
          // prompt waiting for its turn is not adopted over: that prompt's run
          // is promoted at `turn.prompt`, and the engine's notification turn is
          // streamed as part of the wait.
          if (!this.hasQueuedRun()) this.adoptUnownedTurn(event);
        }
        return;
      }
      case 'assistant.delta': {
        // Deltas can outlive their turn: a cancel answers the prompt before the
        // engine has flushed the model stream, and those late chunks must not
        // reach the client after the `session/prompt` response (ACP-CANCEL-002).
        if (
          !this.turnActive ||
          this.cancelledTurnId === this.activeTurnId ||
          this.run === undefined ||
          this.run.settled
        ) {
          log.debug('acp: dropped assistant delta with no live run', { sessionId: this.sessionId });
          return;
        }
        // Bounded: a title only needs an excerpt of the first turn's answer.
        this.turnAssistantText = (this.turnAssistantText + event.delta).slice(0, 8_000);
        this.assistant.push(event.delta);
        return;
      }
      case 'thinking.delta': {
        if (
          !this.turnActive ||
          this.cancelledTurnId === this.activeTurnId ||
          this.run === undefined ||
          this.run.settled
        ) {
          log.debug('acp: dropped thinking delta with no live run', { sessionId: this.sessionId });
          return;
        }
        this.thought.push(event.delta);
        return;
      }
      case 'tool.call.started': {
        if (event.display?.kind === 'todo_list') this.publishPlan(event.display.items);
        this.toolCalls.started(event);
        this.lastEntity = { type: 'tool_call', toolCallId: acpToolCallId(event.turnId, event.toolCallId) };
        return;
      }
      case 'tool.call.delta': {
        this.toolCalls.delta(event);
        return;
      }
      case 'tool.updated': {
        // A timed-out command is detached before its background.task.started
        // may arrive. Record it now: the turn can end in the same tick, and
        // the v1 hold must not miss the task it is waiting for.
        const detachedTask = (event as { readonly detached?: unknown; readonly taskId?: unknown }).taskId;
        if ((event as { readonly detached?: unknown }).detached === true && typeof detachedTask === 'string') {
          this.backgroundTasks.add(detachedTask);
          this.cancelDeferredTimer();
          this.startTaskOutputPolling(detachedTask);
        }
        this.toolCalls.updated(event);
        return;
      }
      case 'tool.result': {
        this.toolCalls.result(event);
        this.scheduleUsage();
        return;
      }
      case 'agent.status.updated': {
        // Plan and permission mode can move without a `session/set_mode`; the
        // picker follows the engine (#5404). Only a status carrying mode data
        // is worth a status read.
        const status = event as unknown as { readonly planMode?: unknown; readonly permission?: unknown };
        if (typeof status.planMode !== 'boolean' && typeof status.permission !== 'string') return;
        void this.syncMode({
          ...(typeof status.planMode === 'boolean' ? { planMode: status.planMode } : {}),
          ...(typeof status.permission === 'string' ? { permission: status.permission } : {}),
        });
        return;
      }
      case 'turn.step.completed': {
        // A model step just grew the context; refresh at most every 250 ms.
        // Its finish reason is how a reply cut short by the output limit is
        // told from one the model chose to finish.
        const finishReason = (event as { readonly finishReason?: unknown }).finishReason;
        if (typeof finishReason === 'string') this.turnTruncated = finishReason === 'truncated';
        this.scheduleUsage();
        return;
      }
      case 'turn.step.retrying': {
        // The engine backs off and retries a failed model request (#5417).
        // Without a word about it the editor shows a turn that does nothing
        // for however long the backoff lasts; a notice says when the next
        // attempt comes and what failed.
        const run = this.run;
        if (run === undefined || run.settled) return;
        if (this.activeTurnId !== undefined && event.turnId !== this.activeTurnId) return;
        void this.notify(
          'warning',
          `Model request failed; retrying (attempt ${String(event.nextAttempt)})`,
          retryDescription(event),
        );
        return;
      }
      case 'turn.step.stream_reset': {
        // The engine retries a dropped model response and starts the text
        // over. ACP can only append to a message, so what a client already
        // has cannot be taken back; what is still buffered is dropped, so the
        // retried answer does not continue a fragment of the abandoned one.
        // A tool call whose arguments were still being streamed was cut off
        // mid-write: fail its card instead of leaving it running forever.
        this.toolCalls.settleTurn(event.turnId, 'failed');
        this.assistant.reset();
        this.thought.reset();
        return;
      }
      case 'turn.ended': {
        this.turnActive = false;
        const turnPromptId = this.turnPromptId;
        const turnOriginKind = this.turnOriginKind;
        this.turnPromptId = undefined;
        this.turnOriginKind = undefined;
        this.lastTurnId = event.turnId;
        this.toolCalls.settleTurn(
          event.turnId,
          event.reason === 'completed' ? 'completed' : 'failed',
        );
        this.assistant.flushNow();
        this.thought.flushNow();
        void this.emitUsage({ force: true });
        this.messageId = undefined;
        const run = this.run;
        const truncated = event.reason === 'completed' && this.turnTruncated;
        this.turnTruncated = false;
        const answer = answerForTurnEnd(
          event.reason,
          event.error as TurnEndError | undefined,
          run?.cancelRequested === true || run?.cancelled === true,
          truncated,
        );
        // Turn ownership is one decision (src/turn-ledger.ts): the bridge
        // supplies the facts and applies the plan, so four holds no longer
        // each guess at the same question from a different branch.
        const cancelled = 'stopReason' in answer && answer.stopReason === 'cancelled';
        const owns =
          run !== undefined &&
          !run.settled &&
          run.adopted !== true &&
          run.skipTurnId !== event.turnId &&
          turnOwnsRun(turnPromptId, turnOriginKind, run.promptId);
        const plan = planTurnEnd(
          {
            present: run !== undefined,
            settled: run?.settled === true,
            adopted: run?.adopted === true,
            goal: run?.goal === true,
            skippedTurn: run !== undefined && run.skipTurnId === event.turnId,
            ownTurnSeen: run?.ownTurnSeen === true,
            promptId: run?.promptId,
          },
          {
            turnId: event.turnId,
            reason: event.reason,
            promptId: turnPromptId,
            originKind: turnOriginKind,
            cancelled,
            holdForTaskResults: this.options.holdForTaskResults === true,
            awaitsResultTurn: this.awaitsResultTurn(),
            hasQueuedRun: this.hasQueuedRun(),
            runTurnGraceMs: this.options.runTurnGraceMs ?? RUN_TURN_GRACE_MS,
          },
        );
        // The run's own turn has now been seen, whichever hold it ends in.
        if (owns && run !== undefined) run.ownTurnSeen = true;
        // The first completed turn's answer is the only extra context the title
        // request gets; a later goal turn must not replace it.
        if (
          (plan.kind === 'settle' || plan.kind === 'goal-hold' || plan.kind === 'task-hold') &&
          run !== undefined &&
          event.reason === 'completed' &&
          run.firstTurnTextReported !== true
        ) {
          run.firstTurnTextReported = true;
          try {
            run.onFirstTurnText?.(this.turnAssistantText);
          } catch (error) {
            log.warn('acp: first-turn title context failed', {
              sessionId: this.sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        switch (plan.kind) {
          case 'settle-adopted': {
            this.turnAssistantText = '';
            // Nobody waits on an adopted run, so a failure has no request to
            // answer: it ends the generating state the turn was streaming into,
            // and the engine's own `error` event carries the reason.
            if (run !== undefined) {
              this.settleAnswer(run, 'stopReason' in answer ? answer : { stopReason: 'end_turn' });
            }
            this.promoteQueued();
            return;
          }
          case 'skip-turn': {
            if (run !== undefined) run.skipTurnId = undefined;
            this.turnAssistantText = '';
            log.info('acp: turn ended before the new run started', {
              sessionId: this.sessionId,
              turnId: event.turnId,
            });
            this.promoteQueued();
            return;
          }
          case 'wait-own-turn': {
            this.turnAssistantText = '';
            if (run !== undefined) {
              this.deferred = { run, answer: { stopReason: 'end_turn' }, graceMs: plan.graceMs };
            }
            log.info('acp: run waits for its own turn', {
              sessionId: this.sessionId,
              turnId: event.turnId,
              turnPromptId: turnPromptId ?? null,
              turnOrigin: turnOriginKind ?? null,
              runPromptId: run?.promptId ?? null,
            });
            this.settleWhenTasksDone();
            return;
          }
          case 'goal-hold': {
            if (run !== undefined) this.goalHold = { run, answer };
            this.turnAssistantText = '';
            return;
          }
          case 'task-hold': {
            if (run !== undefined) this.deferred = { run, answer };
            this.turnAssistantText = '';
            log.info('acp: run waits for background work', {
              sessionId: this.sessionId,
              turnId: event.turnId,
              tasks: [...this.backgroundTasks],
              subagents: [...this.activeSubagents],
              compacting: this.compacting,
              notices: [...this.pendingTaskNotices],
            });
            // The result turn may be a moment away; the timer only covers a
            // notification the engine never delivers.
            this.settleWhenTasksDone();
            return;
          }
          case 'unowned': {
            this.turnAssistantText = '';
            // A turn nobody prompted and nobody adopted (it started while a
            // cancelled prompt's id was still unknown, or adoption was refused).
            log.info('acp: turn without a run', {
              sessionId: this.sessionId,
              turnId: event.turnId,
              reason: event.reason,
            });
            this.promoteQueued();
            this.options.onTurnEnded?.();
            return;
          }
          case 'settle': {
            this.turnAssistantText = '';
            if (run === undefined) return;
            // Engine 2.9 runs a prompt as one turn (model steps and tool calls
            // are steps inside it), so the turn's end is the run's end — the
            // same settlement the upstream ACP server uses, unless a v1 hold
            // above keeps it open for the task's result turn. A failed turn
            // answers with the engine's error, not a silent `end_turn` (#5357).
            this.settleAnswer(run, answer);
            // The engine runs a steered message as the turn after this one.
            this.promoteQueued();
            this.options.onTurnEnded?.();
            return;
          }
        }
      }
      case 'prompt.submitted': {
        // Engine 2.10 forwards this event (2.9 dropped it): the engine has
        // accepted a prompt, which may still be queued behind a running turn
        // or be aborted before its turn starts. That is no rewind anchor — a
        // prompt without a turn leaves nothing for `undoHistory` to drop — and
        // recording its id here would suppress the cursor `turn.prompt`
        // announces for the same id when the turn that owns it begins.
        return;
      }
      case 'prompt.steered': {
        // The engine queued an engine-started message for the next turn. A
        // v1 run must stay open until that turn has delivered it, otherwise
        // the client goes idle between the task ending and its result turn.
        const ids = (event as { readonly promptIds?: unknown }).promptIds;
        if (Array.isArray(ids)) {
          for (const id of ids) {
            if (typeof id === 'string' && id.startsWith('task:')) this.pendingTaskNotices.add(id);
          }
        }
        return;
      }
      case 'prompt.completed': {
        // Some engine paths report the prompt itself instead of a turn end.
        const run = this.run;
        if (run === undefined || run.settled) return;
        // A background task's prompt.completed can arrive in the same tick as
        // a new user prompt; only the run that owns that prompt may settle.
        const promptId = (event as { readonly promptId?: unknown }).promptId;
        if (typeof promptId === 'string' && promptId !== run.promptId) {
          log.info('acp: prompt completion belongs to another run', {
            sessionId: this.sessionId,
            promptId,
            runPromptId: run.promptId ?? null,
          });
          return;
        }
        // This path reports the prompt instead of a turn end; the turn is
        // over, so a later steer must not see it as still running.
        this.turnActive = false;
        this.activeTurnId = undefined;
        const answer = answerForTurnEnd(event.reason ?? 'completed', undefined, run.cancelled === true);
        // A v1 run already deferred to a background task's result turn is not
        // answered by the prompt's own completion event; that event arrives
        // right after turn.ended.
        if (this.deferred?.run === run) return;
        if (
          planPromptEnd({
            cancelled: 'stopReason' in answer && answer.stopReason === 'cancelled',
            holdForTaskResults: this.options.holdForTaskResults === true,
            awaitsResultTurn: this.awaitsResultTurn(),
          }) === 'task-hold'
        ) {
          this.deferred = { run, answer };
          this.settleWhenTasksDone();
          return;
        }
        this.settleAnswer(run, answer);
        return;
      }
      case 'prompt.aborted': {
        const run = this.run;
        if (run === undefined || run.settled) return;
        const promptId = (event as { readonly promptId?: unknown }).promptId;
        if (typeof promptId === 'string' && promptId !== run.promptId) return;
        this.turnActive = false;
        this.activeTurnId = undefined;
        this.settle(run, 'cancelled');
        return;
      }
      case 'goal.updated': {
        const rawSnapshot = event.snapshot as GoalSnapshotLike | null | undefined;
        if (rawSnapshot === null || rawSnapshot === undefined) {
          this.settleGoalRun('end_turn');
          if (this.goalId !== undefined) {
            void this.outbox.push(goalCleared(this.options.sessionId, this.goalId, 'Goal cleared.'));
            this.goalId = undefined;
          }
          void this.publishAirGoal(null);
          return;
        }
        // A lifecycle change emitted from inside another event's dispatch is
        // built from the state before its own GoalUpdate applies: the change
        // carries the intended status, the snapshot still says `active`.
        const change = (event as {
          readonly change?: { readonly status?: GoalSnapshotLike['status']; readonly reason?: string };
        }).change;
        const status = change?.status ?? rawSnapshot.status;
        const terminalReason = change?.reason ?? rawSnapshot.terminalReason;
        const snapshot =
          status !== rawSnapshot.status || terminalReason !== rawSnapshot.terminalReason
            ? {
                ...rawSnapshot,
                status,
                ...(terminalReason === undefined ? {} : { terminalReason }),
              }
            : rawSnapshot;
        void this.publishAirGoal(snapshot);
        // The goal is no longer working: the run that was waiting for it is
        // done. `active` keeps waiting, and a continuation turn ends into the
        // hold like a background task does.
        if (snapshot.status !== 'active') this.settleGoalRun('end_turn');
        if (this.goalId === snapshot.goalId) {
          void this.outbox.push(goalChange(this.options.sessionId, snapshot));
        } else {
          void this.outbox.push(goalCard(this.options.sessionId, snapshot));
          this.goalId = snapshot.goalId;
        }
        return;
      }
      case 'compaction.started': {
        this.compacting = true;
        const instruction = event.instruction;
        if (this.options.compaction === true) {
          this.compactionId = randomUUID();
          void this.outbox.push(
            compactionUpdate(this.options.sessionId, this.compactionId, 'in_progress'),
          );
          return;
        }
        void this.outbox.push(
          notice(
            this.options.sessionId,
            instruction === undefined || instruction.length === 0
              ? 'Compacting conversation context…'
              : `Compacting conversation context with instruction: ${instruction}`,
          ),
        );
        return;
      }
      case 'compaction.completed': {
        this.compacting = false;
        this.settleWhenTasksDone();
        const result = event.result as
          | { readonly compactedCount?: number; readonly tokensBefore?: number; readonly tokensAfter?: number }
          | undefined;
        const lines = ['Compaction completed.'];
        if (typeof result?.compactedCount === 'number') lines.push(`- Messages compacted: ${String(result.compactedCount)}`);
        if (typeof result?.tokensBefore === 'number') lines.push(`- Tokens before: ${String(result.tokensBefore)}`);
        if (typeof result?.tokensAfter === 'number') lines.push(`- Tokens after: ${String(result.tokensAfter)}`);
        void this.emitUsage({ force: true });
        if (this.options.compaction === true && this.compactionId !== undefined) {
          void this.outbox.push(
            compactionUpdate(this.options.sessionId, this.compactionId, 'completed', lines.join('\n')),
          );
          this.finishCompactionWait('end_turn');
          return;
        }
        void this.outbox.push(notice(this.options.sessionId, lines.join('\n')));
        this.finishCompactionWait('end_turn');
        return;
      }
      case 'compaction.cancelled': {
        this.compacting = false;
        this.settleWhenTasksDone();
        if (this.options.compaction === true && this.compactionId !== undefined) {
          void this.outbox.push(
            compactionUpdate(this.options.sessionId, this.compactionId, 'cancelled'),
          );
          this.compactionId = undefined;
          this.finishCompactionWait('cancelled');
          return;
        }
        void this.outbox.push(notice(this.options.sessionId, 'Compaction cancelled.'));
        void this.emitUsage({ force: true });
        this.finishCompactionWait('cancelled');
        return;
      }
      case 'compaction.blocked': {
        this.compacting = false;
        this.settleWhenTasksDone();
        const blocked =
          'Compaction is blocked by the current turn; retry when the turn is idle.';
        if (this.options.compaction === true && this.compactionId !== undefined) {
          void this.outbox.push(
            compactionUpdate(this.options.sessionId, this.compactionId, 'failed', blocked),
          );
          this.compactionId = undefined;
          this.finishCompactionWait('end_turn');
          return;
        }
        void this.outbox.push(notice(this.options.sessionId, blocked));
        void this.emitUsage({ force: true });
        this.finishCompactionWait('end_turn');
        return;
      }
      case 'error': {
        // A failed request or provider error is otherwise invisible to the
        // client: the turn ends, but nothing says why.
        log.warn('acp: engine error', { sessionId: this.sessionId, code: event.code, message: event.message });
        void this.notify('error', `[kimi-code] ${event.message}`);
        return;
      }
      case 'warning': {
        void this.notify('warning', `[kimi-code] ${event.message}`);
        return;
      }
      case 'hook.result': {
        const hook = event as unknown as {
          readonly hookEvent?: string;
          readonly content?: string;
          readonly blocked?: boolean;
          readonly failed?: boolean;
        };
        if (hook.blocked !== true && hook.failed !== true) return;
        const title = `${hook.hookEvent ?? 'Hook'} hook ${hook.blocked === true ? 'blocked' : 'failed'}`;
        void this.notify('warning', title, hook.content ?? '');
        return;
      }
      case 'session.meta.updated': {
        const patch = (event as { readonly patch?: TitlePatch }).patch;
        const title = typeof event.title === 'string' ? event.title : undefined;
        // Only a user title freezes generation; the engine's own generated
        // title (isCustomTitle: false) may still be sanitized and renamed by
        // the adapter when it is the managed-path answer.
        if (patch?.isCustomTitle === true) this.options.onUserTitle?.();
        if (isPublishableTitle(patch, title)) void this.publishSessionInfo(title);
        return;
      }
      case 'event.session.status_changed': {
        const run = this.run;
        // A goal run is idle between its turns; only goal.updated or a cancel
        // may settle it. Other runs have no reason to outlive an idle status.
        if (
          event.status === 'idle' &&
          planIdleStatus({
            present: run !== undefined,
            settled: run?.settled === true,
            goal: run?.goal === true,
            awaitsResultTurn: this.awaitsResultTurn(),
            held: this.deferred !== undefined || this.goalHold !== undefined,
          }) === 'settle' &&
          run !== undefined
        ) {
          this.settle(run, 'end_turn');
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * Take ownership of a turn the engine started on its own (a finished
   * background task's result turn, a schedule), so that the client sees a
   * live run for it: `isBusy()` is true, a prompt sent meanwhile is steered,
   * and the adopted turn's end settles it like any run. The adopted run has
   * no request to answer; its `resolve` is a no-op.
   */
  private adoptUnownedTurn(event: { readonly turnId?: unknown; readonly promptId?: unknown }): void {
    const run: Run = {
      resolve: () => undefined,
      reject: () => undefined,
      settled: false,
      ...(typeof event.promptId === 'string' ? { promptId: event.promptId } : {}),
      adopted: true,
    };
    this.run = run;
  }

  /**
   * Drop the live run's goal hold, but keep the session-level background-task
   * set: those tasks outlive the prompt and remain cancellable.
   */
  private release(run: Run): void {
    if (this.run !== run) return;
    this.run = undefined;
    this.goalHold = undefined;
    this.deferred = undefined;
    this.cancelDeferredTimer();
    this.pendingTaskNotices.clear();
    this.taskEndedSinceTurn = false;
  }

  /**
   * Retire the run exactly once. The response waits for the outbox so the
   * client renders the turns' output before the prompt looks answered.
   */
  private settle(run: Run, reason: StopReason): void {
    this.settleAnswer(run, { stopReason: reason });
  }

  /**
   * Retire the run with its answer: a stop reason the editor shows, or the
   * engine's error for a turn that failed (#5357). A failure skips the next
   * prompt suggestion — a turn that died has no follow-up to propose — and the
   * plan stays open, since the turn did not finish its list.
   */
  private settleAnswer(run: Run, answer: TurnAnswer): void {
    if (run.settled) return;
    run.settled = true;
    this.release(run);
    const stopReason = 'stopReason' in answer ? answer.stopReason : undefined;
    if (stopReason === 'end_turn') this.finalizePlan();
    this.assistant.flushNow();
    this.thought.flushNow();
    void this.outbox.drain().then(() => {
      if ('error' in answer) {
        run.reject(answer.error);
        return;
      }
      run.resolve(answer.stopReason);
    });
    if ('stopReason' in answer) void this.suggestNextPrompt();
  }

  /**
   * A main-agent background task started or ended. These tasks outlive the
   * prompt that started them, so they are tracked for the session, not the run:
   * cancel and close must be able to stop a build that is still going.
   *
   * A start is not work the run waits for: it owes no turn until it ends, and
   * a watcher may never end. A hold that is already open (a task result turn is
   * due) is left alone — the turn that comes for it cancels the grace timer at
   * `turn.started`.
   */
  private handleBackgroundTask(event: Event): void {
    const agentId = (event as { readonly agentId?: unknown }).agentId;
    if (typeof agentId === 'string' && agentId !== 'main') return;
    const info = (event as { readonly info?: BackgroundTaskInfoLike }).info;
    if (info === undefined) return;
    const taskId = typeof info.taskId === 'string' ? info.taskId : undefined;
    if (taskId === undefined) return;
    if ((event.type as string) === 'background.task.started') {
      // Questions and other bookkeeping tasks are answered inside a live turn.
      if (info.kind !== 'process' && info.kind !== 'agent') return;
      this.backgroundTasks.add(taskId);
      // The tool update that detaches a command normally carries the task id;
      // this covers a task that started without one.
      if (typeof info.parentToolCallId === 'string') {
        this.toolCalls.bindTask(info.parentToolCallId, taskId);
      }
      if (info.kind === 'process') this.startTaskOutputPolling(taskId);
      return;
    }
    this.stopTaskOutputPolling(taskId);
    const finishCard = (output?: string): void => {
      if (output !== undefined) this.toolCalls.streamTaskOutput(taskId, output);
      // The task's real outcome is the detached card's outcome: a terminal the
      // tool's detach acknowledgment left open closes here, with the exit code
      // the command actually returned.
      this.toolCalls.finishTask(taskId, {
        ...(typeof info.status === 'string' ? { status: info.status } : {}),
        ...(typeof info.exitCode === 'number' ? { exitCode: info.exitCode } : {}),
      });
    };
    if (info.kind === 'process' && typeof this.options.session.getBackgroundTaskOutput === 'function') {
      // Read the task log once more before the terminal closes, so output
      // written after the last poll is not lost.
      void Promise.resolve(
        this.options.session.getBackgroundTaskOutput(taskId, { tail: TASK_OUTPUT_WINDOW_CHARS }),
      )
        .then((output) => {
          if (!this.disposed) finishCard(output);
        })
        .catch((error: unknown) => {
          log.warn('acp: failed to read background task output', {
            sessionId: this.sessionId,
            taskId,
            error: describe(error),
          });
          if (!this.disposed) finishCard();
        });
    } else {
      finishCard();
    }
    // Only a process or an agent task owes the session a result turn; a
    // question is answered inside the turn that asked it. Filtering here (and
    // not only at start) keeps a bookkeeping task from holding a v1 run open.
    if (info.kind !== 'process' && info.kind !== 'agent') return;
    this.backgroundTasks.delete(taskId);
    this.resolveTaskTermination(taskId);
    // The result turn starts at the next boundary, possibly in the same tick
    // as the turn end; remember it even if the notice arrives after.
    this.taskEndedSinceTurn = true;
    this.settleWhenTasksDone();
  }

  /** Wake callers waiting for a stopped task's termination event. */
  private resolveTaskTermination(taskId: string): void {
    const waiters = this.taskTerminationWaiters.get(taskId);
    if (waiters === undefined) return;
    this.taskTerminationWaiters.delete(taskId);
    for (const resolve of waiters) resolve();
  }

  /** Start polling a running task's log into its terminal card. */
  private startTaskOutputPolling(taskId: string): void {
    if (
      this.disposed ||
      this.taskOutputTimers.has(taskId) ||
      typeof this.options.session.getBackgroundTaskOutput !== 'function'
    ) {
      return;
    }
    const timer = setTimeout(() => {
      void this.pollTaskOutput(taskId);
    }, TASK_OUTPUT_POLL_MS);
    timer.unref?.();
    this.taskOutputTimers.set(taskId, timer);
  }

  private async pollTaskOutput(taskId: string): Promise<void> {
    this.taskOutputTimers.delete(taskId);
    if (this.disposed || !this.backgroundTasks.has(taskId)) return;
    try {
      const output = await this.options.session.getBackgroundTaskOutput(taskId, {
        tail: TASK_OUTPUT_WINDOW_CHARS,
      });
      if (!this.disposed) this.toolCalls.streamTaskOutput(taskId, output);
    } catch (error) {
      log.warn('acp: failed to poll background task output', {
        sessionId: this.sessionId,
        taskId,
        error: describe(error),
      });
    }
    if (!this.disposed && this.backgroundTasks.has(taskId)) this.startTaskOutputPolling(taskId);
  }

  /** Stop polling one task's log. */
  private stopTaskOutputPolling(taskId: string): void {
    const timer = this.taskOutputTimers.get(taskId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.taskOutputTimers.delete(taskId);
  }

  /** Publish a todo list as the session plan; an empty list clears it. */
  private publishPlan(items: readonly TodoLike[]): void {
    this.lastPlan = [...items];
    void this.outbox.push(planNotification(this.options.sessionId, items));
  }

  /**
   * A run is ending with no work left. An item still marked in_progress is
   * not actually in progress once the session is idle; closing it keeps the
   * client's plan from showing a spinner forever. Pending items stay pending.
   */
  private finalizePlan(): void {
    const plan = this.lastPlan;
    if (plan === undefined || !plan.some((item) => item.status === 'in_progress')) return;
    this.publishPlan(
      plan.map((item) => (item.status === 'in_progress' ? { ...item, status: 'done' } : item)),
    );
  }

  /**
   * Whether the engine still owes the session a turn: a task that already
   * ended (its result turn is next), a task-completed notice queued for the
   * next turn, a child agent's turn, a subagent, or a compaction.
   *
   * A background task that is merely *running* is deliberately not included.
   * Its result turn only exists once it ends, so there is nothing to wait for
   * yet — and a watcher (`run_in_background` with no timeout: a dev server, a
   * log tail) may never end. Holding the v1 prompt for it leaves Zed on
   * Generating with Stop for good, with no way back to the composer except a
   * cancel that kills the work. The task keeps streaming and its result turn
   * is adopted when it arrives, so the client only loses the red Stop while it
   * runs, never the output.
   */
  private awaitsResultTurn(): boolean {
    return (
      this.activeSubagents.size > 0 ||
      this.activeChildTurns.size > 0 ||
      this.compacting ||
      this.pendingTaskNotices.size > 0 ||
      this.taskEndedSinceTurn
    );
  }

  /** Some work ended: settle once the result turn is not coming. */
  private settleWhenTasksDone(): void {
    const hold = this.deferred;
    if (hold === undefined) return;
    if (hold.run.settled || this.run !== hold.run) {
      this.deferred = undefined;
      this.cancelDeferredTimer();
      return;
    }
    if (
      this.activeSubagents.size > 0 ||
      this.activeChildTurns.size > 0 ||
      this.compacting ||
      this.turnActive ||
      this.deferredTimer !== undefined
    ) {
      return;
    }
    const grace =
      hold.graceMs ??
      (this.pendingTaskNotices.size > 0 || this.taskEndedSinceTurn
        ? this.options.taskNoticeGraceMs ?? TASK_NOTICE_GRACE_MS
        : this.options.followUpGraceMs ?? TASK_FOLLOW_UP_GRACE_MS);
    this.deferredTimer = setTimeout(() => {
      this.deferredTimer = undefined;
      const pending = this.deferred;
      this.deferred = undefined;
      if (pending === undefined || pending.run.settled || this.run !== pending.run) return;
      // A turn that started meanwhile owns the end; `turn.ended` settles it.
      if (
        this.activeSubagents.size > 0 ||
        this.activeChildTurns.size > 0 ||
        this.compacting ||
        this.turnActive
      ) {
        return;
      }
      this.settleAnswer(pending.run, pending.answer);
      this.promoteQueued();
    }, grace);
    this.deferredTimer.unref?.();
  }

  private cancelDeferredTimer(): void {
    if (this.deferredTimer === undefined) return;
    clearTimeout(this.deferredTimer);
    this.deferredTimer = undefined;
  }

  /** Stop one task the session started. Detached work has no turn to cancel. */
  private async stopTask(taskId: string): Promise<void> {
    await this.options.session.stopBackgroundTask(taskId).catch((error: unknown) => {
      log.warn('acp: failed to stop a background task', {
        sessionId: this.sessionId,
        taskId,
        error: describe(error),
      });
    });
    // The stop RPC settles the handler, but the session learns that the task
    // ended from `background.task.terminated`; submitting a prompt before that
    // event lands lets the engine run it as an empty turn ahead of the task's
    // notification turn. Wait for the event, with a short cap so a dropped
    // notification cannot keep a cancel hanging.
    if (!this.backgroundTasks.has(taskId)) return;
    await new Promise<void>((resolve) => {
      const waiters = this.taskTerminationWaiters.get(taskId) ?? [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(done, 2_000);
      timer.unref?.();
      waiters.push(done);
      this.taskTerminationWaiters.set(taskId, waiters);
    });
  }

  /**
   * Ask the engine to predict the user's next prompt and publish it as ACP's
   * `prompt_suggestions_update`. Gated on the client capability: a prediction
   * costs one model request per turn.
   */
  private async suggestNextPrompt(): Promise<void> {
    if (this.options.promptSuggestions !== true || this.disposed) return;
    const expectedTurnId = this.lastTurnId;
    if (expectedTurnId === undefined) return;
    try {
      const text = await this.options.session.predictNextPrompt({
        predictionId: randomUUID(),
        expectedTurnId,
      });
      if (this.disposed) return;
      await this.post({
        sessionId: this.options.sessionId,
        update: {
          sessionUpdate: 'prompt_suggestions_update',
          suggestions: text === null ? [] : [{ prompt: [{ type: 'text', text }] }],
        },
      });
    } catch (error) {
      log.warn('acp: prompt prediction failed', {
        sessionId: this.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private fail(run: Run, error: unknown): void {
    if (run.settled) return;
    run.settled = true;
    this.release(run);
    this.assistant.flushNow();
    this.thought.flushNow();
    void this.outbox.drain().then(() => {
      run.reject(error);
    });
  }

  /**
   * A subagent lifecycle event: the parent's card always, and for a client
   * that declared `subagents` the ACP `subagent_update` on the parent session
   * (announce on spawn, state patches after).
   */
  private handleSubagentEvent(event: Event): void {
    const parentId = this.options.sessionId;
    const spawned = event as unknown as SubagentSpawnedLike;
    const subagentId = typeof spawned.subagentId === 'string' ? spawned.subagentId : '';
    if (subagentId.length === 0) return;
    const announce = this.options.subagents === true;
    switch (event.type) {
      case 'subagent.spawned': {
        this.activeSubagents.add(subagentId);
        void this.outbox.push(subagentCard(parentId, spawned));
        if (announce) {
          void this.outbox.push(
            subagentAnnouncement(parentId, subagentId, {
              title: spawned.subagentName,
              ...(spawned.description === undefined ? {} : { description: spawned.description }),
              ...(this.options.cwd === undefined ? {} : { cwd: this.options.cwd }),
              state: { state: 'running' },
            }),
          );
        }
        return;
      }
      case 'subagent.started': {
        this.activeSubagents.add(subagentId);
        void this.outbox.push(subagentUpdate(parentId, subagentId, 'in_progress', undefined));
        if (announce) {
          void this.outbox.push(subagentAnnouncement(parentId, subagentId, { state: { state: 'running' } }));
        }
        return;
      }
      case 'subagent.completed': {
        if (this.activeSubagents.delete(subagentId)) this.settleWhenTasksDone();
        const summary = event.resultSummary;
        void this.outbox.push(
          subagentUpdate(parentId, subagentId, 'completed', summary.length > 0 ? summary : 'Subagent finished.'),
        );
        if (announce) {
          void this.outbox.push(
            subagentAnnouncement(parentId, subagentId, { state: { state: 'idle', stopReason: 'end_turn' } }),
          );
        }
        return;
      }
      case 'subagent.failed': {
        if (this.activeSubagents.delete(subagentId)) this.settleWhenTasksDone();
        void this.outbox.push(subagentUpdate(parentId, subagentId, 'failed', event.error));
        if (announce) {
          void this.outbox.push(subagentAnnouncement(parentId, subagentId, { state: { state: 'idle' } }));
        }
        return;
      }
      case 'subagent.cancelled': {
        if (this.activeSubagents.delete(subagentId)) this.settleWhenTasksDone();
        void this.outbox.push(subagentUpdate(parentId, subagentId, 'failed', 'Subagent cancelled.'));
        if (announce) {
          void this.outbox.push(
            subagentAnnouncement(parentId, subagentId, { state: { state: 'idle', stopReason: 'cancelled' } }),
          );
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * A child agent's live event. It never touches the parent's run: a child's
   * `turn.ended` is not the parent's, and its text is not the parent's message.
   * For a client that declared `subagents`, text streams on the child's session.
   */
  private handleChildEvent(agentId: string, event: Event): void {
    if (event.type === 'turn.started') { this.activeChildTurns.add(agentId); }
    if (event.type === 'turn.ended') {
      this.activeChildTurns.delete(agentId);
      this.settleWhenTasksDone();
    }

    if (this.options.subagents !== true) return;
    const childSessionId = subagentSessionId(this.options.sessionId, agentId);
    const messageId = (() => {
      const existing = this.childMessageIds.get(agentId);
      if (existing !== undefined) return existing;
      const created = `${childSessionId}:${randomUUID()}`;
      this.childMessageIds.set(agentId, created);
      return created;
    })();
    if (event.type === 'turn.started') {
      this.childMessageIds.delete(agentId);
      return;
    }
    if (event.type === 'turn.ended' || (event.type as string) === 'turn.prompt') return;
    const text = (event as { delta?: unknown }).delta;
    if (typeof text !== 'string' || text.length === 0) return;
    const kind = event.type === 'assistant.delta' ? 'agent_message_chunk' : event.type === 'thinking.delta' ? 'agent_thought_chunk' : undefined;
    if (kind === undefined) return;
    void this.outbox.push({
      sessionId: childSessionId,
      update: { sessionUpdate: kind, content: { type: 'text', text }, messageId },
    } as SessionNotification);
  }

  private emitText(kind: 'agent_message_chunk' | 'agent_thought_chunk', text: string): void {
    this.messageId ??= randomUUID();
    if (kind === 'agent_message_chunk') {
      this.lastEntity = { type: 'agent_message', messageId: this.messageId };
    }
    void this.outbox.push({
      sessionId: this.options.sessionId,
      update: { sessionUpdate: kind, content: { type: 'text', text }, messageId: this.messageId },
    });
  }
}

/** Whether the engine counts a prompt as an undo anchor (`turnUndo.ts`). */
function isUndoAnchor(
  origin: { readonly kind?: string; readonly trigger?: string } | undefined,
  trigger: string | undefined,
): boolean {
  if (trigger === 'continue') return false;
  if (origin === undefined || origin.kind === 'user') return true;
  return (
    (origin.kind === 'skill_activation' || origin.kind === 'plugin_command') &&
    origin.trigger === 'user-slash'
  );
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve a media URL from the session's media store (or an inline data URL) for a card image block. */
async function readSessionImage(session: KimiSession, url: string): Promise<AcpImage | undefined> {
  const inline = parseImageDataUrl(url);
  if (inline !== null) return { mimeType: inline.mimeType, data: inline.base64 };
  const ref = parseDaemonFileUrl(url);
  if (ref === undefined) return undefined;
  try {
    const attachment = await session.readAttachment(ref.fileId);
    if (attachment === undefined) return undefined;
    return { mimeType: attachment.mimeType, data: Buffer.from(attachment.data).toString('base64') };
  } catch (error) {
    log.warn('acp: could not read an image attachment', {
      sessionId: session.id,
      error: describe(error),
    });
    return undefined;
  }
}
