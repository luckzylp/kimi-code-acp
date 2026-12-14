# kimi-code-acp

An independent [ACP](https://agentclientprotocol.com) agent for `@moonshot-ai/kimi-code`,
built on the upstream SDK at a **pinned tag** — no patches and no fork of their `acp` mode.

Design: [`docs/adr/0001-run-model-and-projection.md`](docs/adr/0001-run-model-and-projection.md).
Protocol coverage: [`docs/protocol-coverage.md`](docs/protocol-coverage.md).
Release notes: [`CHANGELOG.md`](CHANGELOG.md).

## Why not the built-in `acp` mode

Its session maps one `session/prompt` to one engine turn and drops the events of
turns no prompt owns, so goal continuations, swarm members and late background
notifications run dark. Fixing that inside their file lands in the same
functions that already carry eight local patches. See the ADR's alternatives.

## No upstream patches

The adapter is self-contained in `packages/kimi-code-acp`. `vendor/upstream` is a
disposable copy of the pinned tag (untracked, rebuilt by
`node scripts/upstream.mjs`) and is never edited; `npm run check:boundary`
fails if vendor/ becomes tracked, drifts from the pinned version, or if adapter
sources import into it. Nothing in the
upstream tree is edited: the adapter is compiled beside it and shipped on its
own.

## Install

One script per platform family, both reading the release assets and both
verifying the published checksum before anything lands on disk.

**Linux and macOS**

```sh
curl -fsSL https://raw.githubusercontent.com/luckzylp/kimi-code-acp/main/scripts/install.sh | sh
```

**Windows** (PowerShell, no administrator rights)

```powershell
irm https://raw.githubusercontent.com/luckzylp/kimi-code-acp/main/scripts/install.ps1 | iex
```

| Platform | Install directory | Why |
| --- | --- | --- |
| Linux | `~/.local/bin` (or `$KIMI_ACP_INSTALL_DIR`) | the per-user `bin` directory of the XDG layout, where `uv`, `pipx` and `cargo`-style installers land |
| macOS | `~/.local/bin` (or `$KIMI_ACP_INSTALL_DIR`) | same convention; a system-wide prefix (`/usr/local/bin`, `/opt/homebrew/bin`) needs root and belongs to a package manager |
| Windows | `%LOCALAPPDATA%\Programs\kimi-acp` | the per-user Programs directory VS Code, the GitHub CLI user install and most modern Windows CLIs use — no elevation |

Neither directory is added to `PATH` behind your back: the script prints the one
line that does it for your shell, and stops. Then:

```sh
kimi-acp --version
```

Options (the `KIMI_ACP_*` environment variables are the same knobs):

```sh
sh scripts/install.sh --version 0.42.0     # a specific release (default: latest)
sh scripts/install.sh --dir ~/bin          # somewhere else
sh scripts/install.sh --dry-run            # print the plan, change nothing
```

```powershell
.\install.ps1 -Version 0.42.0 -Dir "$env:USERPROFILE\bin" -DryRun
```

The installers fetch `kimi-acp-<target>.zip` plus its `.sha256` from the release,
reject anything whose digest does not match, unpack the executable, and leave it
mode 755 on Unix. Every release carries one archive for
linux/darwin/win32 × x64/arm64; the table of assets is in
[Installable artifact](#installable-artifact). To uninstall, delete the
executable.

## Install into Zed

Zed starts an external agent from a command you configure: **Settings → AI →
External Agents → Add Agent → Custom**, or the same entry in
`~/.config/zed/settings.json` (`%APPDATA%\Zed\settings.json` on Windows,
`~/.zed/settings.json` on macOS unless you use the app bundle):

```json
{
  "agent_servers": {
    "kimi-code-acp": {
      "type": "custom",
      "command": "/home/you/.local/bin/kimi-acp",
      "args": [],
      "env": {}
    }
  }
}
```

`command` is the executable itself — the native build below, or `node` with
the bundled `main.mjs` as its argument:

```json
{
  "agent_servers": {
    "kimi-code-acp": {
      "type": "custom",
      "command": "/usr/bin/node",
      "args": ["/home/you/src/kimi-code-acp/packages/kimi-code-acp/dist/main.mjs"],
      "env": {}
    }
  }
}
```

Nothing else is registered: the agent speaks ACP on stdio and the editor
launches it, so there is no npx cache to populate and no registry package to
keep in sync.

### Without the installer

Every release also publishes the archives directly, for a machine that should
not run a script:

| Platform | Asset |
| --- | --- |
| Linux x64 | `kimi-acp-linux-x64.zip` |
| Linux arm64 | `kimi-acp-linux-arm64.zip` |
| macOS Intel | `kimi-acp-darwin-x64.zip` |
| macOS Apple silicon | `kimi-acp-darwin-arm64.zip` |
| Windows x64 | `kimi-acp-win32-x64.zip` |
| Windows arm64 | `kimi-acp-win32-arm64.zip` |

Each zip ships a `.sha256` beside it. Unzip, make it executable, and point
`command` at it:

```sh
unzip kimi-acp-linux-x64.zip -d ~/.local/bin
chmod +x ~/.local/bin/kimi-acp
sha256sum -c kimi-acp-linux-x64.zip.sha256   # optional, in the zip's directory
~/.local/bin/kimi-acp --version
```

On macOS the executable is ad-hoc signed by the build, not notarized: if
Gatekeeper refuses it, `xattr -d com.apple.quarantine ~/.local/bin/kimi-acp`
or allow it once in System Settings → Privacy & Security.

Build it locally with `node scripts/native.mjs` (the result lands in
`build/native/bin/<platform>/`); CI builds the same thing for the six targets
in the `native` job.

### Which agent am I talking to?

Two agents can be installed side by side: this adapter, and the official
`kimi acp` that Zed's agent registry runs under the name **Kimi Code**. They
answer `/status` differently, which is the quickest way to tell them apart:

```
Adapter: kimi-code-acp 0.44.0 (standalone)     # this adapter
Protocol: ACP v1
Model: smitai/deepseek-flash
Thinking: medium
Permission: manual
Plan mode: off
Swarm mode: off
Context: 0 / 1,000,000 tokens (0%)
```

```
Session: session_eeb8e26f-…                    # the official kimi acp
Model: smitai/deepseek-flash (thinking: on)
Mode: default
Working directory: E:/cbn_project/…
```

If a session shows the second block, the editor is running the registry agent,
not this one — no configuration of this adapter is involved. Check, in order:

1. **Name the entry something else.** A key in `agent_servers` that collides
   with the registry agent (`"Kimi Code"`) merges or overrides it; use
   `"kimi-code-acp"` as above.
2. **Point `command` at the file you installed.** Windows:
   `%LOCALAPPDATA%\Programs\kimi-acp\kimi-acp.exe` — in JSON either
   `C:\\Users\\you\\AppData\\Local\\Programs\\kimi-acp\\kimi-acp.exe` or
   `C:/Users/you/AppData/Local/Programs/kimi-acp/kimi-acp.exe`. A bare
   `kimi-acp` only works if the *editor's* environment has the directory on
   `PATH`, and a GUI started before the install may not.
3. **Confirm the binary first, outside the editor:**
   ```powershell
   & "$env:LOCALAPPDATA\Programs\kimi-acp\kimi-acp.exe" --version
   ```
   It must print `kimi-acp 0.42.0`; `--help` documents `kimi-acp login`.
4. **Pick the agent in the panel** by the name from step 1 (Zed shows one entry
   per `agent_servers` key).

`/status` reports the executable the answer came from as `(standalone)` for a
release binary and `(node <main.mjs>)` for the npm bundle, so a screenshot is
enough to say which of the two is installed. It also names the ACP version the
connection serves (`Protocol: ACP v1`, or `v2 (draft)` for a client on the
experimental draft) — the one thing about a session that the model's own status
cannot answer.

## Custom API key

The engine takes a fully custom endpoint and key from the environment, and the
adapter passes the environment through unchanged:

```sh
KIMI_MODEL_NAME=my-model \
KIMI_MODEL_API_KEY=sk-... \
KIMI_MODEL_BASE_URL=https://api.example.com/v1 \
KIMI_MODEL_PROVIDER_TYPE=openai \
KIMI_MODEL_MAX_CONTEXT_SIZE=128000 \
kimi-code-acp
```

This overrides the configured default model for the whole process (the provider
type may be `openai`, `anthropic`, `kimi`, `google-genai`, `openai_responses`,
`bedrock` or `vertexai`). The equivalent persistent form is a provider and a
model alias in `config.toml`:

```toml
[providers.custom]
type = "openai"
baseUrl = "https://api.example.com/v1"
apiKey = "sk-..."

[models.my-model]
provider = "custom"
model = "my-model"
maxContextSize = 128000
defaultModel = "my-model"
```

The protocol suite pins the environment route end to end: the provider receives
`Authorization: Bearer <key>` on the model request.

### Session titles

A new session shows a fallback from its first prompt and is titled once, after
the first turn ends. By default the one request goes to the model the session
is using; `KIMI_ACP_TITLE_MODEL` names another model for it, e.g. a cheaper
one. The request carries the first prompt (≤800 UTF-8 bytes) plus the final
assistant text of that turn (≤300 characters); a cancelled or failed first turn
falls back to the prompt alone. The title request is configured through
environment variables, so the adapter never reads or writes the engine's
`config.toml` for it:

```sh
KIMI_ACP_TITLE_ENABLED=true                    # default: follows auto_session_title
# KIMI_ACP_TITLE_MODEL=deepseek/deepseek-chat  # optional; a configured [models] alias.
                                               # default: the session's current model
KIMI_ACP_TITLE_MAX_INPUT_BYTES=800
KIMI_ACP_TITLE_MAX_OUTPUT_TOKENS=512           # a ceiling, not a spend — see below
KIMI_ACP_TITLE_TIMEOUT_SECS=15
```

A malformed value is ignored and the default applies. `KIMI_ACP_TITLE_MODEL`
must name an alias that exists in the engine's own `config.toml`
(`[models.<alias>]`); an unknown alias is ignored with a warning and the
session's model is used, so a typo never titles with an unintended model. Only
the adapter's knobs live in the environment.

The prompt asks for a **short, complete** title — ideally 28 characters or
fewer, never more than 36, in the user's own language. It must state an action
and its object (not a bare noun or a list of keywords); validation drops a
dangling connector and refuses to fit a title by cutting a word. It carries one
English and one Chinese example, strips leading politeness (`Please`, `Help
me`, `请`, `帮我`, `麻烦`), and tells the model that the assistant excerpt only
clarifies the task. `max_output_tokens` only caps the answer; a model that follows instructions
emits ~20 tokens and stops whatever the cap. The cap matters for reasoning
models, which spend their first tokens thinking — a 32-token cap left deepseek
returning an empty answer every time, so the default leaves room for a short
reasoning pass. `/title <text>` sets a title outright; `/title` with no
argument generates one from the first prompt on request.
`auto_session_title = false` (or `KIMI_ACP_TITLE_ENABLED=false`) turns only the
automatic generation off.

A signed-in Kimi account's managed model has no key the adapter could send, so
for that one model the title request goes through the engine's own generator
instead of a direct HTTP call — still a single completion on the session's
model. With a completed first turn it asks for the engine's `first_turn`
excerpt (user + answer); otherwise it asks for `user_prompts`. The budget keys
above describe the direct request: the managed path uses the engine's own
excerpt (1000 characters) and 200-character title cap, which the adapter then
shortens to 36. Every other provider is asked directly.

## Status

**M2 — usable ACP agent with sessions and the client's session surface,
verified end to end.** Present today:

- `initialize`, `session/new`, `session/load`, `session/resume`,
  `session/fork`, `session/list`, `session/delete`, `session/close`,
  `session/prompt`, `session/cancel`
- **history replay** on load: the persisted context becomes the same updates a
  live turn produces, with injected reminders (`<system-reminder>`,
  `<task-notification>`) stripped and engine-started turns introduced by the
  same one-line note they get live
- **session titles**: a new session shows a zero-token fallback (first
  meaningful line/clause, at most 36 characters) at its first prompt, then
  spends one non-streaming completion with the session's own model after the
  first turn ends. That request carries the first prompt (≤800 UTF-8 bytes)
  plus the final assistant text of the turn (≤300 characters); a cancelled or
  failed turn titles from the prompt alone. It asks for a short, complete title
  (an action plus its object; ideally ≤28 characters, never more than 36, in
  the user's language; no mid-word cuts), with no tools, no subprocess and no
  retries; the answer is validated, persisted through the engine, and published
  as `session_info_update`. A managed-OAuth model is asked through the
  engine's generator, since the adapter cannot send its token itself. The
  title is then frozen — later prompts never regenerate it — and a failure
  leaves the fallback in place. `auto_session_title = false` (or
  `KIMI_ACP_TITLE_ENABLED=false`) turns automatic titles off; `KIMI_ACP_TITLE_MODEL` can
  name another model alias (the session's current model otherwise), and `KIMI_ACP_TITLE_MAX_INPUT_BYTES`,
  `KIMI_ACP_TITLE_MAX_OUTPUT_TOKENS` and `KIMI_ACP_TITLE_TIMEOUT_SECS` tune the call. `/title <text>` sets a
  title outright, `/title` with no argument generates one on request, and
  `session/set_title` / the AIR `_session/rename` behave the same; a title the
  user sets is final and cancels any generation still in flight. Restored and
  forked sessions keep their stored title and never auto-generate. The engine's
  prompt-derived placeholder is never published. `sessionCapabilities`
  advertises list/delete/fork/resume/close/title and `additionalDirectories`
- **session surface**: model / thinking / mode config options,
  `session/set_config_option`, `session/set_mode`, skills advertised as slash
  commands, `usage_update` after setup, during a turn, at turn end and after
  compaction, and `session_info_update` from a generated, user-set or restored
  title
- **prompt content**: text, images (attached to the engine's media store),
  `resource_link` files read on the host and inlined, and embedded resources
- **cancellation everywhere**: a run, and a permission dialog left open when the
  client cancels, both settle as `cancelled`
- **login**: `kimi-code-acp login` runs the device-code flow in a terminal and is
  advertised as ACP's `terminal` auth method, so a client can start it from its
  sign-in UI; `authenticate` / `logout` are handled too
- **activity the engine does not express as tool calls**: `TodoList` becomes
  the session's `plan`; goals, subagents and compaction become synthetic cards
  and one-line notices (`src/activity.ts`, unit-tested)
- **protocol-level cancel**: `$/cancel_request` cancels the request it names,
  as clients that drop a request expect; `additionalDirectories` is advertised
  and honoured on `session/new`, `load` and `resume`, so a multi-root client
  passes every workspace root instead of showing its single-root callout
- **providers**: `providers/list` on both v1 and v2 reports the engine's
  configured providers; `providers/set|disable` are rejected (the engine has no
  safe live provider-write surface for an agent)
- **client MCP servers**: `session/new`, `session/load`, `session/resume` and
  `session/fork` `mcpServers` (stdio / HTTP / SSE) are
  registered as session-local engine servers and become callable tools; because
  the engine snapshots the tool list at session start, they are seeded through a
  bootstrap session that stays alive with the ACP session
- **MCP-over-ACP**: a v2 client that declares an ACP-transport MCP server
  (`type: "acp"`, `serverId`/`requestId`) is reached through
  `kimi-code-acp mcp-bridge`, a stdio proxy the engine spawns; the proxy's
  messages travel over `mcp/message` through `McpOverAcpCaller`, and the tunnel
  disconnects with its session
- **ACP v1 and v2**: one connection routes on the client's `initialize` —
  v1 gets today's surface, v2 (experimental draft) gets `auth/login`,
  `providers/list`, the v2 update vocabulary (`tool_call_update`,
  `plan_update`, native `terminal_update` / `terminal_output_chunk`, explicit
  `state_update` running/idle) and a `session/prompt` acceptance receipt with a
  `messageId`; both share the same engine session machinery
- **prompt suggestions**: after each turn the engine predicts the user's next
  prompt and it is published as `prompt_suggestions_update` — gated on the
  client advertising `session.promptSuggestions` and on the engine's
  `prompt_prediction` experiment (`KIMI_CODE_EXPERIMENTAL_PROMPT_PREDICTION=1`)
- **compaction updates**: clients that declare `session.compaction` get
  `compaction_update` in_progress/completed/cancelled/failed updates instead of
  transcript lines; `/compact` answers only when the compaction finishes, so a
  v1 client keeps its Stop control on screen for the whole run
- **structured notices**: engine errors, warnings and failed slash commands are
  sent as ACP `notice` updates when the client declares `session.notices`
  (always on v2), and as transcript messages otherwise
- **cursors and rewind**: clients that declare `session.cursors` get a
  `cursor_update` per user prompt (live prompts anchor after the previous
  entity, replayed ones before the message); `session/rewind` drops the message
  and everything after it by undoing one engine turn per dropped message —
  cancelling a running turn first, then reporting the cut with `session_rewound`
  before it answers — and a cursor offers `rewind` only to a client that also
  declares `session.rewind`. AIR's `_session/rewind` keeps its older contract:
  `{rewound:false,reason:'busy'}` mid-run instead of cancelling, and unknown
  cursors are rejected on both
- **subagent sessions**: a client that declares `subagents` (Zed's acp-beta
  flag) gets `subagent_update` for each child (title, description, inherited
  cwd, running/idle state) and the child's text on its own session id; the
  child never settles the parent's turn or speaks as the parent
- **AIR session index**: `_session/batch_get`, `_session/list/subscribe` /
  `unsubscribe`, and `_session/list/changes` (create, rename, delete, turn
  end); archive/unarchive stay unimplemented (no SDK surface)
- **AIR extensions**: a client that declares `_meta.jetbrains.air` gets the AIR
  capability meta, the goal payload on session info updates
  (`_meta.jetbrains.air.goal`, cleared with `null`), and `_session/rename`.
  Archive/unarchive, native subagent sessions and the exact-git-patch diff form
  are not wired yet (the public SDK exposes no archive mutation, and the other
  two need child-agent routing / a patch generator).
- **goal control**: the AIR `_session/goal` extension (`set` / `clear`) drives the
  engine's goal and keeps the goal card in sync with `/goal`
- **steering and queueing**: the `_session/steering` extension answers
  `injected` for a running turn, starts a detached turn when idle, or reports
  `promptRequired` to clients that own the fallback; a `session/prompt` that
  arrives mid-run is queued behind the running turn (the engine runs it as the
  next turn) and its response carries that turn's own stop reason — never a
  placeholder
- **slash commands unlike the TUI**: only goal (status/pause/resume/cancel/create),
  swarm, tower, compact, status, usage, title, undo, tasks, mcp, init, plus
  session skills, advertised as `$name` (Codex's spelling) so the menu tells
  them apart from the product's `/commands` — the client's pickers own model/effort/mode, `logout` is the
  ACP request, and `/help`, `/plugins`, `/add-dir` are internal. Removed
  commands (`/model`, `/effort`, `/plugins`, `/permission`, `/logout`, `/help`,
  `/plan`, `/yolo`, `/auto`) are plain text if typed
- **`terminal_output_delta`**: clients that append chunks get deltas; others get
  `terminal_output`
 - the **run** model: engine 2.9 runs a prompt as one turn (model steps and
   tool calls are steps inside it), so a prompt settles when its turn ends, with
   `end_turn` / `cancelled` / `refusal` mapped from the turn's reason. A command
   the turn moved to the background at its timeout keeps running. A **v1**
   client (Zed) derives its generating/Stop state from the pending prompt, so
   the run stays open until the turn that reports the task's result: the client
   keeps Stop and queue-send for the whole wait. A **v2** client reports
   foreground state explicitly, so it settles at the turn end and gets the
   result as an engine turn with one note. A turn the engine starts with no
   request is adopted as a run, so a prompt sent then is steered and a late
   Stop still has something to cancel. Only a goal run outlives its turns.
   Cancel and close stop the session's background tasks even after their prompt
   settled. A turn that fails after it started answers that prompt with the
   reason — `authRequired` for a sign-in problem, otherwise `-32603` carrying
   the engine's code — instead of looking like a turn the model chose to end.
- coalesced `agent_message_chunk` / `agent_thought_chunk` streaming with one
  `messageId` per message, through a single ordered outbox
- **tool cards**: title/kind/status, `rawInput`/`rawOutput`, diff content,
  locations for readable files, streamed argument updates; a command's card is
  its display terminal (the client renders the output in it), a card with no
  terminal streams the tool's live output (latest 50,000 characters, at most
  one update per 250 ms) and then gets the result as fenced text so it reads
  like the command
- **shadow terminals**: the engine runs the command; the client creates a
  display terminal from `_meta.terminal_info` and receives
  `_meta.terminal_output` chunks and `_meta.terminal_exit`. No `terminal/*`
  reverse RPC exists, so a dropped client terminal cannot pin a turn
- **`quota/status`**: the managed Kimi account's plan windows (5-hour, weekly,
  monthly) and booster wallet as ACP quota pools, so an editor can show how
  much of the plan is left; an account with a custom API key answers with an
  empty snapshot, and a `quota/status_update` follows a turn when the snapshot
  actually changed — for clients that asked for the quota at least once
- **permissions**: `session/request_permission` with approve-once /
  approve-for-session / reject, mapped onto the engine's approval handler; the
  dialog is shown after the card for the call, and names the whole command, its
  working directory and the file it touches
- **elicitation**: AskUserQuestion becomes one `elicitation/create` form for
  all of its questions (titled options, multi-select, a per-question Other
  field) when the client supports forms; without it the question is dismissed
  and the model can ask in prose
- client capability negotiation (`terminal_output`, `terminal_output_delta`,
  `elicitation.form`, `fs.*`), read once at `initialize`

**Client-supplied MCP servers** are accepted and connected, but 2.9.0 freezes
the loop's tool list when a session starts, so a server declared on a live
session is announced in a reminder rather than added as a top-level tool; a
model with `dynamically_loaded_tools` loads it with `select_tools`, others can
only reach it by starting a session that has it from the beginning (which the
public SDK does not allow us to seed). See
[`docs/protocol-coverage.md`](docs/protocol-coverage.md).

## Prerequisites

- **node >= 24.16.0** (the upstream `engines.node`). The scripts pick a suitable
  fnm node automatically when the shell's node is too old.
- **pnpm 10.33.0** (the upstream `packageManager`). Taken from the corepack
  cache when present, otherwise `pnpm` on PATH.
- Network on the first run (the tag tarball and the dependency store).

## Commands

```sh
node scripts/upstream.mjs   # fetch the pinned tag into vendor/upstream and install
node scripts/typecheck.mjs  # type-check the adapter inside the upstream workspace
node scripts/build.mjs      # build dist/main.mjs and copy it back
node scripts/smoke.mjs      # ACP handshake + session/new against the real engine
node scripts/e2e.mjs        # turn, stream, cancel, tool card, shadow terminal
node scripts/pack.mjs       # publishable tarball, verified by handshake
node scripts/native.mjs     # standalone executable for this platform
sh scripts/install.sh --help            # the Linux/macOS installer
pwsh scripts/install.ps1 -?             # the Windows installer
```

Signing in, once the bundle is installed:

```sh
kimi-acp login                                    # the native executable in PATH
node packages/kimi-code-acp/dist/main.mjs login   # or the bundle, under Node
```

`npm run verify` runs typecheck, unit tests, build, smoke, e2e, the protocol
suite and the pack check in order. The unit suite includes **wire-contract tests**: every
v1 and v2 update the adapter can emit is parsed by the ACP SDK's own zod
schemas, so a shape drift fails the build instead of a client.

`npm run test:protocol` runs **one case per client-visible behaviour** —
handshake capabilities, session lifecycle (new/list/load/resume/fork/delete/close),
prompts (text/image/resource/cancel/steering), permissions (approve, approve
for session, reject, cancel-in-dialog), shadow terminals, declared and
client-hosted MCP servers, goal control, config options and modes, reload after a rewind, concurrent
sessions, workspace skills, every
supported TUI command with normal and failing arguments, and the v2 draft —
121 cases against a real engine and a fake provider. The expectations come from Zed's client
([`docs/zed-acp-behavior.md`](docs/zed-acp-behavior.md)), so the suite doubles
as a record of what the client actually needs.

## Installable artifact

`node scripts/pack.mjs` produces what a client installs:

```
build/moonshot-ai-kimi-code-acp-<version>.tgz  the publishable tarball
build/npm-package/                             the staging directory `npm pack` reads
build/install-check/                           a throwaway install of that tarball
```

The bundle is self-contained: the engine and the SDK are compiled into
`dist/main.mjs`, so the package has no runtime dependencies and installs as one
directory under `node_modules/@moonshot-ai/` plus the `.bin` shim. It does not
carry any part of the official `@moonshot-ai/kimi-code` distribution — packing
installs the tarball into a scratch project and speaks ACP to the installed
copy to prove that.

`node scripts/native.mjs` turns the same sources into the standalone executable
described above: one CommonJS bundle, a Node SEA blob, and a copy of the Node
binary with the blob injected, zipped with its digest under
`build/native/artifacts/`.

Both protocol versions sit behind that one command on the same
`@agentclientprotocol/sdk@2.13.2`: v1 uses the **unstable** entry — a superset of
stable that carries prompt suggestions, providers and session fork — and v2
uses `experimental/v2/unstable`, the draft surface of the same release. The
2.13 router negotiates both versions on one connection, and a repeated
`initialize` may move the connection to the other version until another request
has been sent.

A warm pnpm store cuts a cold install from tens of minutes to seconds:

```sh
KIMI_PNPM_STORE_DIR=/path/to/store node scripts/upstream.mjs
```

## Layout

```
packages/kimi-code-acp/       the adapter — the only source in this repository
  src/agent.ts           ACP surface: initialize, session/new, prompt, cancel
  src/session.ts         run model + streaming + outbox
  src/coalesce.ts        text coalescing
  src/outbox.ts          one ordered FIFO per session, no per-update timeouts
  src/capabilities.ts    what the client said it can render
  src/tool-calls.ts      tool cards, diff/locations, shadow terminals
scripts/upstream.mjs     fetch + install the pinned upstream tag
scripts/workspace.mjs    copy the adapter into the upstream workspace, collect the bundle
scripts/toolchain.mjs    resolve the pinned node/pnpm
scripts/pack.mjs         publishable tarball, verified by installing and speaking ACP
scripts/native.mjs       standalone executable for this platform (Node SEA)
scripts/install.sh       installer for Linux/macOS (release asset + checksum)
scripts/install.ps1      installer for Windows (release asset + checksum)
scripts/smoke.mjs        handshake smoke
scripts/e2e.mjs          turn, cancel, tool card, shadow terminal end-to-end
scripts/lib/             ACP stdio client, fake provider, throwaway home
upstream.json            the tag pin
```

## How the build works

`packages/kimi-code-acp` depends on `@moonshot-ai/kimi-code-sdk`, which is
`private: true` in the monorepo and cannot be installed from npm. So the
adapter is compiled **inside the upstream workspace**, against the tag in
`upstream.json`:

1. `scripts/upstream.mjs` extracts the tag into `vendor/upstream` (gitignored)
   and installs it with its own lockfile.
2. `scripts/build.mjs` copies the adapter into
   `vendor/upstream/packages/kimi-code-acp` — pnpm does not accept a **symlinked**
   directory as a workspace package — installs so the workspace links the SDK,
   runs `tsdown`, and copies `dist/` back.

Nothing of the upstream source is committed: the tag is the only pin, and the
adapter is the only source.