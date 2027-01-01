# ACP protocol coverage

Audit of the adapter against the ACP schemas shipped with
`@agentclientprotocol/sdk@2.15.0` (v1 uses its `unstable` surface,
`schema/v1/schema.unstable.json` — schema v1.38.0; v2 uses
`experimental/v2/unstable`, the `v2.0.0-beta.7` draft of the same release), as of
`@moonshot-ai/kimi-code-acp@0.49.1` on `@moonshot-ai/kimi-code@2.12.0`.

Legend: **implemented** — advertised and handled; **not used** — the client
capability exists, but this agent intentionally does not use it; **not
advertised** — the capability flag is never set, so a client does not call it;
**blocked** — the engine/SDK offers no seam.

## Agent methods

| Method | Status | Where |
| --- | --- | --- |
| `initialize` | implemented | `src/agent.ts` and `src/v2.ts` — protocol v1 or v2, `agentInfo`/`info`, `loadSession: true`, prompt capabilities (image, embedded context), `sessionCapabilities` (list, delete, fork, resume, close, title, `additionalDirectories` for multi-root clients), and the terminal `login` method only when the client advertises `auth.terminal`. A repeated `initialize` (ACP 2.13) is served too: before any other request it may move the connection between v1 and v2, and afterwards a v1 route answers it in place (capabilities it does not declare stay as the first handshake set them) while a v2 route refuses it with `-32600`; a version neither serves is `-32022` with `supported: [1, 2]` and leaves the negotiated one in effect |
| `authenticate` | implemented | `src/auth.ts` — device-code flow; unknown method ids are rejected |
| `logout` | implemented | `src/agent.ts` |
| `providers/list`, `providers/set`, `providers/disable` | list implemented, mutation rejected | v1 **and** v2 serve `providers/list` from the engine's config; set/disable answer `invalidParams` because the engine exposes no safe live provider write |
| `session/new` | implemented | `src/agent.ts` — `cwd` and `additionalDirectories` must be absolute existing directories; `additionalDirectories`; `mcpServers` become session-local engine servers whose tools reach the model |
| `session/load` | implemented | resume + replay in `src/replay.ts`; a session bound to another directory is rejected (`-32602`); a session this process still holds is reloaded from its journal, a session with live work replays its in-memory context instead of stopping that work, and an empty replay for a handle still live in the SDK is retried by reloading its journal; replay restores tool-card titles, edit diffs, images, mentions, multi-line text separation, and closes unanswered calls as failed; a session that still cannot be replayed says so (notice + error log) instead of answering an empty history; `mcpServers` are connected before the resumed session starts |
| `session/resume` | implemented | bind without replay; `mcpServers` honoured; the session directory is checked as for `session/load` |
| `session/fork` | implemented | `harness.forkSession`; `mcpServers` honoured; a valid `cursorId` forks at the turn before that user message (`turnIndex`), and a cursor with no forkable turn boundary is rejected with `-32602` instead of falling back to a whole-session fork; the fork announces its context usage |
| `session/rewind` | implemented | `session/rewind` (ACP 1.25): drops the user message a cursor names and everything after it; a running turn is cancelled first (as `session/cancel` does) and the rewind waits for it to stop, then `session_rewound` is sent **before** the response, which carries nothing else; an unannounced `cursorId` is `-32602`; served on v1 and v2 |
| `_session/rewind` (AIR extension) | implemented | the same cut with AIR's older contract: `{rewound:false,reason:'busy'}` instead of cancelling a running turn, and a `{rewound:true}` response instead of `session_rewound` |
| `session/list` | implemented | `harness.listSessions` plus the engine index's additional directories; follows symbolic links when matching `cwd`; each row carries `additionalDirectories`; it never paginates, so any `cursor` is unissued and rejected with `-32602` |
| `session/delete` | implemented | `harness.deleteSession`; deleting a session that is already gone succeeds silently |
| `session/close` | implemented | disposes the bridge and releases the engine session, so a later `session/load` resumes from disk and replays its history; load/resume/close/delete are serialized per session |
| `session/set_mode` | implemented | default / plan / auto / yolo → planMode + permission (entering Plan when already on is a no-op); the picker also follows the engine when it moves the mode itself — approving a reviewed plan, a slash command in another client, a restored session (`agent.status.updated`) |
| `session/set_config_option` | implemented | model, thinking, mode; an unknown model alias is `-32602`; a model switch starts at the thinking level a new session on that model would use; the model select is grouped by `models.*.provider` and merged with the live model catalog; each option is named by `display_name` (falling back to `model`); a missing current model is shown as `(unavailable)`; a rejected change republishes the engine's actual options |
| `session/set_model` | implemented | the pre-config-option spelling, answered as `set_config_option {configId: "model"}` (same session, same history) |
| `session/prompt` | implemented | run model, text/image/resource blocks. A reply cut off by the model's output limit answers `max_tokens`; a turn that fails after it started answers with a JSON-RPC error — `authRequired` for a sign-in problem, otherwise `-32603` with the engine's code in `data.code` — instead of a silent `end_turn`; a response the provider's content filter blocked stays `refusal`, and a turn that fails after `session/cancel` stays `cancelled` (`src/turn-end.ts`); attachments the model cannot read are reported as left out |
| `session/cancel` | implemented | cancels the run, including a pending permission dialog |
| `$/cancel_request` | implemented | the SDK aborts the request signal; the handler cancels the run |
| `_session/steering` (extension) | implemented | answers `injected` for a running turn (the engine queues the message as the next turn); `startedNewTurn` when idle; `promptRequired` opt-in; advertised via `initialize._meta.steering` |
| prompt while busy | implemented | queued behind the running turn (FIFO, one run per request); each response settles with its own turn's stop reason; a cancel settles the queued prompts as `cancelled` |
| `_session/goal` (AIR extension) | implemented | `set` creates/replaces the engine goal, `clear` cancels it and closes the goal card; served on v1 and v2 |
| `_session/rename` (AIR extension) | implemented | renames through `harness.renameSession`; the title update is emitted and `session/list` reflects it |
| `session/set_title` | implemented | the ACP title request; returns the trimmed title and emits `session_info_update` (also advertised as `sessionCapabilities.title`) |
| `session_info_update` | implemented | title + `updatedAt` on title changes (the zero-token fallback, the generated answer, user renames), and the stored title after `session/load`; the engine's prompt-derived placeholder is dropped |
| `subagent_update` | implemented | clients that declare `subagents`: one announcement per child (title/description/inherited cwd), state patches `running`/`idle` (stop reason), and the child's `agent_message_chunk`/`agent_thought_chunk` on its own session id; a child `turn.ended` never settles the parent |
| `_session/batch_get` (AIR) | implemented | rows for named sessions (`-32002` for an unknown id) |
| `_session/list/subscribe` / `unsubscribe` / `changes` (AIR) | implemented | per-cwd subscription; changes on create, rename, delete and turn end; unsubscribe is idempotent |
| AIR goal payload | implemented | `_meta.jetbrains.air.goal` on `session_info_update` for `_session/goal` set/clear (AIR clients only) |
| AIR archive/unarchive, native subagent sessions, diff patch | not implemented | the public SDK exposes no archive mutation; native subagent sessions need child-agent event routing; the diff patch needs an exact git patch and the engine reports old/new text only |
| `quota/status` | implemented | the ACP 2.13 quota snapshot: pools of meters. The managed Kimi account reports a used ratio for a 5-hour, a weekly and a monthly window (plus a booster wallet with a balance and an optional spend cap), and `src/quota.ts` maps exactly that — an unreported window is left out, never zeroed; 85 % and up is `warning`, 100 % and up is `exceeded`, and a pool is `exhausted` once one of its meters is. An account with no managed quota (a custom API key) answers `pools: []`, which is what the method must return when it knows nothing. The snapshot is cached for 30 s and bounded to 8 s so a polling client cannot hammer the account API; `-32003` (quota exceeded) is not raised by this adapter |
| `quota/status_update` (agent → client) | implemented | the full snapshot is pushed after a finished turn — a model call is what consumes quota — when it differs from the one the client holds **and** the client has asked for the quota at least once (`quota/status`). The gate is deliberate: a client that never asks is not assumed to know the method, and the ACP TCK pinned before it treats an unsolicited `quota/status_update` as a schema violation. Reads are throttled to one per minute and coalesced, a failed read pushes nothing (an empty snapshot would wipe what the client shows), and a snapshot the client already holds is not repeated, so the response is never staler than the last push |
| `nes/start`, `nes/suggest`, `nes/close` | not advertised | next-edit suggestions are not a chat agent feature |

