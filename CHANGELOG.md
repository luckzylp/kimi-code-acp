# Changelog

All notable changes to this adapter are recorded here. The release workflow
publishes the section for the pushed tag as the GitHub release body, and fails
when the tag has no section — a release is never published with only an
auto-generated "Full Changelog" link.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html):
a pin of the upstream engine or the ACP schema is a minor bump, a behaviour fix a
patch, and a new ACP method or surface a minor bump.

## [Unreleased]

## [0.49.1] - 2027-01-01

### Fixed

- Prompt suggestions work again for clients that advertise
  `session.promptSuggestions`: booting with `clientKind: 'acp'` leaves 2.12's
  engine prediction off by default, so the adapter enables it in the in-memory
  config overlay for that connection only. Clients that do not advertise
  suggestions keep the ACP default and spend no prediction request.
- Added a protocol-suite case for the capability-gated prediction and updated
  the e2e suggestion scenario (2.12 removed `KIMI_CODE_EXPERIMENTAL_PROMPT_PREDICTION`).

## [0.49.0] - 2026-12-31

### Changed

- Pinned `@moonshot-ai/kimi-code@2.12.0` (`@moonshot-ai/kimi-code-sdk` 0.28.0,
  `@moonshot-ai/agent-core-v2` 0.11.0, `@moonshot-ai/acp-server` 0.2.0); the
  ACP SDK remains at 2.15.0 (schema v1.38.0 / v2.0.0-beta.7).
- The harness now boots with `clientKind: 'acp'`, matching the official ACP
  server: prompt prediction stays off unless config enables it, and the engine
  keeps ACP visibility for sessions and tools.
- Incoming frames are handled in arrival order (one tick between messages), so a
  prompt starts before a cancel right behind it and a close completes before a
  reopen that follows.

### Added

- Absorbed official ACP fixes from upstream 2.12.0:
  - Replayed sessions restore tool-card titles, edit diffs, images, mentions,
    and multi-line text separation; unanswered calls close as failed instead of
    spinning, and a replayed Read opens at its starting line.
  - Tool results render multi-part content and inline images instead of raw
    JSON; a completed edit keeps its diff on the card; live output truncation
    never splits a surrogate pair; repeated tool-call ids after compaction get
    their own cards.
  - A reply cut off by the model's output limit answers `max_tokens`.
  - Model switches validate the model (`-32602` for an unknown alias) and start
    at the thinking level a new session on that model would use; the model
    picker labels a missing current model `(unavailable)`; Plan mode's
    description matches the official one; entering Plan when already on is
    idempotent.
  - `session/list` follows symbolic links when matching `cwd` and reports
    `additionalDirectories`; `session/new`, `session/load` and `session/resume`
    reject a non-absolute or missing directory, and load/resume refuse a session
    bound to another directory. Load/resume/close/delete are serialized per
    session.
  - Configuration diagnostics, session warnings (AGENTS.md, missing additional
    directories, managed policy fallbacks), failed MCP servers and blocked or
    failed hooks reach the editor as notices; attachments the model cannot read
    are reported as left out.
  - Permission cards include MCP arguments and written file content; a subagent
    approval names its task and its card closes when the child call ends.

## [0.48.0] - 2026-12-28

### Changed

- Pinned `@moonshot-ai/kimi-code@2.11.1` (`@moonshot-ai/kimi-code-sdk` 0.27.0,
  `@moonshot-ai/agent-core-v2` 0.10.1, `@moonshot-ai/acp-server` 0.1.0); the
  ACP SDK remains at 2.15.0 (schema v1.38.0 / v2.0.0-beta.7). The upstream
  patch optimizes prompts; no adapter source changes were required.

## [0.47.1] - 2026-12-24

### Fixed

- `session/load` of a live session no longer drops its transcript when the
  session still has work or its journal replay comes back empty. A busy session
  (running turn, background task or subagent) replays its in-memory context
  instead of stopping that work; an idle session retries a leaked live handle's
  empty replay from its journal. Switching models in Zed rebuilds the thread
  through this path, and no longer shows an empty, new-session-looking history.
- A model or config option switch always republishes `usage_update`, even when
  the context numbers are unchanged, so the client's context indicator does not
  disappear after switching between two models until the agent is reloaded.

## [0.47.0] - 2026-12-24

### Changed

