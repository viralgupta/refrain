#!/usr/bin/env node
// Runs one of this folder's shell scripts with a POSIX bash:
//
//   node tools/run-bash.mjs build.sh [arguments]
//
// On Windows, "bash" on the PATH is usually the WSL launcher
// (C:\Windows\System32\bash.exe). It would run the script inside a Linux
// distribution, with another Go, other paths and no adb. This looks for the
// bash that comes with Git for Windows instead. Anywhere else it is plain bash.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

function gitBashOnWindows() {
  const candidates = [];
  // next to the git that is on the PATH: <Git>\cmd\git.exe -> <Git>\bin\bash.exe
  const where = spawnSync('where.exe', ['git'], { encoding: 'utf8' });
  if (where.status === 0) {
    for (const line of where.stdout.split(/\r?\n/).filter(Boolean)) {
      let dir = dirname(line.trim());
      for (let up = 0; up < 3; up++) {
        candidates.push(join(dir, 'bin', 'bash.exe'));
        dir = dirname(dir);
      }
    }
  }
  const programFolders = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'),
  ];
  for (const folder of programFolders) {
    if (folder) candidates.push(join(folder, 'Git', 'bin', 'bash.exe'));
  }
  return candidates.find((path) => existsSync(path));
}

const [script, ...args] = process.argv.slice(2);
if (!script) {
  console.error('usage: node tools/run-bash.mjs <script.sh> [arguments]');
  process.exit(2);
}

let bash = 'bash';
if (process.platform === 'win32') {
  bash = gitBashOnWindows();
  if (!bash) {
    console.error('No bash found. Install Git for Windows (https://git-scm.com): its bash runs the build scripts.');
    process.exit(1);
  }
}

const result = spawnSync(bash, [script, ...args], { stdio: 'inherit' });
if (result.error) {
  console.error(`could not start ${bash}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
