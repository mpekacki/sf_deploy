'use strict';

const $ = (id) => document.getElementById(id);

const el = {
  dir: $('dir'),
  load: $('load'),
  up: $('up'),
  rootInfo: $('root-info'),
  filter: $('filter'),
  gitOnly: $('git-only'),
  gitNote: $('git-note'),
  recentOn: $('recent-on'),
  recentMins: $('recent-mins'),
  recentNote: $('recent-note'),
  expandAll: $('expand-all'),
  collapseAll: $('collapse-all'),
  clearSel: $('clear-sel'),
  tree: $('tree'),
  selCount: $('sel-count'),
  treeNote: $('tree-note'),
  org: $('org'),
  extra: $('extra'),
  collapseDirs: $('collapse-dirs'),
  preview: $('preview'),
  cmdNote: $('cmd-note'),
  deploy: $('deploy'),
  cancel: $('cancel'),
  status: $('status'),
  output: $('output'),
};

const state = {
  root: '',
  parent: null,
  rootPrefix: '',
  children: [],
  /** path -> tree node, for dirs and files alike */
  nodes: new Map(),
  /** selected file paths (relative to root) */
  selected: new Set(),
  /** dir path -> checkbox element */
  dirBoxes: new Map(),
  /** file path -> checkbox element */
  fileBoxes: new Map(),
  /** path -> row element, for every row currently in the DOM */
  rows: new Map(),
  totalFiles: 0,
  /** active lower-cased filter query, '' when unfiltered */
  filter: '',
  /** 'default' | 'all' | 'none' — what a fresh render expands */
  expandMode: 'default',
  /** show only files with uncommitted git changes */
  gitOnly: false,
  gitAvailable: false,
  gitReason: '',
  /** paths (relative to root) reported modified by git */
  modified: new Set(),
  /** highlight files whose mtime is inside the window */
  recentOn: false,
  recentMinutes: 10,
  /** path -> mtime (ms, server clock) for everything the last scan returned */
  recent: new Map(),
  /** of those, the ones still inside the window right now */
  recentFiles: new Set(),
  /** dirs with a recent file somewhere underneath */
  recentDirs: new Set(),
  /** server clock minus browser clock, so mtimes compare against local time */
  clockSkew: 0,
  /** false once the server tells us it cannot watch this root */
  watching: false,
  recentError: '',
  running: null,
};

// ------------------------------------------------------------------ settings

const SETTINGS_KEY = 'sf-deploy-gui:settings';

function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
  } catch {
    return {};
  }
}

function saveSettings() {
  const settings = {
    dir: el.dir.value,
    org: el.org.value,
    extra: el.extra.value,
    collapseDirs: el.collapseDirs.checked,
    gitOnly: el.gitOnly.checked,
    recentOn: el.recentOn.checked,
    recentMinutes: state.recentMinutes,
  };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable; not worth surfacing */
  }
}

// ---------------------------------------------------------------------- tree

/** Attach a `files` array of every descendant file path to each directory. */
function indexTree(children, nodes) {
  const files = [];
  for (const node of children) {
    nodes.set(node.path, node);
    if (node.type === 'dir') {
      node.files = indexTree(node.children, nodes);
      files.push(...node.files);
    } else {
      files.push(node.path);
    }
  }
  return files;
}

/**
 * The tree renders lazily: a folder's children only become DOM when the folder
 * is expanded, and a single render never materialises more than RENDER_LIMIT
 * rows. A large org holds tens of thousands of files, and building all of them
 * up front locks the browser up for seconds.
 *
 * Selection is tracked against the full data model regardless of what is
 * rendered, so ticking a collapsed folder still selects every file beneath it.
 */
const RENDER_LIMIT = 5000;

let rendered = 0;
let overflowed = false;
/**
 * Non-null while any filter is active:
 *   hit   — path -> is this node visible
 *   files — dir path -> its visible descendant files
 * `files` is what folder checkboxes act on, so ticking a folder while filtered
 * never selects files you cannot see.
 */
let matches = null;

function filtering() {
  return !!state.filter || state.gitOnly;
}

function isVisible(node) {
  return !matches || matches.hit.get(node.path);
}