## ACP v2 (experimental draft)

One connection, both versions: `agentProtocolRouter` reads `initialize` and
opens the v1 or the v2 app. v2 requests delegate to the same session machinery;
`src/v2-updates.ts` translates the update vocabulary.

| v2 method / update | Status | Notes |
| --- | --- | --- |
| `initialize` | implemented | answers protocol 2 with `info`, session capabilities, `_meta['ai.moonshot/steering']`, and terminal `authMethods` (`methodId`) only when the client advertises `capabilities.auth.terminal` |
| `session/new`, `resume`, `fork`, `list`, `delete`, `close` | implemented | delegated to the v1 session operations |
| `session/prompt`, `session/cancel` | implemented | same run model; `state_update` running → idle around the run |
| `session/set_config_option` | implemented | model / thinking / mode |
| `session/set_title` | implemented | `harness.renameSession`; returns the trimmed title and emits `session_info_update` (`session.title` advertised) |
| `quota/status` | implemented | the same snapshot as v1, from the managed account's usage |
| `providers/list` | implemented | the engine's configured providers (read-only) |
| `providers/set`, `providers/disable` | rejected | the engine exposes no safe provider mutation to an agent |
| `auth/login`, `auth/logout` | implemented | device-code flow / logout |
| `mcp/message` | implemented | ACP-transport MCP servers (`type: "acp"`, `serverId`) are tunnelled through `McpOverAcpCaller`: the engine talks stdio to `kimi-code-acp mcp-bridge`, whose socket is bridged to `mcp/message` requests; server-initiated notifications reach the engine through the caller's request-scoped handler. Client-declared stdio/HTTP servers work directly |
| `nes/*`, `document/*` | not advertised / ignored | editor features a chat agent does not use |
| updates | translated | message chunks (each message primed by its whole-entity update first), `tool_call_update`, `terminal_update`, `terminal_output_chunk`, `plan_update`, commands (v2 `type: "command"` entries), config/info/usage passthrough, `state_update` from the run model; unknown kinds dropped |

