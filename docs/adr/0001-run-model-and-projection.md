# ADR 0001 — Own ACP adapter, run model, and projection rules

- **Status**: accepted; M0–M9 landed (v1 + v2 surface, sessions, prompt content, login, projections, steering, TUI commands)
- **Coverage audit**: [`../protocol-coverage.md`](../protocol-coverage.md)
- **Verified**: M0 chain (tag → workspace → single-file bundle → engine session
  → turn → coalesced stream → cancel) — see [Verification](#verification)
- **Date**: 2026-11-25
- **Supersedes**: nothing. The patch set in `kimi-code-acp-patched` stays as the
  interim shipping path until this adapter reaches parity.

## Context

`@moonshot-ai/kimi-code` ships an `acp` mode. It works for a single prompt
turn, and it took nine patches to make it survivable in Zed: coalescing,
terminal release ordering, terminal teardown, titles, usage, tool locations,
update-chain timeouts, engine-started turns. Eight of those nine patches touch
one upstream file, `packages/acp-server/src/session.ts`.

The next features we need are structurally hostile to that design:

- **Goal** is a self-driving chain of turns. `features/goal/goalService.ts`
  submits a fresh `system_trigger` prompt (`goal_continuation`) every time the
  loop goes idle, for hours, until the goal completes, is paused, or hits a
  budget.
- **Swarm** launches N child agents from one `AgentSwarm` tool call, each with
  its own agent scope.
- **Long-running commands** already exist as background tasks with
  completion notifications.

All three need *one client request that spans many engine turns*, which the
upstream session cannot express: it maps one `session/prompt` to one turn and
drops events of turns no prompt owns.

ACP v1 gives clients only thirteen update kinds (`user_message_chunk`,
`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`,
`plan`, `plan_update`\*, `plan_removed`\*, `available_commands_update`,
`current_mode_update`, `config_option_update`, `session_info_update`,
`usage_update`) — no notice, no status, no background list. `_meta` is only
renderable through keys the client knows (`terminal_info`, `terminal_output`,
`terminal_exit`, which Zed advertises and consumes since 1.29). Anything about
goals, swarms or background work therefore has to be projected onto an entity
the client already renders.

The adapter is Apache/MIT-adjacent work we can own: `kimi-code` is MIT, its
`packages/acp-server` is proven mapping code we may copy. The SDK is
`private: true` and its published-ready bundle leaves `ajv`, `@google/genai`,
`@modelcontextprotocol/sdk`, `@noble/hashes` undeclared, so the only workable
dependency is the monorepo source at a pinned tag.

## Boundary: no upstream changes

Every adapter behaviour lives in `packages/kimi-code-acp`; the pinned kimi-code
tree is a build input, never a patch target. `vendor/upstream` is extracted from
the tag in `upstream.json`, is untracked, and is not a git checkout, so no
upstream source edit can survive a rebuild. The build copies the adapter into
that tree only for the duration of a build (pnpm needs a real workspace
package). `scripts/check-boundary.mjs` (run first by `npm run verify`) fails the
build if vendor/ becomes tracked, if the tree drifts from the pinned tag, or if
an adapter source imports a relative path into vendor/.

The only imported upstream modules are package entry points
(`@moonshot-ai/kimi-code-sdk`, plus a type-only subpath of
`@moonshot-ai/agent-core-v2`). No monkey-patching: the adapter only calls the
SDK's public surface.

## Decision 1 — Own the adapter, built against a pinned upstream tag

`kimi-code-acp` is a new repository. Its source is our own; it is compiled *inside*
the upstream workspace:

```
node scripts/upstream.mjs            # pinned tag → vendor/upstream (gitignored), installed
node scripts/build.mjs
  ├─ copy packages/kimi-code-acp → vendor/upstream/packages/kimi-code-acp
  ├─ pnpm install (the workspace links @moonshot-ai/kimi-code-sdk)
  └─ tsdown → dist/main.mjs, copied back to packages/kimi-code-acp/dist/
```

No patches, no vendored copy of their code in git: the adapter is source, the
upstream tree is a build input, and the tag is the only pin. The copy is
disposable because pnpm does not treat a symlinked directory as a workspace
package; a build therefore refreshes it instead of linking it.

### Two SDK surfaces

The adapter uses both surfaces of one SDK release,
`@agentclientprotocol/sdk@2.15.0`. v1 uses its `unstable` entry, a superset of
stable that carries prompt suggestions, `providers/list`, session fork and the
cursors the AIR rewind extension needs. v2 uses `experimental/v2/unstable`,
the draft API of the same release: `session/prompt` is an acceptance receipt
with a `messageId`, turn completion is a `state_update`, and the update
vocabulary is the newer draft one. The 2.15 protocol router negotiates both
versions on one connection, and a repeated `initialize` may move the connection
between them until another request is sent.

## Decision 2 — A client prompt is a *run*, and the run ends with its turn

A **run** is one `session/prompt` request. Engine 2.8 runs a prompt as one
turn: the model's steps and tool calls are *steps inside the turn*
(`turn.step.started` / `turn.step.completed`), not turns of their own. So the
turn's end is the run's end — the same settlement the upstream ACP server
(`packages/acp-server`) uses. `loop.idle` and the quiescence grace this ADR
originally relied on no longer exist in 2.8; an explicit `prompt.completed`
only exists on other engine paths, so it is honoured when it arrives.

```
                     session/prompt
        ┌──────────┐  ──────────────►  ┌────────────┐
        │   Idle   │                   │  Running   │  one turn: model steps,
        └──────────┘                   └────────────┘  tool calls, compaction
             ▲                                │
             │ resolve({stopReason})          │ turn.ended(reason)
             └────────────  Settled  ◄─────────┘
```

Rules:

1. `turn.ended(completed)` → `end_turn`; `turn.ended(cancelled)` →
   `cancelled`; `turn.ended(failed)` → `end_turn` (auth errors surface as
   JSON-RPC errors; `provider.filtered` → `refusal`);
   `turn.ended(blocked)` → `refusal`.
2. A turn with **no live run** (a goal continuation or a task notification that
   arrives after the prompt settled) streams normally and is introduced by one
   `user_message_chunk` note derived from its origin. That note is what keeps
   engine-started work visible; turns inside a run get none.
3. A run is answered only by a turn of its own prompt. A prompt submitted
   while the engine still owes a turn of its own — the completion of a task a
   cancel just stopped, a schedule — is queued by the engine and runs only
   after that turn, so the engine turn that ends in front of it must not
   settle the run: settling there answered the prompt with someone else's turn
   and the editor showed idle while the request the user had just typed streamed
   into it as if nobody had asked. Such a turn is recognized by its origin
   (anything but a user prompt: `user`, `skill_activation`, `plugin_command`)
   or by a prompt id that differs from the run's, and only while the run has
   not had a turn of its own yet; the run then waits for its own turn, which
   the engine starts at that boundary (`RUN_TURN_GRACE_MS` covers a prompt the
   engine never runs). Turns after the run's own are rule 4's business.
4. A background task a turn started keeps running after the turn. How long
   the run stays open depends on what the client can observe:
   - **v1** (Zed): the client derives `Generating`/Stop from its own pending
     `session/prompt`. If the prompt settled at a turn end that still owes the
     client a turn, the client would look idle (grey Send, no Stop) while that
     turn streams, so the run stays open for work whose turn is **due**: a
     task that already ended (its result turn is next), a task-completed
     notice queued for the next turn, a child agent's turn, a subagent, or a
     compaction. While it waits, a prompt the user sends is steered and takes
     the next turn, and a cancel stops the task. A task can also finish during
     a result turn for an earlier task: its notice is queued for the next
     turn, so the run stays open through that turn too. A short grace
     (`TASK_FOLLOW_UP_GRACE_MS`, or `TASK_NOTICE_GRACE_MS` for a queued
     notice) settles the run if the next turn never arrives.
   - **v1, a task that is merely still running** owes no turn yet, so it does
     **not** hold the prompt — `run_in_background` included. Its result turn
     only exists once it ends, and a watcher (a dev server, a log tail) may
     never end: holding for it left Zed on Generating with Stop for the whole
     session, and the only way back to the composer was a cancel that killed
     the work. The task keeps streaming, the prompt answers at its turn end,
     and the result turn is **adopted** when it arrives (rule 5) and announced
     with the "the agent continued on its own" note. The session still tracks
     the task, so cancel and close can stop it.
   - **v2**: foreground state is explicit (`state_update`), so the prompt
     settles at the turn end and the result arrives as an engine turn with one
     note (rule 2). The task and tool card keep streaming; the client can send.
5. A goal run is the only run that waits past all its turns. Its continuation
   turns end `completed` without settling it; `goal.updated` (or a cancel)
   does. A steered prompt takes the next turn and settles a held goal run
   first, with the outcome of the turn it did have; the steered prompt's run
   owns the next turn. A queued run that fails to submit cannot drop the
   goal's hold. Separately, an engine-started turn with **no** request (a cron
   job, a schedule, a task result in v2) is adopted as a run: the adapter has
   no prompt to answer, but adoption makes it steerable and stoppable for the
   duration of its turn.