/** Files a folder checkbox should act on: the visible ones when filtered. */
function relevantFiles(node) {
  if (node.type === 'file') return [node.path];
  return matches ? matches.files.get(node.path) || [] : node.files;
}

function computeMatches() {
  const query = state.filter;
  const gitOnly = state.gitOnly;
  const hit = new Map();
  const files = new Map();

  // Node paths are full relative paths, so a folder name in the query also
  // matches everything beneath it. A folder is visible iff a file under it is.
  const visit = (nodes) => {
    const visible = [];
    for (const node of nodes) {
      if (node.type === 'file') {
        const ok =
          (!query || node.path.toLowerCase().includes(query)) &&
          (!gitOnly || state.modified.has(node.path));
        hit.set(node.path, ok);
        if (ok) visible.push(node.path);
      } else {
        const sub = visit(node.children);
        files.set(node.path, sub);
        hit.set(node.path, sub.length > 0);
        for (const f of sub) visible.push(f);
      }
    }
    return visible;
  };

  visit(state.children);
  return { hit, files };
}

function shouldExpand(depth) {
  if (filtering()) return true; // reveal whatever matched
  if (state.expandMode === 'all') return true;
  if (state.expandMode === 'none') return false;
  return depth < 1; // top two levels, as before
}

function renderTree() {
  state.dirBoxes.clear();
  state.fileBoxes.clear();
  state.rows.clear();
  rendered = 0;
  overflowed = false;
  matches = filtering() ? computeMatches() : null;
  el.tree.replaceChildren(buildList(state.children, 0));
  updateCounts();
}

function buildList(children, depth) {
  const ul = document.createElement('ul');
  for (const node of children) {
    if (!isVisible(node)) continue;
    if (rendered >= RENDER_LIMIT) {
      overflowed = true;
      break;
    }
    ul.appendChild(buildItem(node, depth));
  }
  return ul;
}

function buildItem(node, depth) {
  rendered++;

  const li = document.createElement('li');
  li.dataset.path = node.path;

  const row = document.createElement('div');
  row.className = `row ${node.type}`;

  const caret = document.createElement('button');
  caret.type = 'button';
  caret.className = 'caret';

  const box = document.createElement('input');
  box.type = 'checkbox';
  applyBoxState(node, box);
  box.addEventListener('change', () => toggle(node, box.checked));

  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = node.name;

  row.append(caret, box, name);
  li.appendChild(row);

  // Rows appear as folders are expanded, so highlight on the way in as well as
  // on refresh.
  state.rows.set(node.path, row);
  applyRecentClass(node.path, row);

  if (node.type === 'dir') {
    state.dirBoxes.set(node.path, box);
    const hasChildren = node.children.some(isVisible);
    caret.classList.toggle('leaf', !hasChildren);

    if (hasChildren) {
      const expand = (on) => {
        if (on && !li.dataset.built) {
          li.dataset.built = '1';
          li.appendChild(buildList(node.children, depth + 1));
        }
        li.classList.toggle('collapsed', !on);
        caret.textContent = on ? '▼' : '▶';
      };
      caret.addEventListener('click', () => {
        expand(li.classList.contains('collapsed'));
        updateCounts();
      });
      expand(shouldExpand(depth));
    }

    name.title = 'Double-click to open this folder as the root';
    name.addEventListener('dblclick', () => {
      el.dir.value = joinPath(state.root, node.path);
      loadTree();
    });
  } else {
    state.fileBoxes.set(node.path, box);
    caret.classList.add('leaf');
  }

  return li;
}

function applyBoxState(node, box) {
  if (node.type === 'file') {
    box.checked = state.selected.has(node.path);
    box.indeterminate = false;
    return;
  }
  // Reflect only the files this checkbox would actually toggle.
  const files = relevantFiles(node);
  let hits = 0;
  for (const f of files) if (state.selected.has(f)) hits++;
  box.checked = files.length > 0 && hits === files.length;
  box.indeterminate = hits > 0 && hits < files.length;
}

function joinPath(root, rel) {
  const sep = root.includes('\\') ? '\\' : '/';
  return root.replace(/[\\/]+$/, '') + sep + rel.split('/').join(sep);
}

