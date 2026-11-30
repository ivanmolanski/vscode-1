#!/usr/bin/env node
'use strict';
// pid-governor: keeps the container under its process/thread limit.
//
// Railway caps the container's pids cgroup (pids.max=1000 per the Dockerfile
// note). Stdio MCP servers started by the editor are the processes that pile
// up: they are orphaned when their client goes away, or left dormant while
// attached. Every PID_GOVERNOR_INTERVAL seconds this reads /proc and reaps
// only processes whose command line matches the MCP allowlist below.
// Editor, daemon (headroom, autossh, privoxy, socat) and shell processes are
// never matched, whatever their parent.
//
// Rules, each run once per tick:
//  1. Orphans: an MCP root whose parent is PID 1 for MCP_ORPHAN_GRACE seconds
//     is reaped. Nothing is attached to it any more.
//  2. Duplicates: more than MAX_PER_SERVER live roots of one server class are
//     reaped, least recently active first, once idle for PID_EVICT_IDLE seconds.
//  3. Pressure: at PID_HIGH_PCT of the limit, attached MCP roots idle for
//     PID_EVICT_IDLE seconds are reaped, longest idle first, until usage falls
//     below PID_TARGET_PCT. Below PID_HIGH_PCT an attached idle server is left
//     alone, because its client may still hold the stdio pipe.
//
// Activity is measured on the subtree: a root is active while any process it
// spawned (npx -> node, ssh -> docker dial-stdio) consumes CPU.
// Kill: SIGTERM to the subtree, wait PID_KILL_GRACE seconds, SIGKILL survivors.
// The MCP spec's first step (closing the server's stdin) is not possible from
// outside the process, so SIGTERM is the first signal. Each signal rechecks
// the process starttime in /proc/<pid>/stat so a reused PID is never signalled.

const fs = require('fs');

function num(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return def;
  const v = Number(raw);
  return Number.isFinite(v) ? v : def;
}

const CFG = {
  intervalMs: num('PID_GOVERNOR_INTERVAL', 15) * 1000,
  highPct: num('PID_HIGH_PCT', 75),
  targetPct: num('PID_TARGET_PCT', 60),
  orphanGraceMs: num('MCP_ORPHAN_GRACE', 60) * 1000,
  evictIdleMs: num('PID_EVICT_IDLE', 120) * 1000,
  maxPerServer: num('MCP_MAX_PER_SERVER', 3),
  killGraceMs: num('PID_KILL_GRACE', 5) * 1000,
  limitOverride: num('PID_LIMIT', 0),
  dryRun: process.env.PID_GOVERNOR_DRY_RUN === '1',
  logPath: process.env.PID_GOVERNOR_LOG || '/config/.pid-governor.log',
};
const LOG_MAX_BYTES = 1024 * 1024;
const SELF = process.pid;

// Reapable server classes. Matched against the space-joined command line.
const CLASSES = [
  ['context7', /@upstash\/context7-mcp/],
  ['mcp-server', /@modelcontextprotocol\/server-/],
  ['github-mcp', /github-mcp-server/],
  ['brave-search-docker', /mcp\/brave-search/],
  ['railway-mcp', /railway mcp proxy/],
  ['docker-stdio', /docker run -i --rm/],
  ['docker-dial-stdio', /docker system dial-stdio/],
];

function classify(cmd) {
  for (const [name, re] of CLASSES) if (re.test(cmd)) return name;
  return null;
}

// Shells whose command line can carry an MCP package name (e.g. in a `-c`
// payload or a script path) without the process actually being an MCP server.
const SHELLS = new Set(['bash', 'sh', 'dash', 'zsh', 'ash', 'ksh', 'mksh', 'yash', 'posh', 'sash']);

