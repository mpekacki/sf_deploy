# SF Deploy

A small local GUI for deploying hand-picked Salesforce metadata with the `sf` CLI.
Pick files from a checkbox tree, name a target org, hit Deploy, and watch the
command's output stream in live.

No dependencies — just Node 18+ and the Salesforce CLI on your `PATH`.

## Running

```
npm start
```

The server listens on `http://127.0.0.1:4747` and opens your browser. Set `PORT`
to use another port, or `NO_OPEN=1` to skip launching the browser.

## Using it

1. **Directory** — type the path to your Salesforce project (or any subfolder)
   and press Enter or click *Load*. The last directory is remembered.
   Use *Up* to go to the parent, or double-click a folder in the tree to open it
   as the new root.
2. **Select files** — tick the files to deploy. Ticking a folder ticks
   everything under it; partially selected folders show a dash.
   The filter box narrows the tree, and *Clear* drops the whole selection.
   **Only files modified in Git** narrows it to uncommitted changes, and
   **Highlight files changed in last N min** tints what you just edited — see below.
3. **Target org alias** — free text, passed straight to `--target-org`. It is
   not validated up front; if the alias is wrong, `sf` says so in the output.
4. **Additional arguments** — anything else you want on the command line, e.g.
   `-c -r -g`. Quoted values are kept intact: `--tests "Run Specified Tests"`
   arrives as a single argument.
5. **Deploy** — the exact command is shown above the button before you run it,
   and echoed into the output pane along with the directory it runs in.
   *Cancel* terminates the deployment and its child processes.

## Where the command runs

`sf` needs to run from the sfdx project root, and `--source-dir` paths are
resolved relative to it. The app walks up from the directory you are browsing
to find `sfdx-project.json` and runs there, rewriting the paths accordingly —
so browsing `…/myproject/force-app/main/default` and selecting two files gives:

```
sf project deploy start \
  --source-dir force-app/main/default/classes/AccountService.cls \
  --source-dir force-app/main/default/permissionsets/Bypass_Validation.permissionset-meta.xml \
  --target-org MyOrg123
```

If no `sfdx-project.json` is found, `sf` runs in the directory you selected and
a warning is shown.

## Only files modified in Git

Ticking this shows just the files with uncommitted changes, so the usual
"deploy what I've been working on" pass becomes: tick the checkbox, tick the top
folder, Deploy.

It reads `git status --porcelain -z --untracked-files=all` in the browsed
directory, and covers unstaged edits, staged edits, untracked files, and the new
name of a renamed file. Deleted files and the *old* name of a rename are left
out — there is nothing on disk to hand to `--source-dir`, and removing metadata
from an org needs a destructive changeset, which this tool does not do.

Two things worth knowing:

- **Folder checkboxes respect the filter.** With the filter on, ticking a folder
  selects only its modified files, never the unmodified ones hidden underneath.
- **Collapsing still looks at the real folder contents.** A folder is only
  collapsed into a single `--source-dir` when *every* file in it is selected, so
  a half-modified folder is always listed file by file. Collapsing on what you
  can see would silently deploy the files you filtered out.

The count next to the checkbox reflects changed files present in the tree, so it
ignores anything in a skipped folder. If the directory is not in a git
repository, or `git` is not on `PATH`, the checkbox is disabled and says why.

**The list keeps itself current.** While the option is on, the server watches
the directory and git is re-read whenever something changes on disk, so a file
you have just edited gets a row within about a second — no reload, and no
toggling off and on. Reverting a file drops its row again. Your selection is
kept across the rebuild, so ticking files while you work is safe. (A file
*created* since you loaded the directory is not in the tree at all, so it still
needs a *Load* — see below.)

## Highlight files changed in the last N minutes

Ticking this tints every file whose modification time falls inside the window,
with a bar down the left edge, so the handful you were just working on stand out
in a tree of thousands. Folders holding one get a small dot — including
collapsed ones, so you can still tell where the changes are without expanding.
Hovering a highlighted file says how long ago it changed, and the count sits at
the right of the row.