function toggle(node, checked) {
  for (const p of relevantFiles(node)) {
    if (checked) state.selected.add(p);
    else state.selected.delete(p);
  }
  refreshCheckboxes();
}

/** Sync only the checkboxes that are currently rendered. */
function refreshCheckboxes() {
  for (const [p, box] of state.fileBoxes) applyBoxState(state.nodes.get(p), box);
  for (const [p, box] of state.dirBoxes) applyBoxState(state.nodes.get(p), box);
  updateCounts();
}

function updateCounts() {
  const total = state.totalFiles;
  el.selCount.textContent = `${state.selected.size} of ${total} file${total === 1 ? '' : 's'} selected`;

  let note = '';
  if (overflowed) {
    note = `Showing the first ${RENDER_LIMIT} rows — filter, or collapse folders, to see the rest.`;
  } else if (rendered === 0 && filtering()) {
    if (!state.gitOnly) note = 'No files match the filter.';
    else if (state.filter) note = 'No modified files match the filter.';
    else note = 'No files have uncommitted changes.';
  }
  el.treeNote.textContent = note;
  updatePreview();
}

// -------------------------------------------------------------------- filter

let filterTimer = null;

function applyFilter() {
  state.filter = el.filter.value.trim().toLowerCase();
  renderTree();
}

function scheduleFilter() {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(applyFilter, 120);
}

function setExpandMode(mode) {
  state.expandMode = mode;
  renderTree();
}

// ----------------------------------------------------------------------- git

async function loadGitStatus() {
  if (!state.root) return;
  const root = state.root;
  try {
    const data = await api(`/api/git?dir=${encodeURIComponent(root)}`);
    if (state.root !== root) return; // a different directory was loaded meanwhile
    state.gitAvailable = !!data.available;
    state.gitReason = data.reason || '';
    state.modified = new Set(data.modified || []);
  } catch (err) {
    state.gitAvailable = false;
    state.gitReason = err.message;
    state.modified = new Set();
  }
  updateGitUi();
}