// Split a raw `/proc/<pid>/cmdline` (NUL-separated, trailing NUL) into argv.
// Empty argv elements (consecutive NULs) are preserved; only the final empty
// element produced by the terminating NUL is dropped. Falls back to whitespace
// splitting for non-/proc sources that contain no NULs.
function parseArgs(raw) {
  const s = String(raw);
  if (s === '') return [];
  if (s.indexOf('\0') !== -1) {
    const parts = s.split('\0');
    if (parts[parts.length - 1] === '') parts.pop();
    return parts;
  }
  const t = s.trim();
  return t === '' ? [] : t.split(/\s+/);
}

// Basename of an argv0 token, with any leading `-` stripped (login shells use
// e.g. `-bash`) so `/usr/bin/bash`, `bash`, and `-bash` all resolve to `bash`.
function shellBase(tok) {
  if (!tok) return '';
  const i = tok.lastIndexOf('/');
  return (i === -1 ? tok : tok.slice(i + 1)).replace(/^-+/, '');
}

// True when the shell was invoked in command-string mode: a `-c` flag appears
// among the option arguments, whether standalone (`-c`), combined (`-ec`,
// `-lc`), or after an arg-taking option (`-o pipefail -c`, `-O opt -c`). Stops
// at the first non-option token (the command name) or at `--`.
function hasCommandFlag(argv, start) {
  for (let j = start; j < argv.length; j++) {
    const t = argv[j];
    if (t === '--') return false;
    if (t.length < 2 || t[0] !== '-') return false;
    if (t[1] === '-') {
      // Long option; only `--rcfile` takes a separate argument we must skip.
      const name = t.slice(2).split('=')[0];
      if (name === 'rcfile' && !t.includes('=')) j++;
      continue;
    }
    if (t.slice(1).includes('c')) return true; // -c, or combined e.g. -ec/-lc
    if (t === '-o' || t === '-O') j++; // option-name value is the next token
  }
  return false;
}

// A shell wrapper is a shell invoked in command-string mode (`bash -c "..."`,
// `sh -lc ...`, `env VAR=x bash -c ...`). Such a process can carry an MCP
// package name in its arguments without being an MCP server, so it is excluded
// from classification. Its MCP child is still a root, because the child's
// nearest non-shell ancestor is not in the same class, so skipping the wrapper
// loses nothing. Shell invocations without a `-c`-style flag (e.g.
// `bash script.sh`, interactive shells) are NOT wrappers and stay classifiable.
function isShellWrapper(raw) {
  const argv = parseArgs(raw);
  if (argv.length < 2) return false;
  let si = -1;
  if (SHELLS.has(shellBase(argv[0]))) {
    si = 0;
  } else if (shellBase(argv[0]) === 'env') {
    for (let i = 1; i < argv.length; i++) {
      const b = shellBase(argv[i]);
      if (SHELLS.has(b)) { si = i; break; }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i])) continue; // VAR=val
      if (argv[i].startsWith('-')) continue; // env's own flags (e.g. -i, -S)
      break;
    }
  }
  if (si < 0) return false;
  return hasCommandFlag(argv, si + 1);
}

function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (e) {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  try {
    const st = fs.statSync(CFG.logPath, { throwIfNoEntry: false });
    if (st && st.size > LOG_MAX_BYTES) fs.renameSync(CFG.logPath, `${CFG.logPath}.1`);
    fs.appendFileSync(CFG.logPath, line);
  } catch (e) {
    process.stderr.write(line);
  }
}

// /proc/<pid>/stat fields after the comm field, which is wrapped in parens and
// may contain spaces: index 0 is state (field 3), 1 ppid (4), 11 utime (14),
// 12 stime (15), 19 starttime (22).
function parseStat(text) {
  return text.slice(text.lastIndexOf(')') + 2).split(' ');
}

