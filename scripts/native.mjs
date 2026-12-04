#!/usr/bin/env node
/**
 * Build the standalone executable for this platform (ADR 0001).
 *
 * The same sources are bundled as CommonJS and embedded in a copy of the Node
 * binary with Node's single executable application support — the shape the
 * official kimi-code release ships, so a client can install the agent as one
 * file with no Node on PATH.
 *
 *   build/native/intermediates/kimi-acp.cjs   the CommonJS bundle
 *   build/native/intermediates/sea-prep.blob  the injected blob
 *   build/native/bin/<target>/kimi-acp[.exe]  the executable
 *   build/native/artifacts/kimi-acp-<target>.zip(+.sha256)
 *
 *   node scripts/native.mjs [--skip-verify]
 *
 * The executable is built for the platform it runs on; CI runs this on each
 * runner of the matrix (see .github/workflows/ci.yml).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

import { configureToolchain, runPnpm } from './toolchain.mjs';
import { prepareWorkspaceAdapter } from './workspace.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const upstreamDir = join(repoRoot, 'vendor', 'upstream');
const adapterRoot = join(repoRoot, 'packages', 'kimi-code-acp');
const nativeDir = join(repoRoot, 'build', 'native');
const intermediatesDir = join(nativeDir, 'intermediates');
const target = `${process.platform}-${process.arch}`;
const binDir = join(nativeDir, 'bin', target);
const executable = join(binDir, process.platform === 'win32' ? 'kimi-acp.exe' : 'kimi-acp');
const artifactsDir = join(nativeDir, 'artifacts');
const zipName = `kimi-acp-${target}.zip`;

/** The sentinel fuse Node's SEA injection looks for. */
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const skipVerify = process.argv.includes('--skip-verify');

function log(message) {
  process.stderr.write(`[native] ${message}\n`);
}

if (!existsSync(join(upstreamDir, 'package.json'))) {
  process.stderr.write('[native] vendor/upstream is not prepared — run `node scripts/upstream.mjs`\n');
  process.exit(1);
}

const toolchain = configureToolchain(upstreamDir);
log(`node ${toolchain.nodeVersion}, pnpm ${toolchain.pnpm.version ?? 'unknown'} (${toolchain.pnpm.source})`);

/**
 * How to run postject, from the workspace that already depends on it.
 *
 * The package's own `bin` script runs under this Node, so no `.cmd` shim is
 * involved on Windows and no PATH lookup is needed on any platform.
 */
function postjectCommand() {
  const roots = [
    join(upstreamDir, 'apps', 'kimi-code', 'node_modules', 'postject'),
    join(upstreamDir, 'node_modules', 'postject'),
  ];
  for (const root of roots) {
    const manifest = join(root, 'package.json');
    if (!existsSync(manifest)) continue;
    const bin = JSON.parse(readFileSync(manifest, 'utf8')).bin;
    const relative = typeof bin === 'string' ? bin : bin?.postject;
    if (typeof relative === 'string') {
      const script = join(root, relative);
      if (existsSync(script)) return { node: process.execPath, prefix: [script] };
    }
  }
  process.stderr.write('[native] postject is missing from vendor/upstream — run `node scripts/upstream.mjs`\n');
  process.exit(1);
}

// 1. The CommonJS bundle: a SEA entry cannot have top-level `await`.
rmSync(nativeDir, { recursive: true, force: true });
mkdirSync(intermediatesDir, { recursive: true });
prepareWorkspaceAdapter({ repoRoot, upstreamDir, toolchain });
runPnpm(toolchain, ['--filter', 'kimi-acp', 'run', 'build:native'], { cwd: upstreamDir });
const bundle = join(intermediatesDir, 'kimi-acp.cjs');
copyFileSync(join(upstreamDir, 'packages', 'kimi-code-acp', 'dist-native', 'kimi-acp.cjs'), bundle);
log(`bundle ${bundle} (${(statSync(bundle).size / 1024 / 1024).toFixed(1)} MiB)`);

// 2. The SEA blob Node injects into a copy of itself.
const seaConfig = join(intermediatesDir, 'sea-config.json');
writeFileSync(
  seaConfig,
  `${JSON.stringify(
    {
      main: bundle,
      output: join(intermediatesDir, 'sea-prep.blob'),
      disableExperimentalSEAWarning: true,
      useCodeCache: true,
      useSnapshot: false,
    },
    null,
    2,
  )}\n`,
);
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });
const blob = join(intermediatesDir, 'sea-prep.blob');
if (!existsSync(blob)) {
  process.stderr.write('[native] Node produced no SEA blob\n');
  process.exit(1);
}
log(`blob ${blob} (${(statSync(blob).size / 1024 / 1024).toFixed(1)} MiB)`);