function updateGitUi() {
  el.gitOnly.disabled = !state.gitAvailable;

  if (!state.gitAvailable) {
    el.gitOnly.checked = false;
    state.gitOnly = false;
    el.gitNote.textContent = state.gitReason;
    return;
  }

  // Count only what the tree actually shows — git also reports files in
  // skipped folders, and deleted files that are no longer on disk.
  let inTree = 0;
  for (const p of state.modified) {
    const node = state.nodes.get(p);
    if (node && node.type === 'file') inTree++;
  }
  el.gitNote.textContent = `${inTree} changed`;
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

/**
 * Re-read git after something changed on disk. A file that has only just become
 * modified is not in the set the tree was filtered against, so with "modified
 * only" on it has no row at all — the tree has to be rebuilt, not just repainted.
 */
async function refreshGit() {
  const before = state.modified;
  await loadGitStatus();
  if (!state.gitOnly || sameSet(before, state.modified)) return;

  const scroll = el.tree.scrollTop;
  renderTree();
  el.tree.scrollTop = scroll;
}

let gitRefreshTimer = null;

/** Longer than the highlight debounce: this one spawns a git process. */
const GIT_REFRESH_DEBOUNCE_MS = 600;

function scheduleGitRefresh() {
  if (!state.gitOnly || !state.gitAvailable) return;
  clearTimeout(gitRefreshTimer);
  gitRefreshTimer = setTimeout(refreshGit, GIT_REFRESH_DEBOUNCE_MS);
}

// ------------------------------------------------------------- recent changes

/** How often the window is re-evaluated, so files age out without an edit. */
const RECENT_TICK_MS = 10000;
/** A save can fire several watch events; wait for the burst to settle. */
const RECENT_RELOAD_DEBOUNCE_MS = 400;
const MAX_RECENT_MINUTES = 43200;

/** Browser "now", nudged onto the server's clock — mtimes come from the server. */
function serverNow() {
  return Date.now() + state.clockSkew;
}

function describeAge(mtime) {
  const mins = Math.max(0, Math.round((serverNow() - mtime) / 60000));
  if (mins < 1) return 'Changed less than a minute ago';
  if (mins < 60) return `Changed ${mins} minute${mins === 1 ? '' : 's'} ago`;
  return `Changed ${Math.floor(mins / 60)}h ${mins % 60}m ago`;
}

function applyRecentClass(path, row) {
  const node = state.nodes.get(path);
  if (!node) return;

  if (node.type === 'file') {
    const hit = state.recentFiles.has(path);
    row.classList.toggle('recent', hit);
    if (hit) row.title = describeAge(state.recent.get(path));
    else row.removeAttribute('title');
  } else {
    row.classList.toggle('recent-within', state.recentDirs.has(path));
  }
}

/**
 * Re-derive which of the scanned files are still inside the window and repaint.
 * Cheap enough to run on a timer: it touches only the rows that exist in the DOM.
 */
function refreshRecentHighlights() {
  const files = new Set();
  const dirs = new Set();

  if (state.recentOn) {
    const cutoff = serverNow() - state.recentMinutes * 60000;
    for (const [p, mtime] of state.recent) {
      if (mtime < cutoff) continue;
      files.add(p);
      const parts = p.split('/');
      for (let i = parts.length - 1; i > 0; i--) dirs.add(parts.slice(0, i).join('/'));
    }
  }

  state.recentFiles = files;
  state.recentDirs = dirs;
  for (const [p, row] of state.rows) applyRecentClass(p, row);
  updateRecentNote();
}

function updateRecentNote() {
  if (!state.recentOn) {
    el.recentNote.textContent = '';
    return;
  }
  if (state.recentError) {
    el.recentNote.textContent = state.recentError;
    return;
  }

  // A file can be recent without being in the tree: created since the last
  // Load, or sitting in a skipped folder.
  let inTree = 0;
  let missing = 0;
  for (const p of state.recentFiles) {
    const node = state.nodes.get(p);
    if (node && node.type === 'file') inTree++;
    else missing++;
  }

  let note = `${inTree} recent`;
  if (missing) note += ` · ${missing} new — press Load`;
  if (!state.watching) note += ' · polling';
  el.recentNote.textContent = note;
}

let recentSeq = 0;

async function loadRecent() {
  if (!state.recentOn || !state.root) {
    state.recent = new Map();
    refreshRecentHighlights();
    return;
  }

  const seq = ++recentSeq;
  const root = state.root;
  try {
    const data = await api(
      `/api/recent?dir=${encodeURIComponent(root)}&minutes=${state.recentMinutes}`
    );
    if (seq !== recentSeq || state.root !== root) return; // superseded
    state.recent = new Map(Object.entries(data.files || {}));
    state.clockSkew = data.now - Date.now();
    state.recentError = '';
  } catch (err) {
    if (seq !== recentSeq) return;
    state.recent = new Map();
    state.recentError = err.message;
  }
  refreshRecentHighlights();
}

let recentReloadTimer = null;

function scheduleRecentReload() {
  clearTimeout(recentReloadTimer);
  recentReloadTimer = setTimeout(loadRecent, RECENT_RELOAD_DEBOUNCE_MS);
}

/**
 * Fold a watcher delta into the scan we already have. Cheaper than rescanning,
 * and anything the watcher reports is by definition just-changed.
 */
function applyRecentDelta(changed, removed) {
  for (const [p, mtime] of Object.entries(changed || {})) state.recent.set(p, mtime);
  for (const p of removed || []) state.recent.delete(p);
  refreshRecentHighlights();
}

/**
 * The server watches the browsed root and streams what changed under it, so
 * both tree options follow edits on disk without reloading the app: highlights
 * repaint, and the git filter re-reads so a newly modified file gets a row.
 * Where recursive watching is unavailable the periodic tick polls instead.
 */
let watchSource = null;

function watchWanted() {
  return (state.recentOn || state.gitOnly) && !!state.root;
}

function stopWatching() {
  if (watchSource) {
    watchSource.close();
    watchSource = null;
  }
  clearTimeout(recentReloadTimer);
  clearTimeout(gitRefreshTimer);
  state.watching = false;
}

function startWatching() {
  stopWatching();
  if (!watchWanted()) return;

  watchSource = new EventSource(`/api/watch?dir=${encodeURIComponent(state.root)}`);
  watchSource.onmessage = (event) => {
    const data = JSON.parse(event.data);
    if (data.t === 'change') {
      applyRecentDelta(data.changed, data.removed);
      scheduleGitRefresh();
    } else if (data.t === 'rescan') {
      scheduleRecentReload(); // too big to itemise
      scheduleGitRefresh();
    } else {
      state.watching = data.t === 'ready';
      updateRecentNote();
    }
  };
  // EventSource reconnects on its own; until it does, the tick keeps us honest.
  watchSource.onerror = () => {
    state.watching = false;
    updateRecentNote();
  };
}

setInterval(() => {
  if (state.recentOn) refreshRecentHighlights(); // age files out of the window
  if (state.watching) return;
  // No watcher on this platform — poll, but only for what is switched on.
  if (state.recentOn) loadRecent();
  if (state.gitOnly) refreshGit();
}, RECENT_TICK_MS);

let minutesTimer = null;

function scheduleMinutesChange() {
  clearTimeout(minutesTimer);
  minutesTimer = setTimeout(() => {
    const value = Math.round(Number(el.recentMins.value));
    if (!Number.isFinite(value) || value < 1) return; // mid-edit; wait for a usable number
    state.recentMinutes = Math.min(value, MAX_RECENT_MINUTES);
    if (state.recentMinutes !== value) el.recentMins.value = state.recentMinutes;
    saveSettings();
    loadRecent();
  }, 300);
}

// ------------------------------------------------------------------- command

/**
 * Paths to pass as --source-dir, relative to the browsed root.
 * With "collapse" on, a folder whose files are all selected is emitted once
 * instead of file by file — this keeps the command line short on big selections.
 */
function selectedSourcePaths() {
  if (!el.collapseDirs.checked) return [...state.selected].sort();

  const out = [];
  const walk = (children) => {
    for (const node of children) {
      if (node.type === 'file') {
        if (state.selected.has(node.path)) out.push(node.path);
      } else if (node.files.length && node.files.every((f) => state.selected.has(f))) {
        out.push(node.path);
      } else {
        walk(node.children);
      }
    }
  };
  walk(state.children);
  return out;
}

function toProjectPath(rel) {
  return state.rootPrefix ? `${state.rootPrefix}/${rel}` : rel;
}

function quote(arg) {
  return /[\s"']/.test(arg) ? `"${arg}"` : arg;
}

function splitArgs(input) {
  const out = [];
  let current = '';
  let quoteChar = null;
  let started = false;
  for (const ch of input || '') {
    if (quoteChar) {
      if (ch === quoteChar) quoteChar = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quoteChar = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (current || started) {
        out.push(current);
        current = '';
        started = false;
      }
    } else {
      current += ch;
    }
  }
  if (current || started) out.push(current);
  return out;
}

function buildCommand() {
  const parts = ['sf', 'project', 'deploy', 'start'];
  for (const p of selectedSourcePaths()) parts.push('--source-dir', quote(toProjectPath(p)));
  const org = el.org.value.trim();
  if (org) parts.push('--target-org', quote(org));
  parts.push(...splitArgs(el.extra.value).map(quote));
  return parts.join(' ');
}

/** Windows refuses command lines longer than ~32767 characters. */
const CMD_LIMIT = 30000;

function updatePreview() {
  const command = state.selected.size ? buildCommand() : '';
  el.preview.textContent = command || 'Select at least one file to build the command.';

  el.cmdNote.textContent =
    command.length > CMD_LIMIT
      ? `This command is ${command.length.toLocaleString()} characters. Windows rejects anything over ~32,000 — turn on "Collapse fully-selected folders" above, or select fewer files.`
      : '';

  el.deploy.disabled = !!state.running || state.selected.size === 0;
}

// --------------------------------------------------------------------- fetch

async function api(url, options) {
  const res = await fetch(url, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body;
}

/** Guards against an in-flight load being overtaken by a newer one. */
let loadSeq = 0;

async function loadTree() {
  const dir = el.dir.value.trim();
  if (!dir) return;

  const seq = ++loadSeq;
  el.tree.textContent = 'Loading…';
  try {
    const data = await api(`/api/tree?dir=${encodeURIComponent(dir)}`);
    if (seq !== loadSeq) return; // superseded by a later load
    state.root = data.root;
    state.parent = data.parent;
    state.rootPrefix = data.rootPrefix || '';
    state.children = data.children;
    state.nodes = new Map();
    state.recent = new Map(); // belongs to the previous root
    state.selected.clear();
    state.totalFiles = indexTree(state.children, state.nodes).length;
    state.filter = el.filter.value.trim().toLowerCase();
    state.expandMode = 'default';

    el.dir.value = data.root;
    el.up.disabled = !data.parent;
    // Resolve git before the first render, so a remembered "modified only"
    // does not paint an empty tree first.
    await loadGitStatus();
    if (seq !== loadSeq) return;
    renderTree();
    saveSettings();

    // Highlights are cosmetic, so they trail the tree rather than delaying it.
    startWatching();
    loadRecent();

    el.rootInfo.textContent = '';
    if (data.projectRoot) {
      el.rootInfo.append(`sf runs in ${data.projectRoot}`);
    } else {
      const warn = document.createElement('span');
      warn.className = 'warn';
      warn.textContent = `No sfdx-project.json found above this folder — sf will run in ${data.root}.`;
      el.rootInfo.appendChild(warn);
    }
    if (data.truncated) {
      const warn = document.createElement('span');
      warn.className = 'warn';
      warn.textContent = ` · TRUNCATED: more than ${data.max} entries — only part of the tree is shown. Pick a subfolder, or raise MAX_NODES.`;
      el.rootInfo.appendChild(warn);
    }
  } catch (err) {
    if (seq !== loadSeq) return;
    el.tree.textContent = '';
    el.rootInfo.textContent = '';
    const warn = document.createElement('span');
    warn.className = 'warn';
    warn.textContent = err.message;
    el.rootInfo.appendChild(warn);
  }
}

// -------------------------------------------------------------------- deploy

/**
 * A minimal terminal screen.
 *
 * sf renders progress with Ink, which repaints by emitting "erase N lines,
 * then draw the new frame" — and log-update writes those escapes whether or
 * not it is talking to a real terminal. Appending the stream verbatim stacks
 * up every frame, so instead we keep a line buffer and let the escapes move
 * the cursor and clear lines. The pane then shows the current frame, the way
 * a terminal would.
 */
const MAX_OUTPUT_LINES = 5000;

const screen = {
  lines: [''],
  /** per-line origin, so stderr stays visually distinct */
  kinds: [null],
  row: 0,
  col: 0,
  /** trailing partial escape sequence, carried into the next chunk */
  pending: '',
};

function resetScreen() {
  screen.lines = [''];
  screen.kinds = [null];
  screen.row = 0;
  screen.col = 0;
  screen.pending = '';
}

function ensureRow(row) {
  while (screen.lines.length <= row) {
    screen.lines.push('');
    screen.kinds.push(null);
  }
}

function writeText(text, kind) {
  ensureRow(screen.row);
  let line = screen.lines[screen.row];
  if (line.length < screen.col) line = line.padEnd(screen.col, ' ');
  screen.lines[screen.row] = line.slice(0, screen.col) + text + line.slice(screen.col + text.length);
  screen.kinds[screen.row] = kind;
  screen.col += text.length;
}

function applyCsi(params, final) {
  const nums = params.replace(/[?<>=]/g, '').split(';').map((p) => (p === '' ? NaN : Number(p)));
  const n = Number.isNaN(nums[0]) ? undefined : nums[0];

  switch (final) {
    case 'A': // cursor up — how Ink steps back over the previous frame
      screen.row = Math.max(0, screen.row - (n ?? 1));
      break;
    case 'B':
      screen.row += n ?? 1;
      ensureRow(screen.row);
      break;
    case 'C':
      screen.col += n ?? 1;
      break;
    case 'D':
      screen.col = Math.max(0, screen.col - (n ?? 1));
      break;
    case 'G': // cursor to column
      screen.col = Math.max(0, (n ?? 1) - 1);
      break;
    case 'H':
    case 'f':
      screen.row = Math.max(0, (n ?? 1) - 1);
      screen.col = Math.max(0, (nums[1] || 1) - 1);
      ensureRow(screen.row);
      break;
    case 'J': // erase display
      if ((n ?? 0) === 0) {
        ensureRow(screen.row);
        screen.lines.length = screen.row + 1;
        screen.kinds.length = screen.row + 1;
        screen.lines[screen.row] = screen.lines[screen.row].slice(0, screen.col);
      } else {
        resetScreen();
      }
      break;
    case 'K': { // erase in line
      ensureRow(screen.row);
      const line = screen.lines[screen.row];
      const mode = n ?? 0;
      if (mode === 2) screen.lines[screen.row] = '';
      else if (mode === 1) screen.lines[screen.row] = ' '.repeat(Math.min(screen.col, line.length)) + line.slice(screen.col);
      else screen.lines[screen.row] = line.slice(0, screen.col);
      break;
    }
    default:
      break; // colours (m), cursor show/hide (?25l/h) and friends carry no state
  }
}

function feedScreen(chunk, kind) {
  const input = screen.pending + chunk;
  screen.pending = '';

  let i = 0;
  let text = '';
  const flush = () => {
    if (text) {
      writeText(text, kind);
      text = '';
    }
  };

  while (i < input.length) {
    const ch = input[i];

    if (ch === '\u001b') {
      flush();
      const rest = input.slice(i);
      const csi = /^\u001b\[([0-9;?<>=]*)([@-~])/.exec(rest);
      if (csi) {
        applyCsi(csi[1], csi[2]);
        i += csi[0].length;
        continue;
      }
      // Might be a sequence split across chunk boundaries — hold it back.
      if (/^\u001b\[?[0-9;?<>=]*$/.test(rest)) {
        screen.pending = rest;
        break;
      }
      i += 1; // unrecognised escape: drop the ESC and carry on
      continue;
    }

    if (ch === '\n') {
      flush();
      screen.row++;
      screen.col = 0;
      ensureRow(screen.row);
      i++;
      continue;
    }
    if (ch === '\r') {
      flush();
      screen.col = 0;
      i++;
      continue;
    }
    if (ch === '\b') {
      flush();
      screen.col = Math.max(0, screen.col - 1);
      i++;
      continue;
    }

    text += ch;
    i++;
  }

  flush();

  // Keep the buffer bounded on long deploys.
  const over = screen.lines.length - MAX_OUTPUT_LINES;
  if (over > 0) {
    screen.lines.splice(0, over);
    screen.kinds.splice(0, over);
    screen.row = Math.max(0, screen.row - over);
  }
}

let outputRenderQueued = false;

function appendOutput(text, isError) {
  feedScreen(text, isError ? 'err' : 'out');
  if (outputRenderQueued) return;
  outputRenderQueued = true;
  requestAnimationFrame(() => {
    outputRenderQueued = false;
    renderOutput();
  });
}

function renderOutput() {
  const atBottom = el.output.scrollHeight - el.output.scrollTop - el.output.clientHeight < 40;

  // Group consecutive lines of the same origin, so this is a couple of nodes
  // rather than one per line.
  const frag = document.createDocumentFragment();
  let start = 0;
  for (let i = 1; i <= screen.lines.length; i++) {
    if (i === screen.lines.length || screen.kinds[i] !== screen.kinds[start]) {
      const span = document.createElement('span');
      if (screen.kinds[start] === 'err') span.className = 'stderr';
      span.textContent = screen.lines.slice(start, i).join('\n') + (i < screen.lines.length ? '\n' : '');
      frag.appendChild(span);
      start = i;
    }
  }

  el.output.replaceChildren(frag);
  if (atBottom) el.output.scrollTop = el.output.scrollHeight;
}

function setStatus(text, kind) {
  el.status.textContent = text;
  el.status.className = `status${kind ? ` ${kind}` : ''}`;
}

async function deploy() {
  if (state.running || !state.selected.size) return;

  resetScreen();
  el.output.textContent = '';
  setStatus('Starting…');
  el.deploy.disabled = true;

  let result;
  try {
    result = await api('/api/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        root: state.root,
        paths: selectedSourcePaths(),
        org: el.org.value.trim(),
        extraArgs: el.extra.value,
      }),
    });
  } catch (err) {
    setStatus(err.message, 'bad');
    el.deploy.disabled = false;
    return;
  }

  state.running = result.id;
  el.cancel.disabled = false;
  setStatus('Running…');
  if (result.warning) appendOutput(`${result.warning}\n`, true);
  appendOutput(`$ cd ${result.cwd}\n$ ${result.command}\n\n`);

  const source = new EventSource(`/api/deploy/${result.id}/events`);
  source.onmessage = (event) => {
    const data = JSON.parse(event.data);
    if (data.t === 'out') appendOutput(data.d, false);
    else if (data.t === 'err') appendOutput(data.d, true);
    else if (data.t === 'end') {
      source.close();
      finish(data.code, data.signal);
    }
  };
  source.onerror = () => {
    if (!state.running) return;
    source.close();
    setStatus('Connection to server lost', 'bad');
    finish(null);
  };
}

function finish(code, signal) {
  state.running = null;
  el.cancel.disabled = true;
  if (code === 0) setStatus('Deployment succeeded', 'ok');
  else if (code !== null && code !== undefined) {
    setStatus(`Exited with code ${code}${signal ? ` (${signal})` : ''}`, 'bad');
  }
  updatePreview();
}

async function cancel() {
  if (!state.running) return;
  el.cancel.disabled = true;
  try {
    await api(`/api/deploy/${state.running}/cancel`, { method: 'POST' });
  } catch (err) {
    appendOutput(`${err.message}\n`, true);
  }
}

// ----------------------------------------------------------------------- init

el.load.addEventListener('click', loadTree);
el.dir.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') loadTree();
});
el.up.addEventListener('click', () => {
  if (!state.parent) return;
  el.dir.value = state.parent;
  loadTree();
});