function readProcs() {
  const procs = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync('/proc');
  } catch (e) {
    return procs;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const stat = readText(`/proc/${pid}/stat`);
    if (stat === null) continue;
    const f = parseStat(stat);
    const state = f[0];
    let tasks = 0;
    try {
      tasks = fs.readdirSync(`/proc/${pid}/task`).length;
    } catch (e) {
      // exited while scanning
    }
    const rawCmd = state === 'Z' ? '' : (readText(`/proc/${pid}/cmdline`) || '');
    const cmd = state === 'Z' ? '' : rawCmd.replace(/\0/g, ' ').trim();
    // Classify first; only run the (more expensive) shell-wrapper check on the
    // processes that would otherwise match an MCP class, so the common case does
    // not pay for it.
    let cls = null;
    if (state !== 'Z') {
      const c = classify(cmd);
      if (c !== null && !isShellWrapper(rawCmd)) cls = c;
    }
    procs.set(pid, {
      pid,
      state,
      ppid: Number(f[1]),
      ticks: Number(f[11]) + Number(f[12]),
      start: f[19],
      tasks,
      cmdline: rawCmd,
      cmd,
      cls,
      active: 0,
      orphanSince: null,
    });
  }
  return procs;
}

// Last-seen state per process, keyed by pid and starttime so a reused PID is a
// new process.
const seen = new Map();

function track(snap, now) {
  const next = new Map();
  for (const p of snap.procs.values()) {
    const key = `${p.pid}:${p.start}`;
    const prev = seen.get(key);
    let active = prev ? prev.active : now;
    if (prev && prev.ticks !== p.ticks) active = now;
    let orphanSince = null;
    if (p.cls && p.ppid === 1) orphanSince = prev && prev.orphanSince !== null ? prev.orphanSince : now;
    next.set(key, { ticks: p.ticks, active, orphanSince });
    p.active = active;
    p.orphanSince = orphanSince;
  }
  seen.clear();
  for (const [k, v] of next) seen.set(k, v);
}

function scan() {
  const now = Date.now();
  const procs = readProcs();
  const children = new Map();
  let total = 0;
  for (const p of procs.values()) {
    total += p.tasks;
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p.pid);
  }
  const snap = { procs, children, total };
  track(snap, now);
  return snap;
}

function subtree(snap, pid) {
  const out = [];
  const stack = [pid];
  const visited = new Set();
  while (stack.length) {
    const q = stack.pop();
    if (visited.has(q)) continue;
    visited.add(q);
    const p = snap.procs.get(q);
    if (p) out.push(p);
    for (const c of snap.children.get(q) || []) stack.push(c);
  }
  return out;
}

function lastActive(snap, root) {
  return Math.max(...subtree(snap, root.pid).map((p) => p.active));
}

// PIDs that must never be signalled: PID 1, the governor, and its ancestors
// (entrypoint shell, tini, container runtime shim).
function protectedSet(snap) {
  const set = new Set([1, SELF]);
  let cur = snap.procs.get(SELF);
  while (cur && !set.has(cur.ppid)) {
    set.add(cur.ppid);
    cur = snap.procs.get(cur.ppid);
  }
  return set;
}

// Roots: MCP processes whose nearest non-shell ancestor is not in the same
// class. Each root stands for one server instance, and its subtree is the
// instance. Same-class ancestors reachable through shell wrappers (e.g. a
// classified launcher that spawns its server via `sh -c`) are collapsed, so a
// single instance is not counted twice.
function roots(snap) {
  const out = [];
  for (const p of snap.procs.values()) {
    if (!p.cls) continue;
    let cur = snap.procs.get(p.ppid);
    while (cur && cur.cls === null && isShellWrapper(cur.cmdline)) {
      cur = snap.procs.get(cur.ppid); // transparent shell wrapper; keep looking
    }
    if (cur && cur.cls === p.cls) continue;
    out.push(p);
  }
  return out;
}