It is a highlight, not a filter: the tree still shows everything, and nothing
about the selection or the command changes. Use it alongside *Only files
modified in Git* — that one narrows the tree, this one colours what is left.

**Highlights follow the disk on their own.** The server watches the browsed
directory and pushes through what changed, so saving a file in your editor
lights it up a moment later with no reload. Files also drop out of the window as
they age past N minutes, checked every 10 seconds. The same watcher keeps the
Git list current, so the two options stay in step when both are on.

Worth knowing:

- **Modification time is not the same as "changed".** Anything that rewrites a
  file bumps it — a `git checkout`, a formatter, a `sf project retrieve`. If
  what you want is "what have I actually edited", that is the Git checkbox.
- **New files need a *Load*.** A file created since you loaded the directory is
  not in the tree yet, so there is no row to highlight. The count says so
  (`3 recent · 1 new — press Load`) rather than quietly ignoring it.
- **Skipped folders stay skipped**, so `node_modules` churn never triggers
  anything.
- The window accepts 1 minute to 30 days, and is remembered along with the
  checkbox.

Recursive directory watching is native on Windows and macOS, and needs Node 20
on Linux. Where it is unavailable the app falls back to re-checking every 10
seconds and the count says `polling`; both options still work, they just lag a
little. Re-scanning stats every file in the tree (~1.4s for 63,000 files), which
is why the watcher reports the changed paths instead — a full scan happens only
when you switch the option on, change the window, or load a directory.

The watcher runs whenever either tree option is on, and stops when both are off.

## Collapse fully-selected folders

Off by default, so every selected file gets its own `--source-dir`, as above.
Turn it on and a folder whose files are *all* selected is passed as one
`--source-dir` instead.

Worth enabling for large selections: Windows caps command lines at ~32,767
characters, and long metadata paths reach that quickly — selecting 40,000 files
individually builds a 3MB command line that `cmd.exe` will refuse. The app warns
under the command preview when you cross that line. Collapsing an entire
selected `force-app/main` into one `--source-dir` avoids the problem entirely.

## The output pane

`sf` draws its progress display with Ink, which repaints by emitting "erase the
last N lines, then draw the new frame" — and it does that whether or not it is
attached to a real terminal. Appending that stream as plain text stacks up every
frame: a 40-frame animation becomes 281 lines of near-identical output.

So the pane is a small terminal emulator instead. It keeps a line buffer and
honours cursor movement, `\r`, and the erase-line/erase-display sequences, so
you see the current frame the way a terminal would. Colour codes and cursor
show/hide are ignored, stderr stays red, and the buffer is capped at 5,000
lines. The server keeps up to 2MB of output for replay if you reload mid-deploy.

## Large projects

Big orgs are handled lazily rather than by truncating:

- The server scans the whole tree (~60ms for 40,000 entries) up to `MAX_NODES`,
  which defaults to 200,000. Set the `MAX_NODES` env var to change it. If the
  cap is ever hit, a red warning appears next to the directory path — the tree
  really is incomplete at that point, so pick a subfolder.
- The browser only builds DOM for folders that are expanded, and never
  materialises more than 5,000 rows in one go. Ticking a collapsed folder still
  selects every file underneath it, because selection is tracked against the
  full tree, not against what happens to be on screen.
- If a filter or *Expand* would exceed 5,000 rows, the footer says so. Narrow
  the filter or collapse folders to see the rest.

## Notes

- `node_modules`, `.git`, `.sf`, `.sfdx`, `.localdevserver` and `.vscode` are
  hidden from the tree.
- The server binds to `127.0.0.1` only. It runs `sf` on your machine as you,
  with the arguments you supply — don't expose it to a network.
- Org alias, extra arguments, the collapse toggle and both tree filters persist
  in `localStorage`.
