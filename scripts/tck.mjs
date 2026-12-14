#!/usr/bin/env node
/**
 * Run the external ACP Test Compatibility Kit against the built adapter.
 *
 *   node scripts/tck.mjs                 # v1 then v2, both must be CONFORMANT
 *   node scripts/tck.mjs --suite 2       # one protocol version
 *   node scripts/tck.mjs --filter prompt # pytest -k expression
 *   node scripts/tck.mjs --keep          # keep the temp home/work dirs
 *
 * The checkout is pinned to the spec revision the adapter was verified
 * against. uv installs the TCK's Python environment; the fake provider keeps
 * the run offline and gives the cancellation tests a stream slow enough to
 * cancel. Reports land in build/acp-tck/.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeFakeHome } from './lib/fake-home.mjs';
import { startTckProvider } from './lib/tck-provider.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mainPath = join(repoRoot, 'packages', 'kimi-code-acp', 'dist', 'main.mjs');
const tckRepo = 'https://github.com/agentclientprotocol/acp-tck.git';
/** Pinned to the spec commit the adapter is verified against (README: pin a release/commit). */
const pinnedCommit = '7c71c4d1af0994e73bdc100c9f7f6b98f2319cda';
const cancelPrompt =
  'TCK_SLOW_STREAM Please write a long, detailed explanation of the history of computing, with many sections.';

function argument(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
}

function run(command, args, options = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.on('error', (error) => {
      process.stderr.write(`[tck] ${command} failed: ${error.message}\n`);
      resolvePromise(1);
    });
    child.on('exit', (code) => resolvePromise(code ?? 1));
  });
}

/** uv lives outside PATH in a plain developer shell; honor it when present. */
function uvBinary() {
  const explicit = process.env['UV'];
  if (explicit !== undefined && existsSync(explicit)) return explicit;
  const candidates = [
    join(homedir(), '.local', 'bin', 'uv'),
    join(homedir(), '.cargo', 'bin', 'uv'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'uv';
}

function runCapture(command, args, options = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'inherit'], ...options });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', () => resolvePromise({ code: 1, output }));
    child.on('exit', (code) => resolvePromise({ code: code ?? 1, output }));
  });
}

async function ensureCheckout(dir) {
  if (!existsSync(join(dir, 'pyproject.toml'))) {
    process.stderr.write(`[tck] cloning acp-tck into ${dir}\n`);
    mkdirSync(dirname(dir), { recursive: true });
    // A previous interrupted clone must not make `git clone` fail on a
    // non-empty directory.
    rmSync(dir, { recursive: true, force: true });
    const cloned = await run('git', ['clone', '--depth', '1', tckRepo, dir]);
    if (cloned !== 0) throw new Error('could not clone acp-tck');
  }
  const head = await runCapture('git', ['-C', dir, 'rev-parse', 'HEAD']);
  if (head.output.trim() === pinnedCommit) return;
  process.stderr.write(`[tck] pinning acp-tck to ${pinnedCommit}\n`);
  const fetched = await run('git', ['-C', dir, 'fetch', '--depth', '1', 'origin', pinnedCommit]);
  if (fetched !== 0) throw new Error('could not fetch the pinned acp-tck commit');
  const checked = await run('git', ['-C', dir, 'checkout', '--detach', 'FETCH_HEAD']);
  if (checked !== 0) throw new Error('could not check out the pinned acp-tck commit');
}

/** The `acp-tck` entry point of a synced venv: `bin/` on POSIX, `Scripts/` on Windows. */
function tckEntryPoint(dir) {
  const candidates =
    process.platform === 'win32'
      ? [join(dir, '.venv', 'Scripts', 'acp-tck.exe'), join(dir, '.venv', 'Scripts', 'acp-tck')]
      : [join(dir, '.venv', 'bin', 'acp-tck')];
  return candidates.find((candidate) => existsSync(candidate));
}

async function ensureVenv(dir) {
  const installed = tckEntryPoint(dir);
  if (installed !== undefined) return installed;
  process.stderr.write('[tck] installing the TCK environment with uv\n');
  const synced = await run(uvBinary(), ['sync', '--all-packages'], { cwd: dir });
  if (synced !== 0) throw new Error('uv sync failed');
  const entry = tckEntryPoint(dir);
  if (entry === undefined) throw new Error('uv did not install the acp-tck entry point');
  return entry;
}

async function runSuite({ acpTck, suite, filter, reportDir, homeDir, workDir }) {
  const args = [
    '--agent-cwd',
    workDir,
    '--agent-env',
    `KIMI_CODE_HOME=${homeDir}`,
    '--timeout',
    '60',
    '--startup-timeout',
    '30',
    '--test-timeout',
    '240',
    '--cancel-prompt',
    cancelPrompt,
    '--report-json',
    join(reportDir, `report-v${suite}.json`),
  ];
  if (suite === 2) args.unshift('--protocol-version', '2');
  if (filter !== undefined) args.push('-k', filter);
  args.push('--', process.execPath, mainPath);
  process.stderr.write(`[tck] running the v${suite} suite\n`);
  const code = await run(acpTck, args);
  if (filter === undefined) return code;
  // A scoped run reports NOT_TESTED for everything else and exits 1. Judge it
  // by the selected requirements: no FAIL means the rerun passed.
  try {
    const report = JSON.parse(readFileSync(join(reportDir, `report-v${suite}.json`), 'utf8'));
    return report.requirements.some((requirement) => requirement.status === 'FAIL') ? 1 : 0;
  } catch {
    return code;
  }
}

async function main() {
  const suiteArg = argument('--suite', 'both');
  if (!['1', '2', 'both'].includes(suiteArg)) throw new Error('--suite must be 1, 2 or both');
  const suites = suiteArg === 'both' ? [1, 2] : [Number(suiteArg)];
  const filter = argument('--filter', undefined);
  const keep = process.argv.includes('--keep');
  const reportDir = resolve(argument('--report-dir', join(repoRoot, 'build', 'acp-tck')));
  const tckDir = resolve(process.env['ACP_TCK_DIR'] ?? join(repoRoot, '.tck', 'acp-tck'));

  if (!existsSync(mainPath)) {
    throw new Error(`no built bundle at ${mainPath}; run \`node scripts/build.mjs\` first`);
  }
  mkdirSync(reportDir, { recursive: true });
  await ensureCheckout(tckDir);
  const acpTck = await ensureVenv(tckDir);

  const provider = await startTckProvider();
  const homeDir = writeFakeHome({ baseUrl: provider.baseUrl });
  const workDir = mkdtempSync(join(tmpdir(), 'kimi-acp-tck-'));
  const failed = [];
  try {
    for (const suite of suites) {
      const code = await runSuite({ acpTck, suite, filter, reportDir, homeDir, workDir });
      if (code !== 0) failed.push(suite);
    }
  } finally {
    await provider.close();
    if (!keep) {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    } else {
      process.stderr.write(`[tck] kept ${homeDir} and ${workDir}\n`);
    }
  }
  process.stderr.write(`[tck] reports: ${reportDir}\n`);
  if (failed.length > 0) {
    process.stderr.write(`[tck] not conformant: v${failed.join(', v')}\n`);
    process.exit(1);
  }
  process.stderr.write('[tck] all suites conformant\n');
}

await main();