function alwaysPlan(snap, now) {
  const prot = protectedSet(snap);
  const rs = roots(snap).filter((r) => !prot.has(r.pid));
  const out = [];
  for (const r of rs) {
    if (r.orphanSince !== null && now - r.orphanSince >= CFG.orphanGraceMs) {
      out.push({ root: r, why: 'orphan' });
    }
  }
  const byClass = new Map();
  for (const r of rs) {
    if (r.orphanSince !== null) continue;
    if (!byClass.has(r.cls)) byClass.set(r.cls, []);
    byClass.get(r.cls).push(r);
  }
  for (const [cls, list] of byClass) {
    if (list.length <= CFG.maxPerServer) continue;
    // lastActive walks the subtree; cache it once per root instead of inside sort.
    const withLast = list
      .map((r) => ({ root: r, last: lastActive(snap, r) }))
      .sort((a, b) => b.last - a.last);
    // Index loop from maxPerServer avoids a per-tick slice() allocation for any
    // over-limit class.
    for (let i = CFG.maxPerServer; i < withLast.length; i++) {
      const entry = withLast[i];
      if (now - entry.last >= CFG.evictIdleMs) {
        out.push({ root: entry.root, why: `duplicate ${cls} beyond ${CFG.maxPerServer}` });
      }
    }
  }
  return out;
}

function pressureCandidates(snap, now) {
  const prot = protectedSet(snap);
  return roots(snap)
    .filter((r) => !prot.has(r.pid) && r.orphanSince === null)
    .map((r) => ({ root: r, last: lastActive(snap, r) }))
    .filter((x) => now - x.last >= CFG.evictIdleMs)
    .sort((a, b) => a.last - b.last);
}

function readCurrent(snap) {
  for (const f of ['/sys/fs/cgroup/pids.current', '/sys/fs/cgroup/pids/pids.current']) {
    const v = readText(f);
    if (v !== null && /^\d+$/.test(v.trim())) return { n: Number(v.trim()), src: 'cgroup' };
  }
  return { n: snap.total, src: 'counted' };
}

// Returns { n, src }. When a finite, positive limit is visible, n is that
// number and src its source (PID_LIMIT, the cgroup pids.max path, or
// RLIMIT_NPROC). When no usable limit is visible, n is null and src is a
// descriptive reason (e.g. "pids.max=max, RLIMIT_NPROC=unlimited"). The
// pressure rule is off when n is null; orphan and duplicate reaping still run.
// PID_LIMIT sets an explicit limit.
function readLimit() {
  if (CFG.limitOverride > 0) return { n: CFG.limitOverride, src: 'PID_LIMIT' };
  const notes = [];
  let sawCgroup = false;
  for (const f of ['/sys/fs/cgroup/pids.max', '/sys/fs/cgroup/pids/pids.max']) {
    const raw = readText(f);
    if (raw === null) continue; // this cgroup layout is not present
    sawCgroup = true;
    const v = raw.trim();
    if (/^\d+$/.test(v) && Number(v) > 0) return { n: Number(v), src: f };
    notes.push(`pids.max=${v || 'empty'}`);
    break; // the first present pids.max is authoritative for this layout
  }
  const limits = readText('/proc/self/limits') || '';
  const m = limits.match(/^Max processes\s+(\S+)/m);
  if (m) {
    if (/^\d+$/.test(m[1]) && Number(m[1]) > 0) return { n: Number(m[1]), src: 'RLIMIT_NPROC' };
    notes.push(`RLIMIT_NPROC=${m[1]}`);
  }
  if (!sawCgroup && !m) notes.push('no pids cgroup and no RLIMIT_NPROC');
  return { n: null, src: notes.length ? notes.join(', ') : 'no finite limit visible' };
}

function alive(p) {
  const s = readText(`/proc/${p.pid}/stat`);
  if (s === null) return false;
  const f = parseStat(s);
  return f[19] === p.start && f[0] !== 'Z';
}

function signal(p, sig) {
  if (!alive(p)) return;
  try {
    process.kill(p.pid, sig);
  } catch (e) {
    // EPERM or already gone
  }
}

