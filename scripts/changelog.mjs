#!/usr/bin/env node
/**
 * Print the CHANGELOG.md section for a tag, as the GitHub release body.
 *
 *   node scripts/changelog.mjs --tag v0.41.0 [--out build/release-notes.md]
 *
 * The section is the `## [x.y.z]` block for the tag's version, up to the next
 * `## ` heading. Missing section = non-zero exit: a release must carry written
 * notes, not the auto-generated "Full Changelog" link.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined) throw new Error(`--${name} needs a value`);
  return value;
}

const tag = argument('tag', process.env['GITHUB_REF_NAME'] ?? '');
const version = tag.replace(/^v/, '').trim();
if (version.length === 0) {
  process.stderr.write('[changelog] no tag: pass --tag or set GITHUB_REF_NAME\n');
  process.exit(1);
}

const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
const lines = changelog.split('\n');
const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
if (start === -1) {
  process.stderr.write(
    `[changelog] CHANGELOG.md has no section for ${version} — add "## [${version}] - <date>" before tagging\n`,
  );
  process.exit(1);
}

// Everything up to the next version heading (or the end of the file).
let end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
if (end === -1) end = lines.length;

const body = lines
  .slice(start + 1, end)
  .join('\n')
  .trim();
if (body.length === 0) {
  process.stderr.write(`[changelog] the section for ${version} is empty\n`);
  process.exit(1);
}

const out = argument('out', '');
if (out.length > 0) {
  writeFileSync(out, `${body}\n`);
  process.stderr.write(`[changelog] ${version} → ${out} (${body.length} bytes)\n`);
} else {
  process.stdout.write(`${body}\n`);
}
