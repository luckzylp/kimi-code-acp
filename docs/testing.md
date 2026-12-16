# Testing the adapter

Six layers, all reproducible from a clean checkout after `node scripts/upstream.mjs`:

| Layer | Command | What it proves |
|---|---|---|
| unit (vitest) | `node scripts/test.mjs` | pure projections: run model, tool cards, replay, commands, titles, v2 translation, wire-contract shapes |
| end-to-end | `node scripts/e2e.mjs` | one real agent process per scenario: handshake, terminals, permissions, MCP (stdio and ACP transport), steering, config, v2 |
| protocol suite | `node scripts/protocol-suite.mjs [filter]` | the full ACP surface against a real engine and a fake provider, as Zed and AIR send it |
| ACP TCK | `npm run tck` | the official external conformance suite for v1 and v2; both must be CONFORMANT |
| native build | `node scripts/native.mjs` | the standalone executable answers `--version`/`--help`; `KIMI_ACP_BINARY=<exe> node scripts/smoke.mjs` (and `e2e.mjs` on CI's linux-x64) proves the same ACP surface out of the single executable application, including the `mcp-bridge` re-entry |
| release installer | `sh scripts/install.sh --base-url <dir> --dir <tmp>` | the archive a user downloads installs itself: target detection, checksum verification, mode 755, and a binary that runs |

`npm run verify` runs typecheck → unit → build → smoke → e2e → protocol suite → pack.
The native build is its own step (it needs no extra tooling, only time): CI runs it on six
platforms and smokes the executable there.
The TCK needs `uv` and the TCK checkout, so it runs as its own command and CI job.

## The protocol suite

Each case starts a fresh agent (fake `KIMI_CODE_HOME` with one OpenAI-protocol
model pointed at a fake provider), drives it over stdio JSON-RPC, and asserts
the notifications and responses. A filter is a regular expression matched
against the case name:

```sh
node scripts/protocol-suite.mjs 'rewind'
node scripts/protocol-suite.mjs 'v2'
```

The cases are grouped in `scripts/protocol-suite.mjs` by area (handshake,
session lifecycle, prompt, permissions, terminals, MCP, goal, cursors/rewind,
notices/compaction, AIR extensions, config/modes, commands, v2, transport
robustness). Current count: **133 cases**.

Expected values are derived from the ACP v1/v2 schemas (the emitted payloads
are parsed with the SDK's zod schemas in the contract tests) and from Zed
1.29.3's client code, documented with source references in
`docs/zed-acp-behavior.md`.

## The ACP TCK

The official [acp-tck](https://github.com/agentclientprotocol/acp-tck) drives the built bundle
as a stdio subprocess, one fresh agent per case. `node scripts/tck.mjs` clones the checkout
pinned in the script, installs it with `uv`, starts a fake provider and a throwaway
`KIMI_CODE_HOME`, and runs v1 and v2. Reports land in `build/acp-tck/`.

```sh
node scripts/build.mjs
npm run tck                     # v1 + v2
npm run tck:v2                  # one suite
node scripts/tck.mjs --suite 2 --filter prompt
```

Both suites must report `VERDICT: CONFORMANT`. A filtered run is judged by the selected
requirements (no `FAIL`), not by the TCK's `NOT_TESTED` verdict. See `AGENTS.md` for the
triage rules; the in-repo protocol suite should keep a case for every behavior the TCK
exercises.

## Triage

A failing case is one of two things:

1. **The adapter is wrong.** Fix the implementation, rebuild, rerun the case,
   then the whole suite.
2. **The assertion is wrong.** Only when the protocol or the client's contract
   says otherwise — Zed's source and the SDK schema are the reference. Record
   the reason in the commit message (for example: the engine answers
   approve-for-session per approval rule, so the case repeats the same
   command; a malformed MCP server is rejected by the schema, so the case
   expects a rejection and a *valid but failing* server for the tolerance
   path).

Never weaken an assertion to make a case pass.

## Known gaps

- `authenticate` with the login method opens a device flow in a terminal and
  needs the network; only the unknown-method path and `logout` are covered.
- Plugin commands are covered at the adapter boundary (unit test of
  `pluginSlashCommands`); end-to-end discovery through the engine's plugin
  registry is not, because installing a plugin exercises the engine's installer
  rather than the adapter.
- The AIR archive/unarchive, native subagent sessions and exact-git-patch diff
  forms are not implemented (see `docs/protocol-coverage.md`).
- One **advisory** v2 requirement fails against the pinned TCK: `ACP-EXT-202`
  reports `capabilities.quota` as an unrecognized root key. The check is
  generated from the spec snapshot the TCK pins (spec `3ea94133`), which predates
  the quota capability; the SDK's own schema (v1.38.0 / v2.0.0-beta.7) defines
  `quota` on `AgentCapabilities`, and both suites still report **CONFORMANT**.
  The finding clears when `scripts/tck.mjs` moves to a TCK revision built from
  the newer spec — dropping the capability from the v2 handshake meanwhile would
  hide a method the adapter implements.
- `session/rewind` and `session_rewound` (ACP 1.25) are not in the pinned TCK
  either, for the same reason: spec `3ea94133` predates them. They are covered
  by the in-repo protocol suite (`rewind` group) and by the v1/v2 contract
  tests, which parse the emitted payloads with the SDK's own zod schemas. Keep
  those cases in step with the method until the TCK pin moves.
