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