- Pinned `@moonshot-ai/kimi-code@2.11.0` (`@moonshot-ai/kimi-code-sdk` 0.27.0,
  `@moonshot-ai/agent-core-v2` 0.10.0, `@moonshot-ai/acp-server` 0.1.0); the
  ACP SDK remains at 2.15.0 (schema v1.38.0 / v2.0.0-beta.7). Upstream adds
  mid-turn steering to its official ACP surface (the adapter's
  `_session/steering` extension already forwards to the same engine steer
  path), experimental tool approval review (`auto_review`), blocking
  `TaskOutput` waits, and retires `WaitFor` for new sessions.

### Fixed

- A prompt sent right after `session/cancel` now waits for a stopped background
  task's `background.task.terminated` event before submission (capped at two
  seconds). On 2.11.0 the stop RPC resolves before that event reaches the
  adapter, and submitting earlier made the engine run the prompt as an empty
  turn ahead of the killed task's notification turn.
- `session/list`, `_session/batch_get` and `_session/list/changes` report each
  session's `cwd` in host path form, resolving the engine's forward-slash
  normalized `workDir` on Windows. List subscriptions also compare normalized
  paths, so a client subscribing with `C:\...` still receives row changes for
  rows the engine reports as `C:/...`.

## [0.46.4] - 2026-12-23

### Fixed

- Kimi API requests now carry the official host identity from the `kimi` CLI:
  `User-Agent: kimi-code-cli/<version>` and `X-Msh-Platform: kimi_code_cli`
  (previously `kimi-acp/...` and `kimi_acp`). Magpie matches the
  `kimi-code-cli` User-Agent prefix to its Kimi agent, so its gateway now
  classifies these requests as Kimi Code and shows the Kimi name and icon. The
  end-to-end turn test asserts the outbound User-Agent.

## [0.46.3] - 2026-12-23

### Fixed

- v2 `configOptions` translate v1 grouped options from `group` to the draft's
  `groupId` field. Since 0.46.1 grouped a single-provider model list too, every
  v2 `session/new`, `session/resume` and `session/fork` response failed v2
  schema validation; the model option now validates with its provider group.

## [0.46.2] - 2026-12-23

### Changed

- The ACP handshake identifies the agent as `Kimi Code` in both v1 `agentInfo`
  and v2 `info` (name and title), matching the official agent instead of
  `kimi-acp` / `kimi-code`. The CLI binary and `--version` output remain
  `kimi-acp`.

## [0.46.1] - 2026-12-22

### Changed

- The model select is always grouped by provider, including when only one
  provider is configured, so a lone provider still shows its section header
  instead of a flat list.

## [0.46.0] - 2026-12-22

### Changed

- Pinned `@moonshot-ai/kimi-code@2.10.2` (`@moonshot-ai/kimi-code-sdk` 0.26.2,
  `@moonshot-ai/agent-core-v2` 0.9.1); the ACP SDK remains at 2.15.0 (schema
  v1.38.0 / v2.0.0-beta.7). The engine now awaits agent readiness before
  admitting prompts, so a client-declared MCP server's tools are ready on the
  first turn; 0.9.1 also keeps Anthropic `redacted_thinking` blocks redacted on
  replay and stops re-reminding the model for description-only tool changes.
  No adapter source changes were required for the pin.

## [0.45.0] - 2026-12-16

### Changed

- Pinned `@moonshot-ai/kimi-code@2.10.1` (`@moonshot-ai/kimi-code-sdk` 0.26.1,
  `@moonshot-ai/agent-core-v2` 0.9.0, `@moonshot-ai/acp-server` 0.0.7); the ACP
  SDK remains at 2.15.0, with `session/rewind` (v1 and v2) still covered by the
  protocol suite and the v1/v2 contract tests.
- Client-declared MCP servers are applied to the active session on 2.10.1, so
  their tools are available on the first turn and `/mcp` lists them connected;
  the frozen-tool-baseline limitation is gone.
- A background command's output reaches its terminal card from the task log:
  while the task runs the adapter polls `getBackgroundTaskOutput`, and reads
  the log once more before `background.task.terminated` closes the card. The
  engine's 2.10.1 direct-file output stops streaming `tool.updated` when a
  command detaches.
- The test home's model context window is raised to 262,144 tokens; 2.10.1's
  longer system prompt exceeds the old 8,192-token window, so every first turn
  auto-compacted before answering. MCP and background-output script assertions
  now check the 2.10.1 behavior (hot-applied MCP tools and task-log output).

### Fixed

- A prompt sent right after `session/cancel` waits for the engine cancel and
  the session's background-task stops before it is submitted. On 2.10.1 the
  engine could otherwise run it as an empty turn ahead of the killed task's
  notification.
- The single-file bundle aliases `jsonc-parser` to its ESM entry: engine
  2.10.1's new MCP JSON editor depends on the CommonJS UMD package, whose
  sibling `require()` calls were left unresolved at runtime.