el.filter.addEventListener('input', scheduleFilter);
el.gitOnly.addEventListener('change', async () => {
  state.gitOnly = el.gitOnly.checked;
  // Re-read git on the way in, so the first render is against a current set;
  // the watcher keeps it current from there.
  if (state.gitOnly) await loadGitStatus();
  renderTree();
  startWatching();
  saveSettings();
});
el.recentOn.addEventListener('change', () => {
  state.recentOn = el.recentOn.checked;
  saveSettings();
  startWatching();
  loadRecent();
});
el.recentMins.addEventListener('input', scheduleMinutesChange);

el.expandAll.addEventListener('click', () => setExpandMode('all'));
el.collapseAll.addEventListener('click', () => setExpandMode('none'));
el.clearSel.addEventListener('click', () => {
  state.selected.clear();
  refreshCheckboxes();
});

for (const input of [el.org, el.extra]) {
  input.addEventListener('input', () => {
    updatePreview();
    saveSettings();
  });
}
el.collapseDirs.addEventListener('change', () => {
  updatePreview();
  saveSettings();
});

el.deploy.addEventListener('click', deploy);
el.cancel.addEventListener('click', cancel);

(async function init() {
  const settings = loadSettings();
  el.org.value = settings.org || '';
  el.extra.value = settings.extra || '';
  el.collapseDirs.checked = !!settings.collapseDirs;
  el.gitOnly.checked = !!settings.gitOnly;
  state.gitOnly = !!settings.gitOnly;
  el.recentOn.checked = !!settings.recentOn;
  state.recentOn = !!settings.recentOn;
  state.recentMinutes = Math.min(Math.max(Number(settings.recentMinutes) || 10, 1), MAX_RECENT_MINUTES);
  el.recentMins.value = state.recentMinutes;

  let start = settings.dir;
  if (!start) {
    try {
      start = (await api('/api/init')).suggestion;
    } catch {
      start = '';
    }
  }
  el.dir.value = start || '';
  updatePreview();
  if (el.dir.value) loadTree();
})();
