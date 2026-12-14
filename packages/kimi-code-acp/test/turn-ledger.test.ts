import { describe, expect, it } from 'vitest';

import {
  planIdleStatus,
  planPromptEnd,
  planTurnEnd,
  turnOwnsRun,
  type RunFacts,
  type TurnEndFacts,
} from '../src/turn-ledger';

const run = (overrides: Partial<RunFacts> = {}): RunFacts => ({
  present: true,
  settled: false,
  adopted: false,
  goal: false,
  skippedTurn: false,
  ownTurnSeen: false,
  promptId: 'prompt_1',
  ...overrides,
});

const turn = (overrides: Partial<TurnEndFacts> = {}): TurnEndFacts => ({
  turnId: 3,
  reason: 'completed',
  promptId: 'prompt_1',
  originKind: 'user',
  cancelled: false,
  holdForTaskResults: true,
  awaitsResultTurn: false,
  hasQueuedRun: false,
  runTurnGraceMs: 5_000,
  ...overrides,
});

describe('turnOwnsRun', () => {
  it('accepts a user prompt, with or without ids', () => {
    expect(turnOwnsRun('prompt_1', 'user', 'prompt_1')).toBe(true);
    expect(turnOwnsRun(undefined, undefined, undefined)).toBe(true);
  });

  it('rejects an engine-started turn', () => {
    expect(turnOwnsRun('task:1', 'schedule', 'prompt_1')).toBe(false);
    expect(turnOwnsRun(undefined, 'goal_continuation', 'prompt_1')).toBe(false);
  });

  it('rejects another prompt\'s turn', () => {
    expect(turnOwnsRun('prompt_2', 'user', 'prompt_1')).toBe(false);
  });

  it('trusts the origin when only one side has an id', () => {
    expect(turnOwnsRun('prompt_1', 'user', undefined)).toBe(true);
  });
});

describe('planTurnEnd', () => {
  const cases: Array<[string, RunFacts, TurnEndFacts, string]> = [
    ['no run', run({ present: false }), turn(), 'unowned'],
    ['a settled run', run({ settled: true }), turn(), 'unowned'],
    ['an adopted turn', run({ adopted: true }), turn(), 'settle-adopted'],
    ['the turn already running at submission', run({ skippedTurn: true }), turn(), 'skip-turn'],
    ['the run\'s own turn', run(), turn(), 'settle'],
    ['a goal between turns', run({ goal: true }), turn(), 'goal-hold'],
    ['a cancelled goal', run({ goal: true }), turn({ cancelled: true }), 'settle'],
    ['v1 with a result turn due', run(), turn({ awaitsResultTurn: true }), 'task-hold'],
    ['a queued prompt is next', run(), turn({ awaitsResultTurn: true, hasQueuedRun: true }), 'settle'],
    ['v2 with a result turn due', run(), turn({ awaitsResultTurn: true, holdForTaskResults: false }), 'settle'],
    ['a cancelled turn with work due', run(), turn({ awaitsResultTurn: true, cancelled: true }), 'settle'],
    [
      'an engine turn in front of a new run (v1)',
      run({ ownTurnSeen: false }),
      turn({ promptId: 'task:1', originKind: 'task' }),
      'wait-own-turn',
    ],
    [
      'a second engine turn after the run\'s own (v1)',
      run({ ownTurnSeen: true }),
      turn({ promptId: 'task:1', originKind: 'task' }),
      'settle',
    ],
    [
      'an engine turn in front of a new run (v2)',
      run(),
      turn({ promptId: 'task:1', originKind: 'task', holdForTaskResults: false }),
      'settle',
    ],
    [
      'another prompt\'s turn (v1)',
      run(),
      turn({ promptId: 'prompt_2' }),
      'wait-own-turn',
    ],
  ];

  it.each(cases)('%s → %s', (_name, runFacts, turnFacts, expected) => {
    expect(planTurnEnd(runFacts, turnFacts).kind).toBe(expected);
  });

  it('carries the run-turn grace into the wait', () => {
    const plan = planTurnEnd(run(), turn({ promptId: 'prompt_2', runTurnGraceMs: 1_234 }));
    expect(plan).toEqual({ kind: 'wait-own-turn', graceMs: 1_234 });
  });
});

describe('planPromptEnd', () => {
  it('holds a v1 run for the result turn the engine still owes', () => {
    expect(planPromptEnd({ cancelled: false, holdForTaskResults: true, awaitsResultTurn: true })).toBe('task-hold');
  });

  it('settles a cancelled prompt, a v2 prompt, or a prompt with nothing due', () => {
    expect(planPromptEnd({ cancelled: true, holdForTaskResults: true, awaitsResultTurn: true })).toBe('settle');
    expect(planPromptEnd({ cancelled: false, holdForTaskResults: false, awaitsResultTurn: true })).toBe('settle');
    expect(planPromptEnd({ cancelled: false, holdForTaskResults: true, awaitsResultTurn: false })).toBe('settle');
  });
});

describe('planIdleStatus', () => {
  it('settles a run with nothing left to wait for', () => {
    expect(planIdleStatus({ present: true, settled: false, goal: false, awaitsResultTurn: false, held: false })).toBe('settle');
  });

  it('leaves a goal, held or busy run alone', () => {
    expect(planIdleStatus({ present: true, settled: false, goal: true, awaitsResultTurn: false, held: false })).toBe('none');
    expect(planIdleStatus({ present: true, settled: false, goal: false, awaitsResultTurn: true, held: false })).toBe('none');
    expect(planIdleStatus({ present: true, settled: false, goal: false, awaitsResultTurn: false, held: true })).toBe('none');
    expect(planIdleStatus({ present: false, settled: false, goal: false, awaitsResultTurn: false, held: false })).toBe('none');
    expect(planIdleStatus({ present: true, settled: true, goal: false, awaitsResultTurn: false, held: false })).toBe('none');
  });
});