## [0.44.2] - 2026-12-15

### Fixed

- The goal card now includes the engine's stop reason when a stale
  `goal.updated` snapshot is corrected from `change.status`.

## [0.44.1] - 2026-12-15

### Fixed

- A v1 prompt now carries an adapter-generated prompt id, so the engine's
  `prompt.completed` (a prompt that fails or is blocked before a turn starts)
  settles the pending request instead of being dismissed as another run's,
  leaving the editor on Generating with Stop indefinitely.
- A goal lifecycle event built while another event is dispatching carries the
  intended `change.status` while its snapshot still says `active`; the adapter
  now uses the change status, so a provider-error pause settles the held
  prompt and updates the goal card to `paused`.

## [0.44.0] - 2026-12-14

### Added

- `session/rewind` (ACP 1.25) drops the history from a session cursor on,
  served on v1 and v2. A running turn is cancelled first, as `session/cancel`
  does, and the rewind waits for it to stop before it undoes the turns; the cut
  is then reported with `session_rewound` **before** the response, so the client
  drops the same history the engine did. A cursor the agent never announced is
  `-32602`. AIR's `_session/rewind` keeps its older contract: it answers
  `{rewound:false,reason:'busy'}` instead of cancelling, and `{rewound:true}`
  instead of sending the update.
- Cursors reach v2: a v2 client that declares `session.cursors` now gets
  `cursor_update` (and `session_rewound` when it also declares `session.rewind`)
  instead of having them dropped by the v1 → v2 translation.
- `/status` reports the ACP version the connection serves: `Protocol: ACP v1`,
  or `Protocol: ACP v2 (draft)` for a client on the experimental draft.

### Changed

- The ACP SDK is pinned to `2.15.0` (schema v1.38.0 / v2.0.0-beta.7): session
  titles are stable in it, `quota` pools may carry a `url`, v2's
  `usage_update` `used`/`size` became patch fields, and `-32004 Overloaded`
  joins the error codes.
- A `cursor_update` advertises `capabilities.rewind` only to a client that
  declared the `session.rewind` client capability, as the schema requires;
  `capabilities.fork` is still advertised unconditionally, since a cursor with
  no forkable turn boundary is rejected at `session/fork`.

## [0.43.0] - 2026-12-14

### Added

- `session/set_model` is answered as an alias of `session/set_config_option`
  with `configId: "model"`. Clients that still call it (Zed removed it in
  zed#58308) no longer get `-32601` and fall back to opening a new session to
  change models.

### Changed

- `session/load` of a session this process still holds replays its history from
  the journal (`reloadSession`) instead of the live handle's empty resume state,
  and a busy session reports that its history was not replayed rather than
  passing an empty replay off as a successful load.
- The engine's replay warnings and errors (`replayWarning` / `replayError`) are
  surfaced as notices, and a load that replays nothing for a conversation with
  history is logged as an error, not treated as success.
- A model, thinking or mode change is logged (`acp: config changed`), and a
  rejected change republishes the engine's actual config options so the picker
  never shows a value the engine does not have.
- A detached command's tool card follows its background task: the turn ending no
  longer closes the card, its output keeps streaming, and the card ends with the
  exit code `background.task.terminated` reports.

### Fixed

- v2 sessions send a message's whole-entity update (`user_message`,
  `agent_message`, `agent_thought`) before its first chunk, so a replayed
  history arrives in an order a v2 client can rebuild from (ACP-RESUME-205).
  The first replay that exposed it was the one `session/load` started
  producing after the close fix above.
- `session/close` releases the engine session. A handle left open stayed in the
  SDK's active-session map, so a later `session/load` got it back with an empty
  resume state and replayed no history: reopening a thread after a close — what
  a client does when it rebuilds one, for example around a model switch — showed
  an empty conversation while the session id stayed the same.

## [0.42.0] - 2026-12-10

### Changed

- Pinned `@moonshot-ai/kimi-code@2.10.0` (SDK `0.26.0`, engine `agent-core-v2`
  0.8.0) and `@agentclientprotocol/sdk@2.13.2`. The ACP schema is unchanged
  from 2.13.0 (v1.36.1 / the v2.0.0-beta.5 draft); 2.13.1 and 2.13.2 fix the
  router and the v2 wire shapes.
- **A repeated `initialize` may now move the connection between v1 and v2.**
  Since 2.13.1 the router negotiates a repeat across its versions until
  another request has been sent, so a client that opened v2 can fall back to v1
  on the same connection (and vice versa). A session created after the move
  writes through the route that is actually live, resolved per update instead
  of captured when the session was registered; the app also drops a client when
  its connection closes, so a retired route cannot be written to.