// 3. A copy of this Node binary becomes the executable.
mkdirSync(binDir, { recursive: true });
copyFileSync(process.execPath, executable);
if (process.platform !== 'win32') execFileSync('chmod', ['755', executable]);
if (process.platform === 'darwin') {
  // The copied signature covers the original binary; injection invalidates it.
  try {
    execFileSync('codesign', ['--remove-signature', executable], { stdio: 'ignore' });
  } catch {
    log('codesign --remove-signature failed; continuing');
  }
}
if (process.platform === 'win32') {
  // postject cannot rewrite a signed PE image, and a distributed node.exe is
  // signed; the signature is replaced by the CI signing step, if any.
  try {
    execFileSync(signtool(), ['remove', '/s', executable], { stdio: 'ignore' });
  } catch {
    log('signtool remove failed; continuing');
  }
}

// 4. Inject the blob.
const injectArgs = [
  executable,
  'NODE_SEA_BLOB',
  blob,
  '--sentinel-fuse',
  SEA_FUSE,
];
if (process.platform === 'darwin') injectArgs.push('--macho-segment-name', 'NODE_SEA');
const postject = postjectCommand();
execFileSync(postject.node, [...postject.prefix, ...injectArgs], { stdio: 'inherit' });
if (process.platform === 'darwin') {
  execFileSync('codesign', ['--sign', '-', executable], { stdio: 'inherit' });
}
log(`executable ${executable} (${(statSync(executable).size / 1024 / 1024).toFixed(1)} MiB)`);

// 5. It has to answer for itself: version, help and the ACP handshake belong to
// the smoke suite; here the binary must at least start without Node.
if (!skipVerify) {
  const version = execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim();
  const { version: expected } = JSON.parse(readFileSync(join(adapterRoot, 'package.json'), 'utf8'));
  if (!version.includes(expected)) {
    process.stderr.write(`[native] ${executable} --version → ${version}, expected ${expected}\n`);
    process.exit(1);
  }
  log(`--version → ${version}`);
  const helped = execFileSync(executable, ['--help'], { encoding: 'utf8' });
  if (!helped.includes('kimi-acp login')) {
    process.stderr.write('[native] the executable does not answer --help\n');
    process.exit(1);
  }
  log('help text ok');
}

// 6. Package it the way the official release does: one zip plus its digest.
mkdirSync(artifactsDir, { recursive: true });
const zipPath = join(artifactsDir, zipName);
writeZip(zipPath, executable, process.platform === 'win32' ? 'kimi-acp.exe' : 'kimi-acp');
const digest = createHash('sha256').update(readFileSync(zipPath)).digest('hex');
writeFileSync(`${zipPath}.sha256`, `${digest}  ${zipName}\n`);
log(`artifact ${zipPath}`);

/**
 * One entry, deflated, with the Unix mode stored in the external attributes so
 * extracting it keeps the executable bit. Written directly because the build
 * has no archiver of its own and the official release's zip is the shape a
 * client expects.
 */
function writeZip(path, source, name) {
  const data = readFileSync(source);
  const deflated = deflateRawSync(data, { level: 9 });
  const crc = crc32(data);
  const nameBytes = Buffer.from(name, 'utf8');
  const { dosTime, dosDate } = dosTimestamp(new Date(statSync(source).mtime));

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(0, 6); // flags
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt16LE(dosTime, 10);
  local.writeUInt16LE(dosDate, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(deflated.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  local.writeUInt16LE(0, 28); // extra length

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  // 3 in the high byte marks the creator as Unix, which is what makes unzip
  // read the external attributes below as a mode rather than DOS flags.
  central.writeUInt16LE((3 << 8) | 20, 4); // version made by
  central.writeUInt16LE(20, 6); // version needed
  central.writeUInt16LE(0, 8); // flags
  central.writeUInt16LE(8, 10); // deflate
  central.writeUInt16LE(dosTime, 12);
  central.writeUInt16LE(dosDate, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(deflated.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt16LE(0, 30); // extra
  central.writeUInt16LE(0, 32); // comment
  central.writeUInt16LE(0, 34); // disk
  central.writeUInt16LE(0, 36); // internal attrs
  central.writeUInt32LE(((0o100755 << 16) | 0x20) >>> 0, 38); // regular file, rwxr-xr-x, archive bit
  central.writeUInt32LE(0, 42); // local header offset

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4); // disk
  end.writeUInt16LE(0, 6); // central directory disk
  end.writeUInt16LE(1, 8); // entries on this disk
  end.writeUInt16LE(1, 10); // entries total
  end.writeUInt32LE(central.length + nameBytes.length, 12);
  end.writeUInt32LE(local.length + nameBytes.length + deflated.length, 16);
  end.writeUInt16LE(0, 20); // comment length

  writeFileSync(path, Buffer.concat([local, nameBytes, deflated, central, nameBytes, end]));
}

/** The MS-DOS time/date pair a zip local header carries. */
function dosTimestamp(date) {
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosTime, dosDate };
}