6. A cancelled turn settles without waiting for its tasks. Cancel stops every
   main-agent background task the session started (`session.stopBackgroundTask`),
   whether or not the prompt that launched it still owns a run; the prompt
   settled at its turn end, but the build or test keeps going. The engine then
   reports the stopped task in a turn of its own — the same `task.killed`
   notification the TUI gets for a user-initiated stop — which the client sees
   as an engine turn with its note. A run with **no turn at all** is settled the
   same way: a steered prompt waiting for the turn the cancel just stopped, or
   a prompt still being submitted. No event would ever
   answer those, and an unanswered `session/prompt` leaves the client's
   composer busy, so the session looks stopped. The engine cannot cancel a
   prompt with no active turn, and after a user cancel it still runs the next
   queued user prompt, so the turn of a cancelled run can start later with
   nobody owning it. Runs therefore carry their engine **prompt id** (the
   submission result's for `session/prompt`, the adapter's own for a steered
   one), a cancelled run's id is remembered, and such a turn is stopped when
   it starts — matched by id, never by origin or timing, so an injected
   `_session/steering` turn or a task's result turn is left alone, and a turn
   that starts before the id is known is decided when it arrives (any number
   of unowned turns that start in that window are kept, and the remembered ids
   are capped — a cancelled prompt's turn starts within moments, so a session
   cancelled over and over cannot grow the set without bound).