- The v1 app answers a repeated `initialize` that declares no
  `clientCapabilities` (the v2 shape) without replacing what the first
  handshake established — it used to reset every capability to "unsupported",
  which silently disabled e.g. rewind cursors on that connection.

### Fixed

- **Rewind cursors came back with engine 2.10.** 2.10 forwards
  `prompt.submitted` to the SDK host (2.9 dropped it), so a user prompt is
  reported once when the engine accepts it and again as `turn.prompt` when its
  turn begins. Recording the first report as the undo anchor made the second
  look like a duplicate: no `cursor_update` was announced, so `_session/rewind`
  and `session/fork` at a cursor had nothing to point at. The submission is no
  longer an anchor (a prompt may still be queued, or be aborted before its turn
  starts); `turn.prompt` remains the one, as before.
- The protocol suite's repeated-`initialize` cases now assert the router's
  contract instead of assuming one handshake per connection: `-32022` with
  `supported: [1, 2]`, a late v1 repeat answered in place, and a late v2 repeat
  refused with `-32600` while the session keeps working.

## [0.41.3] - 2026-12-09

### Fixed

- **Multi-root workspaces in Zed.** The v1 `initialize` response now advertises
  `sessionCapabilities.additionalDirectories`. Zed gates its other workspace
  roots on that flag, so without it a multi-root project sent only the primary
  `cwd` and showed the "This agent doesn't currently support multi-root
  workspaces" callout. The adapter already honoured the field on `session/new`,
  `session/load` and `session/resume`; now the client is allowed to send it.
- **`/compact` keeps the prompt open until compaction finishes.** The command
  used to answer as soon as the engine accepted the request, which turned
  Zed's Stop control back into the grey send button while compaction was still
  running. The prompt now settles on `compaction.completed` (or
  `cancelled`/blocked), so the client stays in Generating for the whole run; a
  cancel stops the compaction and answers `cancelled`.

## [0.41.2] - 2026-12-08

### Fixed

- **A background task that is still running no longer holds the v1 prompt.**
  Zed derives `Generating` and the Stop button from the pending `session/prompt`,
  and the run was kept open while any background task was unfinished. A command
  started for the session's lifetime — `bash scripts/dev.sh`, `run_in_background`
  with no timeout — never finishes, so the editor stayed on Generating with Stop
  for the rest of the session, and the only way back to the composer was a cancel
  that killed the work. The hold now covers only turns the engine still owes (a
  task that already ended, a queued task notice, a child turn, a subagent, a
  compaction). A running task keeps streaming, the prompt answers at its own
  turn, and the task's result turn is adopted and announced when it arrives.
  Cancel and close still stop the session's tasks.

## [0.41.1] - 2026-12-08

### Changed

- The release workflow writes the GitHub release notes from `CHANGELOG.md` with
  `gh release edit --notes-file` and fails when the tag has no section, so a
  release can no longer carry only the auto-generated "Full Changelog" link. The
  first attempt through the release action left the generated body in place; the
  step is now explicit and re-runnable.

## [0.41.0] - 2026-12-08

The quota snapshot now streams. A client that has asked for the account's quota
receives `quota/status_update` when it changes, instead of polling
`quota/status`.

### Added

- **`quota/status_update`**: after a turn ends — a model call is what consumes
  quota — the connection re-reads the managed account and pushes the full
  snapshot when it differs from the one the client holds. Reads are throttled to
  one per minute and coalesced with a pending turn, a failed read pushes nothing
  (an empty snapshot would wipe what the client shows), and a snapshot the client
  just received from `quota/status` is never repeated.

### Changed

- Pushes are gated on the client having called `quota/status` at least once: a
  client that never asks is not assumed to know the method. Without that gate the
  ACP TCK, pinned to the spec revision before quota, reports the unsolicited
  notification as a mandatory schema violation — which is how the gate was found.
- `SessionBridge` gained an `onTurnEnded` hook; `registerSession` uses it to
  refresh the connection-level quota channel, so the session machinery stays
  unaware of connection notifications.

## [0.40.0] - 2026-12-08

The managed account's quota is now available to ACP clients (ACP 2.13).

### Added

- **`quota/status`** on v1 and the v2 draft, advertised through the `quota`
  capability: the plan's 5-hour, weekly and monthly windows as meters with
  `usedPercent`, their ISO 8601 window and reset time, plus the booster wallet
  (balance as `remaining`, monthly spend cap as `used`/`limit` when enabled).
  An unreported window is left out rather than zeroed; 85 % and up is `warning`,
  100 % and up is `exceeded`, and a pool is `exhausted` once a meter is.
