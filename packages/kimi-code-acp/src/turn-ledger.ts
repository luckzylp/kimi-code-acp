/**
 * Turn ownership decisions (ADR 0001, Decision 2).
 *
 * The bridge used to answer "what happens to the run when this turn ends?"
 * with four overlapping holds — `deferred`, `goalHold`, `pendingTaskNotices`
 * and `taskEndedSinceTurn` — each mutated from a different branch. This module
 * is that answer as a pure function: facts in, one plan out, no I/O and no SDK
 * types, so every arrangement is a table row in `test/turn-ledger.test.ts`.
 *
 * The bridge keeps the facts (and the engine keeps the truth); it only applies
 * the plan.
 */

/** Origin kinds that mean the user prompted the turn. */
export const USER_PROMPT_ORIGINS: ReadonlySet<string> = new Set([
  'user',
  'skill_activation',
  'plugin_command',
]);

/** What the run itself says about this turn. */
export interface RunFacts {
  readonly present: boolean;
  readonly settled: boolean;
  /** A turn the adapter adopted; it answers nobody and ends with its turn. */
  readonly adopted: boolean;
  /** A goal run: it outlives its turns and settles when the goal stops. */
  readonly goal: boolean;
  /** This is the turn that was already running when the run's prompt was submitted. */
  readonly skippedTurn: boolean;
  /** A turn of this run's own prompt has already run. */
  readonly ownTurnSeen: boolean;
  readonly promptId?: string | undefined;
}

/** What the ending turn and the session owe. */
export interface TurnEndFacts {
  readonly turnId: number;
  readonly reason: string;
  readonly promptId?: string | undefined;
  readonly originKind?: string | undefined;
  /** The run was cancelled (the user's stop, or a turn the cancel answered). */
  readonly cancelled: boolean;
  /** v1 keeps a prompt open for a turn the client still expects. */
  readonly holdForTaskResults: boolean;
  /** A task, subagent, child turn or compaction still owes a turn. */
  readonly awaitsResultTurn: boolean;
  readonly hasQueuedRun: boolean;
  readonly runTurnGraceMs: number;
}

export type TurnEndPlan =
  | { readonly kind: 'unowned' }
  | { readonly kind: 'settle-adopted' }
  | { readonly kind: 'skip-turn' }
  | { readonly kind: 'wait-own-turn'; readonly graceMs: number }
  | { readonly kind: 'goal-hold' }
  | { readonly kind: 'task-hold' }
  | { readonly kind: 'settle' };

/**
 * Whether the ending turn belongs to this run's own prompt.
 *
 * A turn the engine started for work of its own (a killed task's notification,
 * a schedule) or for a different prompt can end in front of the prompt the
 * client just submitted: the prompt waits in the engine's queue, and this end
 * must not answer it.
 */
export function turnOwnsRun(
  promptId: string | undefined,
  originKind: string | undefined,
  runPromptId: string | undefined,
): boolean {
  const engineStarted = originKind !== undefined && !USER_PROMPT_ORIGINS.has(originKind);
  const otherPrompt = promptId !== undefined && runPromptId !== undefined && promptId !== runPromptId;
  return !engineStarted && !otherPrompt;
}

/**
 * What the run does when a turn ends. The order is the contract:
 *
 * 1. no live run        → nobody to answer;
 * 2. adopted run        → it ends with its turn;
 * 3. skipped turn       → the turn that was already running; the run's own is next;
 * 4. the run's own turn → continue to the goal/task holds;
 *    another prompt's   → v1 waits for the run's own turn;
 * 5. goal run           → hold until the goal stops (a cancel still settles);
 * 6. v1 + work due      → hold for the result turn, unless a queued prompt is next;
 * 7. otherwise          → settle.
 */
export function planTurnEnd(run: RunFacts, turn: TurnEndFacts): TurnEndPlan {
  if (!run.present || run.settled) return { kind: 'unowned' };
  if (run.adopted) return { kind: 'settle-adopted' };
  if (run.skippedTurn) return { kind: 'skip-turn' };
  const owns = turnOwnsRun(turn.promptId, turn.originKind, run.promptId);
  if (!owns && !run.ownTurnSeen && turn.holdForTaskResults) {
    return { kind: 'wait-own-turn', graceMs: turn.runTurnGraceMs };
  }
  if (run.goal && !turn.cancelled) return { kind: 'goal-hold' };
  if (turn.holdForTaskResults && !turn.cancelled && turn.awaitsResultTurn && !turn.hasQueuedRun) {
    return { kind: 'task-hold' };
  }
  return { kind: 'settle' };
}

export type PromptEndPlan = 'settle' | 'task-hold';

/**
 * What a `prompt.completed` event does. It reports the prompt rather than a
 * turn end, so ownership is already settled; only a v1 result turn still owed
 * keeps the run open.
 */
export function planPromptEnd(facts: {
  readonly cancelled: boolean;
  readonly holdForTaskResults: boolean;
  readonly awaitsResultTurn: boolean;
}): PromptEndPlan {
  if (!facts.cancelled && facts.holdForTaskResults && facts.awaitsResultTurn) return 'task-hold';
  return 'settle';
}

/**
 * What an idle status means for the run. A goal run is idle between its turns;
 * any other run with no work due is over. A run already held (a deferred task
 * result, a goal) is left to its hold.
 */
export function planIdleStatus(facts: {
  readonly present: boolean;
  readonly settled: boolean;
  readonly goal: boolean;
  readonly awaitsResultTurn: boolean;
  readonly held: boolean;
}): 'settle' | 'none' {
  if (!facts.present || facts.settled || facts.goal) return 'none';
  if (facts.awaitsResultTurn || facts.held) return 'none';
  return 'settle';
}
