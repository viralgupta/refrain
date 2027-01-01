#!/usr/bin/env node
// Copies the Chrome build of the extension (apps/extension/dist/chrome) to
// .local/extension, the folder the browser loads it from ("Load unpacked").
//
//   pnpm extension:stage         (builds the extension, then this)
//
// Builds never write to .local/extension, so building cannot change the
// extension under a running browser. This does, on purpose: afterwards restart
// the browser (brave://restart, chrome://restart) and reload the YouTube Music
// tab.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const from = fileURLToPath(new URL('../apps/extension/dist/chrome/', import.meta.url));
const to = fileURLToPath(new URL('../.local/extension/', import.meta.url));

if (!existsSync(join(from, 'manifest.json'))) {
  console.error('extension: apps/extension/dist/chrome/manifest.json is missing. Build it first: pnpm --filter better-lyrics build');
  process.exit(1);
}

/** Every file under a folder, as paths relative to it. */
function filesIn(root, sub = '') {
  const found = [];
  for (const name of readdirSync(join(root, sub))) {
    const path = join(sub, name);
    if (statSync(join(root, path)).isDirectory()) found.push(...filesIn(root, path));
    else found.push(path);
  }
  return found;
}

mkdirSync(to, { recursive: true });
// Copied over what is there, not swapped as a folder: the browser may have the
// folder open. Files the new build no longer has are removed afterwards.
cpSync(from, to, { recursive: true, force: true });
const current = new Set(filesIn(from));
let removed = 0;
for (const path of filesIn(to)) {
  if (!current.has(path)) {
    rmSync(join(to, path));
    removed++;
  }
}
const { version } = JSON.parse(readFileSync(join(to, 'manifest.json'), 'utf8'));
console.log(`extension: ${version} staged in .local/extension (${current.size} files${removed ? `, ${removed} old ones removed` : ''}). Restart the browser to load it.`);
