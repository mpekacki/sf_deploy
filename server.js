'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');

const PORT = Number(process.env.PORT) || 4747;
const PUBLIC_DIR = path.join(__dirname, 'public');

// Directories that are never worth showing in a Salesforce project tree.
const SKIP_DIRS = new Set(['node_modules', '.git', '.sfdx', '.sf', '.localdevserver', '.vscode']);
// Scanning is cheap (~60ms for 40k entries); this is a runaway guard, not a
// performance limit. The browser renders the tree lazily, so it can cope.
const MAX_NODES = Number(process.env.MAX_NODES) || 200000;
// Upper bound for the "changed in the last N minutes" window: 30 days.
const MAX_RECENT_MINUTES = 60 * 24 * 30;

/** In-flight and finished deployments, keyed by id. */
const deployments = new Map();

// ---------------------------------------------------------------- filesystem

function buildTree(root) {
  let count = 0;
  let truncated = false;

  function walk(abs, rel) {
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return [];
    }
    entries.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1;
      const bd = b.isDirectory() ? 0 : 1;
      return ad !== bd ? ad - bd : a.name.localeCompare(b.name);
    });

    const out = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue;
      if (count >= MAX_NODES) {
        truncated = true;
        break;
      }
      count++;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push({
          name: entry.name,
          path: childRel,
          type: 'dir',
          children: walk(path.join(abs, entry.name), childRel),
        });
      } else if (entry.isFile()) {
        out.push({ name: entry.name, path: childRel, type: 'file' });
      }
    }
    return out;
  }

  const children = walk(root, '');
  return { children, truncated };
}

/**
 * Modification times of every file under `root` touched at or after `cutoff`,
 * keyed by the same relative paths buildTree produces.
 *
 * Unlike buildTree this has to stat each file, so it is kept separate — the
 * tree scan stays cheap for everyone who never turns highlighting on.
 */
function scanRecent(root, cutoff) {
  const files = {};
  let count = 0;

  function walk(abs, rel) {
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue;
      if (count >= MAX_NODES) return;
      count++;
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(childAbs, childRel);
      } else if (entry.isFile()) {
        let stat;
        try {
          stat = fs.statSync(childAbs, { throwIfNoEntry: false });
        } catch {
          continue; // unreadable; nothing to highlight
        }
        if (stat && stat.mtimeMs >= cutoff) files[childRel] = Math.round(stat.mtimeMs);
      }
    }
  }

  walk(root, '');
  return files;
}

// ------------------------------------------------------------------- watching

/**
 * One recursive watcher per browsed root, shared by every connected client, so
 * the UI follows edits on disk without reloading or polling.
 *
 * The watcher names the paths that changed, and only those get stat'd — a full
 * scan costs ~1.4s on a 63,000-file tree, which is far too much to repeat on
 * every save. So clients scan once and then live on these deltas.
 *
 * Recursive watching is native on Windows and macOS, and needs Node 20 on
 * Linux. Where it is unavailable the client is told so and falls back to
 * polling, so the feature degrades rather than breaking.
 */
const watchers = new Map();

const WATCH_DEBOUNCE_MS = 300;
// Past this many paths in one batch, a full rescan is the cheaper answer —
// and keeps a `git checkout` from building an enormous event.
const MAX_WATCH_BATCH = 5000;

