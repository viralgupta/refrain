# `apps/extension` and Better Lyrics

`apps/extension/` is [Better Lyrics](https://github.com/better-lyrics/better-lyrics)
itself with one feature added: sending what is playing to an external display
over a serial port. Nothing of theirs is removed or rearranged, so the folder
compares with their repository file by file.

| | |
|---|---|
| based on | commit `128747ccbe45ba036f1a0a75c4c0216f712e73c2` of 2026-12-30 (version 3.2.0.4) |
| added | `src/modules/serialDisplay/` (the feature and its four self-checks) and `docs/serial-display-protocol.md` |
| changed, to hook it in | `_locales/en/messages.json`, `public/css/blyrics/components.css`, `public/script.js`, `src/core/appState.ts`, `src/index.ts`, `src/modules/settings/settings.ts`, `src/modules/ui/lyricsDock/controls.ts`, `src/modules/ui/lyricsDock/icons.ts`, `src/modules/ui/secondaryViews.ts`, `src/modules/ui/styleInjector.ts`, `src/options/options.html`, `src/options/options.ts`, `src/options/popup.css` |

Sent to Better Lyrics on 2027-01-01, from forks under `viralgupta`:

| | |
|---|---|
| feature request | [better-lyrics/better-lyrics#1205](https://github.com/better-lyrics/better-lyrics/issues/1205) |
| code | [better-lyrics/better-lyrics#1206](https://github.com/better-lyrics/better-lyrics/pull/1206), branch `feat/serial-display` |
| documentation page | [better-lyrics/docs#21](https://github.com/better-lyrics/docs/pull/21), branch `docs/external-display` |

Their `CONTRIBUTING.md` says they do not accept AI-generated pull requests
from outside contributors and asks for a feature request instead. Both pull
requests say that they were opened by an AI agent and may be closed for that
reason; the issue is the request itself. [`FEATURE_REQUEST.md`](FEATURE_REQUEST.md)
and [`PR_DESCRIPTION.md`](PR_DESCRIPTION.md) are the drafts they were written
from.

## Comparing with their repository

Their git history is kept out of this repository, in `.local/better-lyrics.git`
(one machine only, git-ignored), and pointed at `apps/extension/`:

```sh
pnpm upstream status        # the feature's changes, and nothing else
pnpm upstream diff
pnpm upstream fetch origin  # then merge or rebase as in any clone
```

The feature is not committed in that history: it shows as changed and new
files. To make the folder again on another machine:

```sh
git clone --bare https://github.com/better-lyrics/better-lyrics.git .local/better-lyrics.git
cd .local/better-lyrics.git
git config core.bare false
git config core.worktree ../../apps/extension
git update-ref refs/heads/feat/serial-display 128747ccbe45ba036f1a0a75c4c0216f712e73c2
git symbolic-ref HEAD refs/heads/feat/serial-display
git read-tree HEAD
```

## What is different from a plain clone

* Dependencies are installed by the workspace (pnpm), in the versions their
  `package-lock.json` named when the workspace was set up. That file is still
  there, untouched, and not used here.
* Their code imports `@codemirror/language` without listing it in
  `package.json`. npm's flat `node_modules` lets that work; here
  `pnpm-workspace.yaml` makes the one package visible (`publicHoistPattern`).
* Their scripts are run as they are. `pnpm build`, `pnpm check-types` and
  `pnpm test` at the repository root include this package. The Chrome build
  was compared with the one `npm run build` gave in the plain clone: the same,
  byte for byte.

## Their own checks

```sh
pnpm --filter better-lyrics run selfcheck   # all of Better Lyrics' self-checks
pnpm --filter better-lyrics run typecheck
pnpm --filter better-lyrics run lint        # Biome; theirs rewrites files as it goes
```

On Windows two of their self-checks fail, in their code as well as here:
`tooling/bundle-sizes.selfcheck.ts` and `tooling/ui-guards.selfcheck.ts`
compare file paths written with forward slashes. `pnpm test` at the root
therefore runs only the feature's own four (`serialDisplay`).