7. A prompt that arrives mid-run is **queued, never rejected**. Engine 2.8's
   `session.steer()` emits `prompt.queued`, ends the running turn at the step
   boundary (reported `completed`) and runs the message as the **next turn**;
   the adapter keeps one run per request (FIFO), promotes the next queued run
   at `turn.ended`/`turn.prompt`, and each `session/prompt` settles with its
   own turn's outcome (a held goal steps aside first, rule 5). This is the
   per-request settlement claude-code-acp gets
   from its turn queue; an earlier revision returned a placeholder
   `end_turn` at once, which marked the message done while the engine was
   still working. `_session/steering` keeps its `injected` answer (the message
   was accepted; its turn streams without an owning request).
8. `session/cancel` cancels the run: for a goal run it pauses the goal first
   (otherwise the engine relaunches a continuation on the next idle), then
   `session.cancel()`. One `session/prompt`, exactly one response.
9. Engine `error` / `warning` events become notices, so a failed provider
   request cannot leave a prompt silently unanswered.

## Decision 3 — Executions belong to the agent; the client renders a mirror

All commands run in-process through the engine. Zed gets a **display terminal**
through the v1 `_meta` channel that codex-acp uses and Zed consumes:

| Where | Key | Payload |
| --- | --- | --- |
| `tool_call._meta` | `terminal_info` | `{ terminal_id, cwd }` |
| `tool_call_update._meta` | `terminal_output` | `{ terminal_id, data }` (append chunks) |
| `tool_call_update._meta` | `terminal_exit` | `{ terminal_id, exit_code, signal }` |

