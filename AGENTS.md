# AGENTS.md

An independent ACP agent for `@moonshot-ai/kimi-code`, built on the upstream SDK at a pinned tag.

## Layout

- `packages/kimi-code-acp/` — the adapter (the only source in this repository)
  - `src/agent.ts` — ACP v1 surface: initialize, session lifecycle, prompt, cancel, config
  - `src/v2.ts` — ACP v2 draft (`@agentclientprotocol/sdk/experimental/v2/unstable`)
  - `src/session.ts` — run model, streaming, outbox, cancel
  - `src/turn-ledger.ts` — pure turn-ownership decisions (adopt, hold, settle)
  - `src/tool-calls.ts` — tool cards and their background-task lifecycle
  - `src/v2-updates.ts` — v1 update vocabulary → v2
- `scripts/` — build, test, packaging (npm tarball + native executable) and the external TCK runner
- `vendor/upstream/` — disposable upstream workspace (refreshed by `node scripts/upstream.mjs`)
- `docs/protocol-coverage.md` — what the adapter serves on v1 and v2
- `docs/testing.md` — the three in-repo test layers and their triage rules

## Setup and checks

```sh
node scripts/upstream.mjs     # once per pinned tag (vendor/upstream)
node scripts/typecheck.mjs
node scripts/test.mjs         # vitest
node scripts/build.mjs
node scripts/smoke.mjs
node scripts/e2e.mjs          # real agent process per scenario
node scripts/protocol-suite.mjs [filter]
node scripts/pack.mjs         # publishable tarball, installed and spoken to
node scripts/native.mjs       # standalone executable for this platform (Node SEA)
sh scripts/install.sh --help  # the release installer (Linux/macOS); install.ps1 on Windows
```

The adapter depends on **one** ACP SDK: `@agentclientprotocol/sdk@2.15.0` (v1 `unstable`,
v2 `experimental/v2/unstable`). Do not add an npm alias for an older SDK. The same
router serves both on one connection, and since 2.13.1 a repeated `initialize` may move the
connection to the other version until another request is sent — never cache a route's client.

## ACP TCK (external conformance suite)

The official [acp-tck](https://github.com/agentclientprotocol/acp-tck) drives the built adapter
as a stdio subprocess. It is pinned to spec commit `3ea94133` through TCK commit
`7c71c4d` (see `scripts/tck.mjs`); both **v1 and v2 must report CONFORMANT**.

```sh
node scripts/build.mjs          # TCK runs packages/kimi-code-acp/dist/main.mjs
npm run tck                     # v1 then v2; fails if either is not conformant
npm run tck:v1                  # one suite
npm run tck:v2
node scripts/tck.mjs --suite 2 --filter prompt   # pytest -k expression
```

What the runner does:

- clones the pinned TCK into `.tck/acp-tck` (or uses `ACP_TCK_DIR`) and runs
  `uv sync --all-packages`; `uv` is resolved from PATH, `$UV`, or `~/.local/bin/uv`
- starts `scripts/lib/tck-provider.mjs`, a fake OpenAI-compatible provider, and a throwaway
  `KIMI_CODE_HOME`; no network or credentials are needed
- answers `TCK_SLOW_STREAM` prompts slowly so the cancellation tests have work to cancel
- writes `build/acp-tck/report-v{1,2}.json` and exits non-zero on any failure

Triage: a failing requirement is an adapter bug unless the TCK's expectation contradicts the
pinned ACP schema. Fix the implementation and rerun the failing test with `--filter`, then the
whole suite. Do not weaken or skip a requirement to make the run green; if the TCK itself is
wrong, record the evidence and the reason in the commit message. Add a unit/protocol-suite case
for every adapter behavior the TCK exercises so the in-repo suite catches regressions without the
TCK checkout.

CI (.github/workflows/ci.yml) runs the same runner in the `tck` job after building the bundle.

## Releases

A tag is a release, and its notes are written by hand. Before tagging, add a
`## [x.y.z] - <date>` section to `CHANGELOG.md` (Keep a Changelog, newest first,
`Added` / `Changed` / `Fixed` as needed); `node scripts/changelog.mjs --tag vx.y.z`
prints it and the `release` job uses it as the release body. The job fails when
the section is missing — never fall back to the auto-generated commit-range
notes.

## Conventions

- Keep stdout for the ACP JSON-RPC stream only; diagnostics go to stderr (`src/log.ts`).
- Prefer the existing helpers over new abstractions; match the surrounding style (2 spaces,
  single quotes, comments explain *why*).
- Update `docs/protocol-coverage.md` when a method or update changes status, and `docs/testing.md`
  when a test layer changes.