// Reap the MCP instance rooted at `root`. Returns false if the root is no
// longer the same process in `snap`.
async function reap(snap, root, why) {
  const cur = snap.procs.get(root.pid);
  if (!cur || cur.start !== root.start) return false;
  const prot = protectedSet(snap);
  const targets = subtree(snap, root.pid).filter((p) => !prot.has(p.pid) && p.state !== 'Z');
  const label = `${root.cls} pid=${root.pid} members=${targets.length} why=${why} cmd=${root.cmd.slice(0, 160)}`;
  if (CFG.dryRun) {
    log(`dry-run reap ${label}`);
    return true;
  }
  log(`reap ${label}`);
  for (const p of targets) signal(p, 'SIGTERM');
  await sleep(CFG.killGraceMs);
  const survivors = targets.filter((p) => alive(p));
  for (const p of survivors) signal(p, 'SIGKILL');
  if (survivors.length) log(`sigkill ${survivors.length} survivor(s) of pid=${root.pid}`);
  return true;
}

let inPressure = false;
let stuck = false;
let noLimitLogged = false;

async function tick() {
  const now = Date.now();
  const limit = readLimit();
  let snap = scan();

  for (const item of alwaysPlan(snap, now)) {
    await reap(snap, item.root, item.why);
  }

  // No usable limit (null, or a non-positive value such as a cgroup reporting
  // 0): pressure mode is off. Checked before the second scan so the no-limit
  // path skips an extra /proc walk on every tick.
  if (limit.n == null || limit.n <= 0) {
    if (!noLimitLogged) {
      noLimitLogged = true;
      log(`pressure rule off: no finite pids limit visible (${limit.src}); set PID_LIMIT to enable it`);
    }
    // Pressure rule is disabled, so ensure prior pressure state does not remain latched.
    inPressure = false;
    stuck = false;
    return;
  }

  // A usable limit is visible again; allow the "pressure rule off" log to re-emit on future transitions.
  noLimitLogged = false;

  snap = scan();
  let cur = readCurrent(snap);
  let pct = (cur.n / limit.n) * 100;
  if (pct < CFG.highPct) {
    if (inPressure) log(`pressure ended pids=${cur.n}/${limit.n} at ${pct.toFixed(1)}%`);
    inPressure = false;
    stuck = false;
    return;
  }
  if (!inPressure) {
    inPressure = true;
    log(`pressure pids=${cur.n}/${limit.n} (${cur.src}, limit ${limit.src}) at ${pct.toFixed(1)}%`);
  }
  for (const c of pressureCandidates(snap, Date.now())) {
    if (pct < CFG.targetPct) break;
    await reap(snap, c.root, 'pressure');
    snap = scan();
    cur = readCurrent(snap);
    pct = (cur.n / limit.n) * 100;
  }
  if (pct < CFG.targetPct) {
    stuck = false;
    return;
  }
  if (!stuck) {
    stuck = true;
    log(`pressure not relieved pids=${cur.n}/${limit.n} at ${pct.toFixed(1)}%: no idle MCP process left to reap`);
  }
}

async function main() {
  const limit = readLimit();
  log(
    `start interval=${CFG.intervalMs / 1000}s high=${CFG.highPct}% target=${CFG.targetPct}% ` +
      `orphan_grace=${CFG.orphanGraceMs / 1000}s evict_idle=${CFG.evictIdleMs / 1000}s ` +
      `max_per_server=${CFG.maxPerServer} kill_grace=${CFG.killGraceMs / 1000}s ` +
      `dry_run=${CFG.dryRun} limit=${limit.n ?? 'none'} (${limit.src})`,
  );
  for (;;) {
    try {
      await tick();
    } catch (e) {
      log(`error ${e && e.stack ? e.stack : e}`);
    }
    await sleep(CFG.intervalMs);
  }
}

main();