Gated on `initialize.clientCapabilities._meta.terminal_output === true`
(`terminal_output_delta` when the client appends). Degradation: accumulate
locally and send one `tool_call_update` at the end — never re-send the whole
buffer per chunk (O(N²); codex-acp broke on it, issue #225).

Consequences: `terminal/create|output|wait_for_exit|kill|release` never appear
on the wire, so the whole failure class we patched cannot occur. Cost, in v1
only: an agent-owned terminal has no card-level Stop (that is `terminal/cancel`
in ACP v2); stopping is `session/cancel` or the model's `TaskStop`.

## Decision 4 — Projection table

One row per engine signal. "Entity" is what the client renders.

| Engine signal | ACP update | Entity in Zed | Notes |
| --- | --- | --- | --- |
| `assistant.delta` | `agent_message_chunk` | assistant text | stable `messageId` per message, 32-char/100 ms coalescing |
| `thinking.delta` | `agent_thought_chunk` | thought block | same coalescing; whitespace-only deltas dropped |
| `tool.call.started` | `tool_call` | tool card | title from the tool, `kind`, `rawInput`, `locations` (readable files only) |
| `tool.call.delta` | `tool_call_update` | tool card | argument growth ≥ 32 chars or ≥ 120 ms; short deltas fold into the upgrade |
| `tool.updated` | `tool_call_update` | tool card | status only |
| command stdout (Bash/`AgentSwarm` member) | `tool_call_update._meta.terminal_output` | terminal pane in the card | display mirror, see Decision 3 |
| `tool.result` | `tool_call_update` | tool card | `completed`/`failed`, preview content, restores any liveness title |
| background task lifecycle | the detached tool's own card | tool card | a command the engine detached keeps its card `in_progress` and its display terminal open past the turn that started it; `background.task.terminated` closes it with the task's exit code (`src/tool-calls.ts`, `finishTask`) |
| `TodoList` display block | `plan` | todo list | objective steps for a goal ride here |
| goal state (`goal.updated`, `getGoal()`) | synthetic `goal_<id>` card + `plan` | tool card + todo list | card content: objective, status, turns, tokens, budget remaining, terminal reason |
| `swarm_mode.enter/exit` | `current_mode_update` | mode picker | swarm is a mode from the client's point of view |
| swarm member turn | synthetic `swarm_<member>` card | tool card | `parentToolCallId` links it to the `AgentSwarm` call; v2 subagents when the client advertises them |
| `usage.*` | `usage_update` | context indicator | on setup, model switch, after compaction, and at run end |
| `metadata.changed` / user-set title | `session_info_update` | thread title | deduplicated; the engine's prompt-derived placeholder is dropped |
| compaction events | `agent_message_chunk` | system line | as upstream does |
| run settled without a client prompt | `user_message_chunk` note | user bubble | only for turns outside any run (Decision 2, rule 2) |
| any of the above with rich state | `_meta` on the same update | *invisible* | namespace `kimi.*`; never the only carrier of information a user needs |

## Decision 5 — One ordered outbox, no per-update timeouts

All updates for a session go through a single FIFO chain. There is no
per-message deadline: an update is cheap once the volume is bounded by the
coalescing rules in Decision 4, and dropping updates is what made the patched
adapter lie about its own state. A write failure is logged and loses that one
update, never the chain.

## Consequences

Positive:

- Goal, swarm and long-running work are expressible, because a run outlives a
  turn and continuation turns are invisible bookkeeping.
- No reverse-RPC terminals, no release ordering, no exit-status polling, no
  timer kills: ~600 lines of patch complexity do not exist here.
- Upstream bumps move a tag, not a patch stack; nothing of theirs is ours to
  merge.

Negative:

- We own parity work the upstream adapter already has: auth, MCP-over-ACP,
  skills and slash commands, session list/load/fork/delete, replay,
  permissions, elicitation, config options.
- ACP v1 has no per-card Stop for agent-owned terminals, and no way to say
  "the agent is busy" other than a live `session/prompt` (we keep one live for
  the whole run, which is exactly the intent).
- Goal/swarm state has no first-class ACP entity; it is projected onto tool
  cards and the plan list. If the client ever grows a real surface, the
  projection module changes, nothing else.

Risks:

- The SDK is 0.x; pin the tag and run the contract check in CI.
- Native assets (tree-sitter, minidb, ripgrep) must ship beside the bundle.
- Headless auth: device-code OAuth through `authenticate`, or API-key config.

## Known limitations

- **MCP-over-ACP**: v2's ACP transport (`type: "acp"`, `serverId`/`requestId`)
  is served through the stdio proxy the engine spawns (`kimi-code-acp
  mcp-bridge`), with `McpOverAcpCaller` carrying the inner MCP messages.

## Alternatives rejected

- **Keep patching `packages/acp-server`.** Every new feature lands in the same
  file that already carries eight patches; a run model would require rewriting
  `driveLaunch`/`onTurnEnded`/`settleDriver`/`cancel` underneath them.
- **Depend on the published SDK.** It is `private: true`, and its dist leaves
  four runtime packages undeclared; an installed tarball cannot resolve them.
- **Speak to the engine over its socket/RPC surface.** Same coupling as the
  SDK with more moving parts; the SDK is the supported entry point.
- **ACP v2.** Zed gates it behind `acp-beta` and it is not stable; v1 plus
  `_meta` covers everything above. Revisit when v2 leaves the flag.

## Verification

The chain was re-validated on 2026-11-26 against `@moonshot-ai/kimi-code@2.8.1`
(originally 2026-11-25 against 2.7.3):

| Step | Command | Result |
| --- | --- | --- |
| fetch + install the tag | `node scripts/upstream.mjs` | pristine `--frozen-lockfile` install, 34 workspace projects |
| type-check | `node scripts/typecheck.mjs` | clean (extends the upstream tsconfig, so decorators and `?raw` types resolve) |
| bundle | `node scripts/build.mjs` | one `dist/main.mjs`, 12.2 MB, raw-text plugin applied |
| handshake | `node scripts/smoke.mjs` | `--version`, `initialize` → 1, real `session/new`, clean shutdown |
| turn | `node scripts/e2e.mjs` | coalesced stream (one chunk, one `messageId`), `end_turn`, one model request |
| cancel | `node scripts/e2e.mjs` | mid-turn `session/cancel` → `cancelled` |
| tool card | `node scripts/e2e.mjs` | `tool_call` with `_meta.terminal_info`, permission request answered |
| shadow terminal | `node scripts/e2e.mjs` | `_meta.terminal_output` carries the command's output, `terminal_exit` = 0 |
| session lifecycle | `node scripts/e2e.mjs` | `session/fork` returns a working session, `session/delete` removes it from `session/list` |
| session surface | `node scripts/e2e.mjs` | model/thinking/mode options, `set_mode` (plan on/off), `set_config_option`, commands, usage |
| load + replay | `node scripts/e2e.mjs` | second process loads the session, replays prompt/reply/tool card without injected context, accepts a new prompt |
| prompt content | `node scripts/e2e.mjs` | an image reaches the model request as a data URL, a linked markdown file is inlined |
| cancel in a dialog | `node scripts/e2e.mjs` | cancelling with an open permission request settles the run as `cancelled` |
| login wiring | `node scripts/e2e.mjs` | `initialize` advertises the terminal `login` method; unknown methods are rejected |
| plan projection | `node scripts/e2e.mjs` | a `TodoList` call becomes a `plan` with completed/in_progress/pending entries; emptying the list clears the plan, and an in_progress item is closed when the session goes idle |
| goal / subagent cards | `node scripts/test.mjs` | unit tests cover card ids, lifecycle status mapping, budget text, subagent states |
| wire contract | `node scripts/test.mjs` | every v1/v2 update, config option and handshake the adapter emits parses with the ACP SDK's zod schemas |
| goal extension | `node scripts/e2e.mjs` | `_session/goal set` opens the goal card, `/goal status` reads it, `_session/goal clear` closes it |
| protocol suite | `node scripts/protocol-suite.mjs` | 122 cases: handshake, lifecycle (new/load/resume/fork/delete/close), prompts, cancel/steering, permission kinds, terminals, declared + hosted MCP (including a failing server), goal, cursors + rewind (including a reload after rewind), concurrent sessions, workspace skills, structured notices, compaction shapes, AIR meta/goal/rename, provider mutations, modes auto/yolo/default via set_mode, thinking option, /tower, logout, the remaining TUI-parity commands (normal + failing), v2 lifecycle/steering/goal and its errors, malformed JSON-RPC frames, custom API keys, session titles (automatic + fallback, first-turn assistant context, cancelled first turn, dedicated model, input cap, image-only freeze, restored freeze, close/user-rename abort), native subagent sessions, AIR session index, long shell command cards, an auto-backgrounded command whose prompt settles while the command keeps running and whose result turn is announced, a second prompt sent right after that turn settles, a prompt queued behind an engine turn that must not answer it |
| protocol cancel | `node scripts/e2e.mjs` | `$/cancel_request` cancels the prompt it names |
| replay plan | `node scripts/e2e.mjs` | `session/load` restores the plan from the TodoList call in history |
| install tree | `node scripts/pack.mjs` | the tarball installs into a scratch project with no runtime dependencies, and that copy answers the ACP handshake |
| native executable | `node scripts/native.mjs` | Node SEA build for this platform: `--version`/`--help` from the binary, the smoke handshake, and (on CI's linux-x64) the full e2e suite against it |
| release installer | `sh scripts/install.sh --base-url <dir> --dir <tmp>` | platform/arch detection, checksum rejection on a tampered digest, unpack with mode 755, and a runnable binary; the Windows script is syntax-checked by CI |

Implementation notes worth keeping:

- The adapter's tsconfig **extends the upstream root tsconfig** and includes
  `packages/agent-core-v2/src/env.d.ts`; without them the engine sources fail to
  type-check (`experimentalDecorators`, `*?raw` modules).
- The bundle needs the upstream `build/raw-text-plugin.mjs`: the engine loads
  many `.md` prompts through `?raw` imports.
- `@moonshot-ai/kimi-code-sdk` is `private: true` and its published bundle
  leaves runtime packages undeclared, so the pinned-tag workspace build is the
  only supported dependency.
