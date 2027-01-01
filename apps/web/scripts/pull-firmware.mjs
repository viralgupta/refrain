#!/usr/bin/env node
// Publishes the firmware the firmware package last built to this site:
// copies apps/firmware/dist/manifest.json and the payload it names into
// public/firmware/, which the site serves as it is.
//
//   pnpm firmware:publish        (from the repository root: builds, then this)
//
// A separate step on purpose. Building the firmware does not change what the
// site hands to visitors; publishing does, and is meant to follow a test on a
// real Car Thing. The payload is checked against its manifest before anything
// is replaced.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const from = fileURLToPath(new URL('../../firmware/dist/', import.meta.url));
const to = fileURLToPath(new URL('../public/firmware/', import.meta.url));

function stop(message) {
  console.error(`firmware: ${message}`);
  process.exit(1);
}

if (!existsSync(`${from}manifest.json`)) {
  stop('apps/firmware/dist/manifest.json is missing. Build the firmware first: pnpm --filter firmware... build');
}
const manifest = JSON.parse(readFileSync(`${from}manifest.json`, 'utf8'));
// the same rule the installer applies: a plain file name, nothing that leaves the folder
if (typeof manifest.file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(manifest.file)) {
  stop(`the manifest names an unusable file: ${JSON.stringify(manifest.file)}`);
}
if (!existsSync(from + manifest.file)) stop(`apps/firmware/dist/${manifest.file} is missing`);
const payload = readFileSync(from + manifest.file);
const sha256 = createHash('sha256').update(payload).digest('hex');
if (payload.length !== manifest.size || sha256 !== manifest.sha256) {
  stop(`${manifest.file} does not match its manifest (size ${payload.length} vs ${manifest.size}, SHA-256 ${sha256} vs ${manifest.sha256}). Build the firmware again.`);
}

mkdirSync(to, { recursive: true });
for (const name of readdirSync(to)) {
  if (/^refrain-.*\.(tgz|tar\.gz)$/.test(name) && name !== manifest.file) rmSync(to + name);
}
copyFileSync(from + manifest.file, to + manifest.file);
copyFileSync(`${from}manifest.json`, `${to}manifest.json`);
console.log(`firmware: published Refrain ${manifest.version} to apps/web/public/firmware/ (${manifest.file}, ${payload.length} bytes, SHA-256 ${sha256})`);
