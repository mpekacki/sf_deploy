# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```
npm start          # node server.js — listens on http://127.0.0.1:4747 and opens a browser
PORT=4748 npm start
NO_OPEN=1 npm start
MAX_NODES=50000 npm start   # cap on tree entries scanned (default 200,000)
```

There is no build step, no test suite, no linter, and no dependencies — Node 18+ plus the
`sf` CLI on `PATH`. Changes are verified by restarting the server and exercising the UI.

## What it is

A local single-page GUI that builds and runs one command: `sf project deploy start
--source-dir … --target-org …`. The browser picks files from a checkbox tree; the server
scans the filesystem, runs `git`, spawns `sf`, and streams its output back.

Four files carry everything: `server.js`, `public/app.js`, `public/index.html`,
`public/styles.css`. `public/index.html` is the element inventory — `app.js` looks every
control up by id in the `el` map at the top, so adding a control means touching both.

## Architecture

### Two path spaces

The single most error-prone thing in this codebase. Three roots are in play:

- **browsed root** — the directory the user loaded. All tree node paths, the selection set,
  git results, and mtime keys are posix-style paths relative to *this*.
- **sfdx project root** — the nearest ancestor holding `sfdx-project.json`
  (`findProjectRoot`). `sf` is spawned with this as `cwd`, because `--source-dir` resolves
  from there. If none is found, `sf` runs in the browsed root and the UI warns.
- The offset between them is `rootPrefix`, sent to the client by `/api/tree`.

The client prepends `rootPrefix` for *display only* (`toProjectPath`); the server
independently re-derives the real paths in `/api/deploy` via `toPosixRelative(cwd, …)`.
The client never sends project-relative paths — it sends browsed-root-relative ones.

### Deliberate client/server duplication

`splitArgs` (quote-aware argv splitting) and the quoting in `renderCommand` / `quote` exist
in both `server.js` and `public/app.js`. The client copy renders the preview, the server
copy builds the real argv. **They must stay in sync** — a divergence means the preview lies
about what will run. Change both together.

### Selection vs. rendering

Selection lives in `state.selected` against the *full* tree model (`state.nodes`,
`indexTree` attaches a `files` array of descendants to every dir). Rendering is lazy: a
folder's children become DOM only when expanded, and one render pass never exceeds
`RENDER_LIMIT` (5,000) rows. So ticking a collapsed folder still selects everything under it,
and `refreshCheckboxes` only syncs boxes that currently exist.

Two invariants around filtering (filter box and/or "modified in Git"):

- A folder checkbox acts on `relevantFiles(node)` — the *visible* files while filtered,
  so ticking a folder never selects hidden files.
- "Collapse fully-selected folders" (`selectedSourcePaths`) checks `node.files` — the
  *real* contents, ignoring the filter. Collapsing on visible files would silently deploy
  filtered-out ones.

### Live updates: one watcher, two consumers

`/api/watch` is an SSE stream. The server keeps one recursive `fs.watch` per browsed root
shared by all clients (`watchers` map, refcounted by `acquireWatch`/`releaseWatch`),
debounced 300ms, and emits `{t:'change', changed, removed}` with mtimes for the named paths.
A batch over `MAX_WATCH_BATCH` (5,000), or a null filename from the platform, degrades to
`{t:'rescan'}`; an unusable watcher sends `{t:'unsupported'}` and the client falls back to
its 10s poll tick.

Deltas are sent instead of rescans because a full `scanRecent` stats every file (~1.4s for
63k files). A full scan happens only on load, on toggling the option, or on a window change.

The stream drives two features:

- **Recent-file highlighting** — deltas fold into `state.recent`; `refreshRecentHighlights`
  re-derives which are still inside the window and repaints existing rows. Because mtimes
  come from the server clock, the client tracks `clockSkew` from `/api/recent`'s `now`.
- **Git filter** — a change schedules `refreshGit` (longer debounce, it spawns a process).
  A newly modified file has no row while "modified only" is on, so if the set changed the
  whole tree is re-rendered with scroll position preserved.

### Deploy streaming

`POST /api/deploy` starts the child and returns an id; `GET /api/deploy/:id/events` is an
SSE stream that first **replays** the buffered event list (so a mid-deploy reload catches up),
capped at `MAX_REPLAY_CHARS` with `events[0]` (the meta record) always retained.
`POST /api/deploy/:id/cancel` kills the process tree.

### The output pane is a terminal emulator

`sf` renders progress with Ink, which repaints by emitting "cursor up N, erase, redraw" —
whether or not stdout is a TTY. Appending that as text stacks up every animation frame.
So `public/app.js` keeps a `screen` object (line buffer, `row`/`col`, per-line origin for
stderr colouring) and `feedScreen`/`applyCsi` interpret `\r`, `\b`, and CSI cursor/erase
sequences. Colour (`m`) and cursor visibility are intentionally ignored. Partial escape
sequences split across chunks are held in `screen.pending`. Buffer capped at
`MAX_OUTPUT_LINES` (5,000); repaints are coalesced into one `requestAnimationFrame`.

### Spawning `sf` on Windows

`sf` is a `.cmd` shim that Node cannot spawn directly. `spawnSf` builds the command line by
hand, double-quotes every argument (stripping embedded quotes), and passes it to `cmd.exe`
with `windowsVerbatimArguments` — the quoting is what keeps shell metacharacters in file
paths inert. Cancellation uses `taskkill /T /F` there and `SIGTERM` elsewhere.
Windows also caps command lines at ~32,767 chars, which is why the preview warns past
`CMD_LIMIT` and why the collapse option exists.

### Git status parsing

`gitModified` runs `git status --porcelain=v1 -z --untracked-files=all`. `-z` avoids git's
path quoting; records are NUL-separated and a rename/copy record is followed by its source
path (skipped by advancing the index). Deleted files and the old name of a rename are
dropped — there is nothing on disk for `--source-dir`, and this tool does not do destructive
changesets. Paths come back relative to the repo root and are re-based onto the browsed root;
anything outside it is discarded.

## Conventions

- CommonJS, `'use strict'`, no framework, no bundler — plain DOM and `fetch`/`EventSource`.
- Section banners (`// ------- name`) divide both large files.
- Comments explain *why* a non-obvious choice was made (platform quirks, ordering,
  performance). Match that density rather than narrating code.
- Tunables are named consts at the top of their section (`MAX_NODES`, `RENDER_LIMIT`,
  `WATCH_DEBOUNCE_MS`, `CMD_LIMIT`, …).
- The server binds `127.0.0.1` only and runs arbitrary `sf` arguments as the user — it is
  not designed to be exposed, and static serving is limited to `public/` with a prefix check.
- UI settings (dir, org, extra args, both tree options, collapse toggle) persist in
  `localStorage` under `sf-deploy-gui:settings`.
- `README.md` documents user-facing behaviour in detail; update it when behaviour changes.