- An account with no managed quota (a custom API key, a signed-out session)
  answers `pools: []`; the snapshot is cached for 30 s and bounded to 8 s so a
  polling client cannot hammer the account API.

### Fixed

- A download that dropped mid-transfer no longer aborts `install.sh` /
  `install.ps1`: both retry (`curl --retry 5 --retry-all-errors`,
  `wget --tries=5`, a retry loop around `Invoke-WebRequest`).
- The TCK's one advisory finding against the pinned spec (`ACP-EXT-202`, the
  `quota` capability seen as an unknown v2 root key) is recorded in
  `docs/testing.md` with the reason it clears when the TCK pin moves.

## [0.39.1] - 2026-12-08

### Fixed

- A prompt submitted while the engine still owed a turn was answered by that
  turn: the engine queues the prompt behind whatever it is running, so the next
  `turn.ended` could belong to a task's completion notification rather than to
  the request. The run now settles only on a turn of its own prompt (its origin
  is a user prompt, or its prompt id matches and the run has not had a turn yet),
  and otherwise waits for its own turn behind a bounded grace.
- pnpm's modules-purge confirmation is answered by the build scripts, so
  typecheck/test/build/native no longer abort with
  `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` in a non-interactive shell.

## [0.39.0] - 2026-12-08

### Changed

- Pinned `@moonshot-ai/kimi-code@2.9.1` (provider/tool-call fixes, no ACP surface
  change) and `@agentclientprotocol/sdk@2.13.0` (schema v1.36.1 and the
  v2.0.0-beta.5 draft: quota types, `quota/status`, `-32003 Quota exceeded`, and
  stabilised v2 auth-state shapes). No adapter code change was required; the
  wire-contract tests and the TCK confirmed both.

## [0.38.2] - 2026-12-08

### Fixed

- `install.sh` / `install.ps1` resolve the latest release from the
  `releases/latest` redirect instead of the GitHub API, whose per-IP limit (60
  requests an hour) a shared address reaches quickly; the API call remains as the
  fallback. An install now works with no API quota at all.

## [0.38.1] - 2026-12-08

### Added

- `/status` names the build that answered it — `(standalone)` for a release
  binary, `(node <main.mjs>)` for the npm bundle — so a screenshot says which of
  the two agents is running.

### Fixed

- README documents how to tell this adapter from the official `kimi acp` when
  both are installed ("Which agent am I talking to?"), with the checks that
  resolve the mix-up on Windows.

## [0.38.0] - 2026-12-08

### Added

- **Skills are advertised as `$name`**, the way Codex spells them, so the command
  menu tells them apart from the product's `/commands`. A prompt may invoke one as
  `$name args` or `/$name args`; a bare `/name` still activates a skill of that
  name, so prompts written before the change keep working.
- **Cross-platform installers**: `scripts/install.sh` (Linux and macOS, into
  `~/.local/bin`) and `scripts/install.ps1` (Windows, into the per-user
  `%LOCALAPPDATA%\Programs\kimi-acp`), both verifying the published SHA-256
  before installing and printing the one `PATH` line still needed.

## [0.37.0] - 2026-12-03

### Added

- Standalone executables: Node single executable applications built per platform
  (Linux/macOS/Windows × x64/arm64), published with a digest, so the agent runs
  without Node on `PATH`. The npm tarball stays self-contained and no longer
  carries any part of the official distribution.

### Changed

- The Zed integration is a **custom agent** configuration (`agent_servers`,
  `type: "custom"`) instead of a synced registry package; the script that rewrote
  a registry install, its path resolution and its tests are gone.

### Fixed

- Adapters for Kimi Code CLI 2.9.0: a turn that fails after it started answers
  `session/prompt` with its error instead of `end_turn`; a card with no terminal
  streams its tool's live output; model-retry progress is reported; `session/load`
  replays only what the user typed (skills as `/name args`, shell commands as
  `$ command` plus output, file tool calls with locations, failed/stopped turns
  as one line); the mode picker follows the engine's own plan-mode changes; an
  approval carries the whole command and its directory and is sent after the card
  for the call.
- Client-declared stdio MCP servers are attached to the session that uses them
  and declare `environment_id: "local"`, which 2.9.0 requires; the frozen tool
  baseline's effect on their tools is documented.
- Node floor raised to 24.16.0, and pnpm is spawned through the shell on Windows
  where it is a `.cmd` shim.

## Earlier releases

0.1.0 – 0.36.x are recorded in the git history and in
`docs/protocol-coverage.md`.