### v2 draft surface (2.15)

The v2 app is the `experimental/v2/unstable` API of
`@agentclientprotocol/sdk@2.15.0` (the v2.0.0-beta.7 draft). The 1.3.0-era alias
and its pre-beta shapes are gone. What that means:

- `session/prompt` is an acceptance receipt with a `messageId`; turn completion
  is a `state_update` carrying the stop reason. `idempotencyKey` is recorded per
  session (a bounded journal in the session's custom metadata, keyed by a
  digest) and a retry returns the original `messageId` without a second insert,
  also after an agent restart.
- `session/resume` accepts `replayFrom: {type: 'start'}`; it replays through the
  v1 loader, ends the replay with `replay_complete`, then sends
  `session_info_update` and the current state before the response.
- `configOptions` use `configId`; advertised commands are v2
  `{type: "command", input: {type: "text"}}` entries.
- ACP-transport MCP servers (`type: "acp"`) use `McpOverAcpCaller` over
  `mcp/message`; the engine reaches them through the same stdio proxy v1 uses.
  Client-declared stdio and HTTP servers work directly.

Known gaps: the idempotency journal keeps the last 128 keys per session, so a
key evicted from it may be replayed once; prompt suggestions are not advertised
in v2.

## Client methods the agent calls

| Method | Status | Notes |
| --- | --- | --- |
| `session/request_permission` | implemented | approve once / approve for session / reject. The tool card it names carries the complete command, the directory it runs in, the file it touches (a diff block for an edit), written file content and MCP call arguments; a subagent approval names its task and its card closes when the child call ends; the request is sent only after the update that shows that card |
| `elicitation/create` | implemented | sent after the update that shows the tool call it belongs to. AskUserQuestion: one form for all 1–4 questions, titled options with descriptions, multi-select, and a per-question Other field; the request names the visible tool call and is cancelled with `$/cancel_request` when the turn stops. Without form support the question is dismissed and the model can ask in prose (a permission prompt is not a question; the SDK cannot carry the engine's `NOT_IMPLEMENTED` error) |
| `fs/read_text_file`, `fs/write_text_file` | not used | the engine reads and writes in-process (ADR Decision 3) |
| `terminal/create`, `terminal/output`, `terminal/wait_for_exit`, `terminal/kill`, `terminal/release` | not used | command execution belongs to the engine; the client gets a display terminal through `_meta` (`terminal_info`, `terminal_output` or `terminal_output_delta`, `terminal_exit`) |
| `mcp/message` | implemented | ACP-transport MCP servers (`type: "acp"`) send request-scoped messages through `McpOverAcpCaller`; server-initiated notifications reach the request's bridge. Client-declared stdio/HTTP servers run directly as session-local engine servers |

**Client-declared MCP servers.** The adapter attaches them with
`addMcpServer(..., { persist: false })` before the session is registered, so
the server is connected and `/mcp` lists it from the start. Since 2.10.1 the
engine applies runtime MCP server changes to active sessions and announces the
changed tool list without `/reload` or `/new`, and 2.10.2 awaits agent readiness
before admitting prompts, so the tools are available to the model on the first
turn (the earlier frozen tool baseline no longer keeps a late server out). An
unpersisted server belongs to that session only; before 2.9.0 it leaked into
sibling sessions of the same directory. The public SDK exposes no way to pass
`mcpServers` at session creation (the `klient` layer the official server uses
does). stdio servers are declared with `environment_id: "local"`.

## Session updates

| Update | Status | Notes |
| --- | --- | --- |
| `user_message_chunk` | implemented | replayed user prompts, engine-start introductions, replayed engine turns |
| `agent_message_chunk` | implemented | coalesced (32 chars / 100 ms), one `messageId` per message; system notices for compaction and engine errors |
| `agent_thought_chunk` | implemented | same coalescing |
| `tool_call` | implemented | title (restored on replay), kind (searches are `search`, `FetchURL` is `fetch`, plan tools are `switch_mode`), status, `rawInput`, diff content (also for `file_io` with before/after), readable-file locations with a Read's starting line, `_meta.terminal_info` |
| `tool_call_update` | implemented | streamed arguments, status, result preview, `rawOutput`, `_meta.terminal_output` / `terminal_exit`. A completed edit keeps its diff; multi-part results and inline images render as content blocks instead of JSON; a call whose arguments were cut off by a stream reset fails; a repeated call id in the same turn gets its own card. A command detached into a background task keeps its card `in_progress` — and its terminal open — past the turn that started it; its task log is polled into the terminal while it runs, read once more before `background.task.terminated` closes it with the task's exit code. A card with **no** terminal streams what its tool prints while it runs — the latest 50,000 characters, prefixed `[…truncated]` once output was cut (never splitting a surrogate pair), at most one update per 250 ms per call — instead of showing output only when the tool ends |
| `plan` | implemented | from the engine's `TodoList` display; an emptied list clears it, and an `in_progress` item is closed when the session goes idle; replayed from history |
| `available_commands_update` | implemented | only commands with no native ACP surface: goal, swarm, tower, compact, status, usage, title, undo, tasks, mcp, init, plus session skills — a skill is advertised as `$name` (Codex's spelling) so the menu tells it apart from the product's own `/commands`. A prompt may invoke it as `$name args` or `/$name args`; a bare `/name` still activates a skill of that name, so prompts written before the `$` form keep working. `/model`, `/effort`, `/plugins`, `/permission`, `/logout`, `/help`, `/plan`, `/yolo`, `/auto` and plugin commands are removed entirely — model/effort and modes live in the config pickers and `session/set_mode`, logout is the ACP `logout` request, help is the client's own; `/add-dir` stays callable but hidden |
| `current_mode_update` | implemented | `session/set_mode` and the engine's own status changes (see `session/set_mode`); a mode the client already shows is not repeated |
| `config_option_update` | implemented | model / thinking / mode changes |
| `session_info_update` | implemented | generated/fallback/user titles and `updatedAt`; the engine's prompt-derived placeholder is filtered |
| `usage_update` | implemented | after setup, during a turn (throttled on model steps and tool results), at turn end, after compaction, and on configuration changes (always republished after a config change, even with unchanged numbers); an unchanged snapshot is otherwise not repeated |
| `prompt_suggestions_update` | v1 only | after each turn when the client advertises `session.promptSuggestions`; the adapter enables the engine's prediction in the in-memory config overlay for that connection (ACP's default is off since 2.12, and config `[prompt_prediction] enabled = true` also enables it); the pinned v2 draft's parser does not carry that client capability, so v2 sessions do not announce it (the translator already passes the update through for when the draft moves) |
| `cursor_update` | implemented | one per user prompt when the client advertises `session.cursors` (v1 and v2); live prompts anchor after the previous entity, replayed ones before their message; `capabilities.fork` always, `capabilities.rewind` only for a client that also declares `session.rewind` |
| `session_rewound` | implemented | after `session/rewind`, before its response, to a client that declares `session.rewind`; names the cursor and invalidates it and every cursor anchored past it |
| `notice` | implemented | engine errors/warnings, failed commands, configuration diagnostics, session warnings (AGENTS.md, missing additional directories, managed policy fallbacks), failed MCP servers, blocked/failed hooks, attachments left out, and model-retry progress (`turn.step.retrying`: when the next attempt comes, what failed, its status) when the client advertises `session.notices` (always on v2); a transcript message is the fallback |
| `compaction_update` | implemented | lifecycle updates when the client advertises `session.compaction`; transcript notices otherwise. A `/compact` prompt is held open until the engine reports completed/cancelled/blocked, so the client's Stop control stays for the whole compaction |

## Beyond the wire

- **Run model** (ADR Decision 2): a prompt settles when its engine turn ends
  (2.9 runs a prompt as one turn). A command the engine moved to the background
  at its timeout (or one the model started in the background) keeps running
  after the turn; it owes no turn until it ends, so it alone does not keep the
  prompt open — a dev server would hold it forever. A v1 client keeps the
  prompt open only for work whose turn is due (a task that already ended, a
  queued task notice, a child turn, a subagent, a compaction); a v2 client
  settles at the turn end. Either way the result arrives as an engine-started
  turn with one note. A turn the engine starts with no request is adopted as a
  run, so a prompt sent then is steered and a late Stop still has something to
  cancel. Only a goal run outlives its turns. Cancel and close stop the
  session's background tasks even after the prompt settled. Engine-started
  continuations are separate turns and are introduced by a one-line note.
- **Tool card content**: a command card carries its display terminal and
  nothing else — `content` in a `tool_call_update` **replaces** the collection,
  so a text block sent later (streamed arguments, the result) would take the
  terminal off the card and leave the output as prose. Cards without a terminal
  stream their live output in that slot instead of waiting for the result, and
  get the final result as fenced text. Live output wins over streamed
  arguments, for the same reason the terminal does.
- **Session titles** (`src/title.ts`): a new session shows a zero-token
  fallback at its first prompt (first meaningful line/clause, ≤36 characters),
  then spends exactly one plain-text completion after the first turn ends,
  with the session's own model. The request carries the first prompt (≤800
  UTF-8 bytes) plus the first turn's final assistant text (≤300 characters);
  a cancelled or failed first turn uses the prompt alone. It asks for a short,
  complete title (an action plus its object, not a fragment; ideally ≤28
  characters, never more than 36, in the user's language) with one English and
  one Chinese example; validation drops a dangling connector, strips leading
  politeness, and rejects a title that would only fit by cutting a word. The
  direct request has a 512-token output ceiling (a cap, not a spend: a plain
  model stops at ~20 tokens, a reasoning one needs room to think — 32 left
  deepseek empty), 15 s timeout, no tools, no subprocess and no retry — and
  persists the validated answer through `harness.renameSession`; the engine
  emits `session.meta.updated`, which the adapter forwards as
  `session_info_update`. The managed OAuth model (a signed-in Kimi account) has
  no key the adapter can send, so for it the same single completion goes
  through `harness.generateSessionTitle({ source, force })` instead of a direct
  request: `first_turn` when the adapter has the first answer, `user_prompts`
  otherwise. That path uses the engine's 1000-character excerpt and
  200-character cap, which the adapter then shortens. `force` is set only for
  an explicit `/title`; the automatic call passes `force: false`, so an
  in-flight engine call cannot replace a title the user sets meanwhile (the
  engine refuses to overwrite a custom title). The title is frozen afterwards.
  A prompt with no text (images only), a provider failure and a failed
  validation all leave the
  fallback/untitled state and never retry. Restored and forked sessions are
  never auto-titled. `auto_session_title = false` disables it; the
  `KIMI_ACP_TITLE_ENABLED`, `KIMI_ACP_TITLE_MODEL`, `KIMI_ACP_TITLE_MAX_INPUT_BYTES`,
  `KIMI_ACP_TITLE_MAX_OUTPUT_TOKENS` and `KIMI_ACP_TITLE_TIMEOUT_SECS`
  environment variables can override `enabled`, choose a model (a configured
  alias; the session's current model otherwise, with an unknown alias falling
  back to it), and set the budgets. The adapter never writes the engine's
  config.toml. `/title` with no argument generates from the first prompt
  on request (even when automatic titles are off), `/title <text>` sets one
  outright, and `session/set_title` / `_session/rename` set one too. A user
  rename wins: it cancels an in-flight generation and bumps its generation id,
  so a late answer cannot overwrite it. A custom title reported by the engine
  (`session.meta.updated` with `isCustomTitle: true`, e.g. set from the TUI or
  another client) is treated the same way. Every rename runs under one per-session
  lock, so a title set while the model is answering is the last write. Both the
  wait for the lock and the rename are bounded (10 s): a rename the engine never
  answers must not block every later one — at the price that such a rename, if
  it lands after all, can still overwrite what was applied meanwhile.
- **Session titles (engine placeholder)**: the engine names an untitled session
  after its first prompt (a `session.meta.updated` placeholder carrying
  `lastPrompt`); the adapter does not publish that, so a thread is never named
  after the user's first message. `session/list` summaries carry no `titleKind`;
  there the placeholder is recognized by being exactly the first 200 characters
  of `lastPrompt` (`displayTitle`, used for load, restore and list alike).
- **Projections for activity ACP has no entity for** (`src/activity.ts`):
  goals (`goal:<id>`), subagents (`subagent:<id>`), compaction notices.
- **Replay rules** (`src/replay.ts`): only what the user typed is replayed as
  their message — folded-in reminders, compaction summaries, hook results and
  retried prompts are left out. A slash skill or plugin command replays as
  `$name args` (the command the session advertises for that skill) plus any text
  the user attached, not as the rendered skill body; a shell command run in the
  TUI replays as `$ command` followed by its output in a code block, instead of
  the raw `<bash-input>`/`<bash-stdout>` text. A replayed file tool call carries
  `locations`, resolved against the session's own directory (a path starting
  with `~` or an attachment URI gets none). TodoList is restored as a plan,
  goals from `goal_updated` records, and a `turn_ended` record that failed or
  was cancelled becomes one line that says so.

## Error mapping

v1 handlers throw the 2.15.0 SDK's `RequestError`; the pinned v2 app only knows
its own class, so the v2 boundary rebuilds the JSON-RPC error from
`{code, message, data}`. Without that, a failing v2 request (logout,
providers) surfaced as `-32603 Internal error`.

A session-scoped request naming a session this connection does not know (or
has closed) answers `-32002` with `data.sessionId` (`RequestError.sessionNotFound`),
for `prompt`, `set_mode`, `set_config_option`, `load`, `resume` and `fork`;
`delete` treats the same condition as success. A rejected model/thinking value
is `-32602`, not `-32603`.

## Not verified here

- A real Zed session (sign-in, tool cards, terminal shadow, goal card) — needs
  a desktop session; every path above is covered by the fake-provider
  end-to-end suite and unit tests instead.