function sendEvent(res, event) {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

/** True for paths inside a folder the tree hides — editors churn these. */
function inSkippedDir(filename) {
  return filename.split('/').some((segment) => SKIP_DIRS.has(segment));
}

function flushWatch(root, entry) {
  entry.timer = null;
  const pending = entry.pending;
  entry.pending = new Set();

  if (pending.size > MAX_WATCH_BATCH) {
    for (const client of entry.clients) sendEvent(client, { t: 'rescan' });
    return;
  }

  const changed = {};
  const removed = [];
  for (const rel of pending) {
    let stat;
    try {
      stat = fs.statSync(path.join(root, rel.split('/').join(path.sep)), { throwIfNoEntry: false });
    } catch {
      continue; // unreadable; leave whatever the client already has
    }
    if (!stat) removed.push(rel);
    else if (stat.isFile()) changed[rel] = Math.round(stat.mtimeMs);
  }

  if (!removed.length && !Object.keys(changed).length) return;
  for (const client of entry.clients) sendEvent(client, { t: 'change', changed, removed });
}

function acquireWatch(root, res) {
  let entry = watchers.get(root);

  if (!entry) {
    entry = {
      watcher: null,
      clients: new Set(),
      /** paths changed since the last flush, relative to root, posix-style */
      pending: new Set(),
      timer: null,
      supported: true,
      reason: '',
    };
    const fail = (err) => {
      entry.supported = false;
      entry.reason = err.message;
      for (const client of entry.clients) sendEvent(client, { t: 'unsupported', reason: err.message });
    };

    try {
      entry.watcher = fs.watch(root, { recursive: true, persistent: false }, (_type, filename) => {
        // A null filename means the platform could not say what changed.
        if (!filename) {
          for (const client of entry.clients) sendEvent(client, { t: 'rescan' });
          return;
        }
        const rel = String(filename).split(/[\\/]/).join('/');
        if (inSkippedDir(rel)) return;

        // One save fires several events; batch them into a single message.
        entry.pending.add(rel);
        if (!entry.timer) entry.timer = setTimeout(() => flushWatch(root, entry), WATCH_DEBOUNCE_MS);
      });
      entry.watcher.on('error', fail);
    } catch (err) {
      fail(err);
    }
    watchers.set(root, entry);
  }

  entry.clients.add(res);
  return entry;
}

function releaseWatch(root, res) {
  const entry = watchers.get(root);
  if (!entry) return;
  entry.clients.delete(res);
  if (entry.clients.size) return;

  if (entry.timer) clearTimeout(entry.timer);
  if (entry.watcher) entry.watcher.close();
  watchers.delete(root);
}

/**
 * `sf` must run from the sfdx project root (the directory holding
 * sfdx-project.json), and --source-dir paths are resolved from there.
 * Walk up from the browsed directory to find it.
 */
function findProjectRoot(dir) {
  let current = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(current, 'sfdx-project.json'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function toPosixRelative(from, to) {
  const rel = path.relative(from, to);
  return rel.split(path.sep).join('/');
}

// ----------------------------------------------------------------------- git

function runCommand(cmd, args, cwd) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: process.env, windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: err.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Files with uncommitted changes, as paths relative to `root`.
 *
 * `-z` avoids git's path quoting for non-ASCII and spaces; records are
 * NUL-separated, and a rename/copy record is followed by its source path.
 */
async function gitModified(root) {
  const top = await runCommand('git', ['rev-parse', '--show-toplevel'], root);
  if (top.code !== 0) {
    return {
      available: false,
      reason: top.code === -1 ? 'git was not found on PATH' : 'Not a git repository',
    };
  }
  const repoRoot = path.resolve(top.stdout.trim());

  const status = await runCommand(
    'git',
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    root
  );
  if (status.code !== 0) {
    return { available: false, reason: status.stderr.trim().split('\n')[0] || 'git status failed' };
  }

  const modified = [];
  const records = status.stdout.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.length < 4) continue;

    const x = record[0];
    const y = record[1];
    const gitPath = record.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++; // skip the source path
    if (x === 'D' || y === 'D') continue; // deleted; nothing to deploy with --source-dir

    const rel = toPosixRelative(root, path.resolve(repoRoot, gitPath));
    if (!rel || rel.startsWith('..')) continue; // outside the browsed directory
    modified.push(rel);
  }

  return { available: true, repoRoot, modified };
}

// ------------------------------------------------------------ argument logic

/** Split a raw flag string like `-c -r -g --json` into argv, honouring quotes. */
function splitArgs(input) {
  const out = [];
  let current = '';
  let quote = null;
  let started = false;

  for (const ch of String(input || '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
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

function buildArgs({ paths, org, extraArgs }) {
  const args = ['project', 'deploy', 'start'];
  for (const p of paths) args.push('--source-dir', p);
  if (org) args.push('--target-org', org);
  args.push(...splitArgs(extraArgs));
  return args;
}

/** Human-readable rendering of the command, for display in the UI. */
function renderCommand(args) {
  const shown = args.map((a) => (/[\s"']/.test(a) ? `"${a}"` : a));
  return `sf ${shown.join(' ')}`;
}

/**
 * On Windows `sf` is a .cmd shim, which Node refuses to spawn directly.
 * Build the command line by hand and hand it to cmd.exe verbatim: every
 * argument is double-quoted, so cmd treats its contents literally and shell
 * metacharacters in file paths cannot take effect.
 */
function spawnSf(args, cwd) {
  const env = { ...process.env, FORCE_COLOR: '0' };

  if (process.platform === 'win32') {
    const line = ['sf', ...args.map((a) => `"${String(a).replace(/"/g, '')}"`)].join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      cwd,
      env,
      windowsVerbatimArguments: true,
    });
  }
  return spawn('sf', args, { cwd, env });
}

function killTree(child) {
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

// -------------------------------------------------------------- deploy stream

// Animated progress output can run to many megabytes on a long deploy; only
// keep enough to replay for a client that connects (or reconnects) late.
const MAX_REPLAY_CHARS = 2_000_000;

function broadcast(deployment, event) {
  deployment.events.push(event);
  if (event.d) deployment.replayChars += event.d.length;

  // events[0] is the meta record, which replay always needs.
  while (deployment.replayChars > MAX_REPLAY_CHARS && deployment.events.length > 2) {
    const dropped = deployment.events.splice(1, 1)[0];
    if (dropped.d) deployment.replayChars -= dropped.d.length;
  }

  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of deployment.clients) client.write(payload);
}

function startDeployment({ paths, org, extraArgs, cwd }) {
  const args = buildArgs({ paths, org, extraArgs });
  const command = renderCommand(args);
  const id = randomUUID();

  const deployment = {
    id,
    command,
    cwd,
    events: [],
    replayChars: 0,
    clients: new Set(),
    done: false,
    child: null,
  };
  deployments.set(id, deployment);

  broadcast(deployment, { t: 'meta', command, cwd });

  let child;
  try {
    child = spawnSf(args, cwd);
  } catch (err) {
    broadcast(deployment, { t: 'err', d: `Failed to start sf: ${err.message}\n` });
    broadcast(deployment, { t: 'end', code: -1 });
    deployment.done = true;
    return deployment;
  }

  deployment.child = child;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => broadcast(deployment, { t: 'out', d }));
  child.stderr.on('data', (d) => broadcast(deployment, { t: 'err', d }));

  child.on('error', (err) => {
    broadcast(deployment, { t: 'err', d: `${err.message}\n` });
  });
  child.on('close', (code, signal) => {
    deployment.done = true;
    broadcast(deployment, { t: 'end', code: code === null ? -1 : code, signal });
    for (const client of deployment.clients) client.end();
    deployment.clients.clear();
  });

  return deployment;
}

// ----------------------------------------------------------------- http glue

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 5e6) reject(new Error('Request body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname } = url;

  try {
    if (req.method === 'GET' && pathname === '/api/init') {
      const cwd = process.cwd();
      return sendJson(res, 200, {
        cwd,
        home: os.homedir(),
        suggestion: findProjectRoot(cwd) || cwd,
      });
    }

    if (req.method === 'GET' && pathname === '/api/tree') {
      const dir = url.searchParams.get('dir') || '';
      const root = path.resolve(dir);
      let stat;
      try {
        stat = fs.statSync(root);
      } catch {
        return sendJson(res, 400, { error: `Directory not found: ${root}` });
      }
      if (!stat.isDirectory()) return sendJson(res, 400, { error: `Not a directory: ${root}` });

      const { children, truncated } = buildTree(root);
      const projectRoot = findProjectRoot(root);
      return sendJson(res, 200, {
        root,
        parent: path.dirname(root) === root ? null : path.dirname(root),
        projectRoot,
        rootPrefix: projectRoot ? toPosixRelative(projectRoot, root) : null,
        children,
        truncated,
        max: MAX_NODES,
      });
    }

    if (req.method === 'GET' && pathname === '/api/git') {
      const root = path.resolve(url.searchParams.get('dir') || '');
      if (!fs.existsSync(root)) return sendJson(res, 400, { error: `Directory not found: ${root}` });
      return sendJson(res, 200, await gitModified(root));
    }

    if (req.method === 'GET' && pathname === '/api/recent') {
      const root = path.resolve(url.searchParams.get('dir') || '');
      if (!fs.existsSync(root)) return sendJson(res, 400, { error: `Directory not found: ${root}` });

      const asked = Number(url.searchParams.get('minutes'));
      const minutes = Math.min(Math.max(Number.isFinite(asked) ? asked : 10, 1), MAX_RECENT_MINUTES);
      // The client compares against its own clock, so hand it ours to correct by.
      const now = Date.now();
      return sendJson(res, 200, { now, minutes, files: scanRecent(root, now - minutes * 60000) });
    }

    if (req.method === 'GET' && pathname === '/api/watch') {
      const root = path.resolve(url.searchParams.get('dir') || '');
      if (!fs.existsSync(root)) return sendJson(res, 400, { error: `Directory not found: ${root}` });

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const entry = acquireWatch(root, res);
      sendEvent(res, entry.supported ? { t: 'ready' } : { t: 'unsupported', reason: entry.reason });

      const ping = setInterval(() => res.write(': ping\n\n'), 30000);
      req.on('close', () => {
        clearInterval(ping);
        releaseWatch(root, res);
      });
      return undefined;
    }

    if (req.method === 'POST' && pathname === '/api/deploy') {
      const body = await readBody(req);
      const root = path.resolve(body.root || '');
      const selected = Array.isArray(body.paths) ? body.paths : [];

      if (!selected.length) return sendJson(res, 400, { error: 'No files selected.' });
      if (!fs.existsSync(root)) return sendJson(res, 400, { error: `Directory not found: ${root}` });

      const projectRoot = findProjectRoot(root);
      const cwd = projectRoot || root;
      const sourcePaths = selected.map((rel) => toPosixRelative(cwd, path.join(root, rel)));

      const deployment = startDeployment({
        paths: sourcePaths,
        org: (body.org || '').trim(),
        extraArgs: body.extraArgs || '',
        cwd,
      });

      return sendJson(res, 200, {
        id: deployment.id,
        command: deployment.command,
        cwd: deployment.cwd,
        warning: projectRoot ? null : 'No sfdx-project.json found above the selected directory; running sf from the selected directory instead.',
      });
    }

    const streamMatch = pathname.match(/^\/api\/deploy\/([^/]+)\/events$/);
    if (req.method === 'GET' && streamMatch) {
      const deployment = deployments.get(streamMatch[1]);
      if (!deployment) return sendJson(res, 404, { error: 'Unknown deployment' });

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      // Replay anything produced before this client connected.
      for (const event of deployment.events) res.write(`data: ${JSON.stringify(event)}\n\n`);
      if (deployment.done) return res.end();

      deployment.clients.add(res);
      req.on('close', () => deployment.clients.delete(res));
      return undefined;
    }

    const cancelMatch = pathname.match(/^\/api\/deploy\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const deployment = deployments.get(cancelMatch[1]);
      if (!deployment) return sendJson(res, 404, { error: 'Unknown deployment' });
      if (deployment.child && !deployment.done) {
        broadcast(deployment, { t: 'err', d: '\n[cancelled by user]\n' });
        killTree(deployment.child);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET') return serveStatic(req, res, pathname);
    return sendJson(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — sf-deploy-gui may already be running.`);
    console.error(`Open http://127.0.0.1:${PORT}, or start on another port with: PORT=4748 npm start`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}`;
  console.log(`sf-deploy-gui listening on ${url}`);
  console.log(`working directory: ${process.cwd()}`);

  if (!process.env.NO_OPEN) {
    if (process.platform === 'win32') {
      spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'start', '""', url], {
        detached: true,
        stdio: 'ignore',
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  }
});
