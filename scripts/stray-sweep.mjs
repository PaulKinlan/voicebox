// scripts/stray-sweep.mjs — kill the servers and browsers a killed gate left behind (voicebox-beads-9xqs).
//
// WHY THIS EXISTS. A gate's per-file child leads its OWN process group so a per-file timeout can take a wedged file and
// its browser down together. The fixtures inside that file lead groups of their own (`tests/lib/server.mjs` and
// `tests/lib/cdp.mjs` both spawn detached, deliberately: a fixture must outlive a test that forgets to stop it). So when
// the GATE ITSELF is killed — `timeout --kill-after` escalates to SIGKILL at rc 137, the reaper kills a spinning lane, a
// person closes the terminal hard — nothing sends the fixture a signal it can handle: no group kill reaches a detached
// grandchild, and SIGKILL cannot be handled at all. The reaper found the result on 2026-10-28: `node …/server.mjs`,
// 121 minutes old, 0% CPU, 106 MB, holding a port in a worktree whose gate had finished hours earlier.
//
// WHAT THIS DOES, and what it deliberately does not. It attributes a process to ONE worktree by its CWD, which is the
// only field a leftover fixture carries that no other lane shares: two lanes running gates on this box have different
// worktrees, so a sweep scoped to `root` cannot touch the other lane's servers. It only considers process shapes a
// fixture produces (`server.mjs`, a browser), only processes that started at or after a caller-supplied instant (so a
// server someone started by hand an hour ago is not swept by a gate run that began a minute ago), and never itself or its
// ancestors. It is not the fleet-wide janitor: `scripts/reap-stale-servers.mjs` reaps by age across every worktree and is
// the right tool for "nobody is looking"; this is the right tool for "the run that owns these is over".
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

/** Use BSD/macOS `ps`/`lsof` fallback only when the default `/proc` is absent (never overriding a test's fake procRoot). */
function usePsFallback(procRoot) {
  return procRoot === "/proc" && !existsSync(procRoot);
}

function canonicalPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function psStartMsOf(pid) {
  const numeric = Number(pid);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return null;
  try {
    const out = execFileSync("ps", ["-p", String(numeric), "-o", "lstart="], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return null;
    const ms = Date.parse(out);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function psListProcesses() {
  try {
    const out = execFileSync("ps", ["-ax", "-ww", "-o", "pid=,ppid=,command="], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const rows = [];
    for (const line of out.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      if (!m) continue;
      rows.push({ pid: Number(m[1]), ppid: Number(m[2]), cmdline: m[3].trim() });
    }
    return rows;
  } catch {
    return [];
  }
}

function psReadCwd(pid) {
  const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  for (const line of out.split("\n")) {
    if (line.startsWith("n") && line.length > 1) return line.slice(1);
  }
  throw new Error("no cwd");
}

function psHasPinnedEnv(pid) {
  try {
    const out = execFileSync("ps", ["eww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    return /(?:^|\s)VOICEBOX_PINNED=1(?:\s|$)/.test(out);
  } catch {
    return false;
  }
}

/**
 * The cmdlines a test fixture produces. Chrome's helper and test binaries are named for what they are.
 *
 * `wasm-worker.mjs` joined this list on 2026-10-29, the hard way: the reaper killed one in this very worktree that had
 * been alive 121 minutes at 81% CPU, orphaned when its file's process was killed by PID rather than by group (the cell
 * is spawned into its parent's group precisely so a GROUP kill reaches it — a per-pid kill of a `node --test` child
 * cannot, and nothing inside a synchronously-growing wasm cell can run to notice). Its cmdline is
 * `node --…flags lib/wasm-worker.mjs`, which none of the shapes above matched, so the sweep would have walked past it.
 */
// HOW WRONG A COMPUTED START TIME CAN BE, and therefore how much slack the upper bound carries
// (voicebox-beads-8n5f). A start is derived from `/proc/uptime` (resolution 1/100 s) and `/proc/<pid>/stat` field 22
// (USER_HZ = 1/100 s), so a process that truly began AFTER the window's end can be REPORTED a few milliseconds
// before it: the reviewer measured a fixture starting 1ms after `at` computing 7ms before it. 50ms covers both
// truncations with margin. The slack only ever SPARES a process, so it can delay sweeping a true fixture by one
// run — never kill one that started after us, which is the direction that loses work.
export const START_UNCERTAINTY_MS = 50;

export const FIXTURE_SHAPES = Object.freeze([
  /(?:^|\/)server\.mjs(?:\s|$)/,
  /(?:^|\/)wasm-worker\.mjs(?:\s|$)/,
  /(?:^|\/)(?:chrome|chromium|chrome_crashpad_handler|headless_shell)(?:\s|$)/,
  /--headless(?:=|\s|$)/,
]);

/**
 * The two numbers a start time needs, read TOGETHER: the wall clock (ms since the epoch) and how long the machine
 * has been up (from `/proc/uptime`). They are only meaningful as a pair (voicebox-beads-6p4u) — deriving the boot
 * instant from one and "now" from another shifts every inferred start into the past by the difference — so this is
 * the only place that reads them, and a test that needs a fixed clock passes an object of this same shape.
 */
export function readClock({ procRoot = "/proc", now = () => Date.now() } = {}) {
  try {
    const uptimeSec = Number(readFileSync(path.join(procRoot, "uptime"), "utf8").split(" ")[0]);
    const wallMs = now();
    if (!Number.isFinite(uptimeSec) || !Number.isFinite(wallMs)) return null;
    return { wallMs, uptimeSec };
  } catch {
    return null;
  }
}

/**
 * Process start time in ms since the epoch, from `/proc/<pid>/stat` field 22 (clock ticks since boot) and
 * `/proc/uptime`. Returns null when the process is gone or the fields are unreadable — never a guess.
 */
export function startMsOf(pid, { procRoot = "/proc", clock = null } = {}) {
  if (usePsFallback(procRoot)) {
    return psStartMsOf(pid);
  }
  try {
    const stat = readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
    // The comm field is parenthesised and may contain spaces, so count from the LAST ')'.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(fields[19]); // field 22 overall, 20th after comm+state
    // THE WALL CLOCK AND THE UPTIME ARE ONE READING (voicebox-beads-6p4u). A start time needs both numbers, and
    // they are only meaningful together: `boot` is derived from /proc/uptime, so the wall clock paired with it has
    // to be the same instant. Taking them separately — a wall clock from earlier with a fresh uptime — backdates
    // every inferred start by the difference. The reviewer measured a process that really began 1s AFTER the
    // run's `at` being computed 9s BEFORE it, when the sweep reused `at` ten seconds late: that is a SIGKILL
    // aimed at a concurrent lane's fixture. So there is no `now` argument to misuse: production calls
    // readClock(), which reads both here, and a test passes a whole `clock` object from that same shape.
    const reading = clock ?? readClock({ procRoot });
    const { wallMs, uptimeSec } = reading ?? {};
    if (!Number.isFinite(ticks) || !Number.isFinite(uptimeSec) || !Number.isFinite(wallMs)) return null;
    const ticksPerSec = 100; // USER_HZ; Linux's fixed value for this field
    // Epoch ms of the process's start: the machine booted (wall - uptime) and the process has run `ticks` since then.
    // Subtracting instead of adding puts every start time near the epoch, which silently filters every victim out.
    return Math.round(wallMs - uptimeSec * 1000 + (ticks / ticksPerSec) * 1000);
  } catch {
    return null;
  }
}

/**
 * Whether someone means this process to survive: `VOICEBOX_PINNED=1` in its environment, or a `.pinned-server` marker
 * in the worktree — the same two opt-outs `scripts/reap-stale-servers.mjs` honours, so a lane that starts a server by
 * hand and wants it kept is not fighting both janitors with different rules.
 */
export function isPinned(pid, { root, procRoot = "/proc" } = {}) {
  if (usePsFallback(procRoot)) {
    if (psHasPinnedEnv(pid)) return true;
  } else {
    try {
      if (readFileSync(path.join(procRoot, String(pid), "environ"), "utf8").split("\0").includes("VOICEBOX_PINNED=1")) return true;
    } catch {
      /* the environ is unreadable for another user's process: not pinned by this rule */
    }
  }
  try {
    return existsSync(path.join(root, ".pinned-server"));
  } catch {
    return false;
  }
}

/**
 * Every process that looks like a leaked fixture of `root`, as `{ pid, cmdline, cwd, startMs }`.
 *
 * `since` is the instant the run that may have leaked them began: a process older than that is somebody else's and is
 * left alone. `exclude` is a pid list (this process and its ancestors) that can never be a victim.
 */
export function strayChildren({
  root,
  since = 0,
  until = Number.POSITIVE_INFINITY,
  exclude = [],
  shapes = FIXTURE_SHAPES,
  procRoot = "/proc",
  // A TEST seam only: a whole clock reading ({wallMs, uptimeSec}) from readClock()'s shape, so a fixed clock
  // cannot be half-injected (voicebox-beads-6p4u). Production passes nothing and each pid's pair is read together.
  clock = null,
  readCwd = null,
} = {}) {
  if (!root) throw new Error("strayChildren: root is required — a sweep with no worktree would be a box-wide kill");
  const wanted = path.resolve(root);
  const wantedCanonical = canonicalPath(wanted);
  const skip = new Set(exclude.map(Number).filter(Number.isFinite));
  const psMode = usePsFallback(procRoot);
  const resolveCwd = readCwd ?? (psMode ? psReadCwd : (pid) => readlinkSync(path.join(procRoot, String(pid), "cwd")));

  let candidates;
  if (psMode) {
    candidates = psListProcesses();
  } else {
    let pids;
    try {
      pids = readdirSync(procRoot).filter((name) => /^\d+$/.test(name));
    } catch {
      return [];
    }
    candidates = [];
    for (const name of pids) {
      const pid = Number(name);
      if (skip.has(pid)) continue;
      let cmdline;
      try {
        cmdline = readFileSync(path.join(procRoot, name, "cmdline"), "utf8").replace(/\0/g, " ").trim();
      } catch {
        continue;
      }
      candidates.push({ pid, cmdline });
    }
  }

  const found = [];
  for (const { pid, cmdline } of candidates) {
    if (skip.has(pid)) continue;
    if (!cmdline || !shapes.some((shape) => shape.test(cmdline))) continue;
    let cwd;
    try {
      cwd = resolveCwd(pid);
    } catch {
      continue; // gone, or not ours to read
    }
    if (canonicalPath(cwd) !== wantedCanonical) continue;
    if (isPinned(pid, { root: wanted, procRoot })) continue;
    // FAIL CLOSED. The start time is one of the three facts that make a process ours to kill; if it cannot be read we
    // cannot prove the process started during this run, and an unreadable /proc is not a licence to kill a server that
    // was already there. Before this, a missing startMs skipped the age guard entirely and made EVERY fixture in the
    // worktree a victim (review finding on voicebox-beads-9xqs, P2).
    const startMs = startMsOf(pid, { procRoot, clock });
    if (startMs === null || startMs < since) continue;
    // `until` is the other half of a window: a start AFTER it belongs to a later run (our own children, when the sweep
    // runs beside them), so it is not a victim of this sweep either. A start AT it belongs to this run as well — the
    // start time is derived from `uptime` and a tick count, so an instant can be reported as the boundary itself, and
    // treating that as "earlier" is how a fixture started this very moment was swept by the run that started it
    // (voicebox-beads-n2g8: 195 of 200 reads classified the just-started fixture as residue).
    //
    // And the comparison carries START_UNCERTAINTY_MS of slack, because those two numbers are quantised: a process
    // that really began 1ms after the bound is REPORTED up to ~8ms before it, which `>=` alone cannot see
    // (voicebox-beads-8n5f). The slack errs towards sparing, so it can never kill a newer fixture.
    if (startMs >= until - START_UNCERTAINTY_MS) continue;
    found.push({ pid, cmdline, cwd: wanted, startMs });
  }
  return found;
}

/** SIGKILL each stray's whole process group (a fixture may have children of its own), then the pid as a fallback. */
export function killStrays(victims, { kill = (pid, signal) => process.kill(pid, signal) } = {}) {
  const killed = [];
  for (const { pid } of victims) {
    try {
      kill(-pid, "SIGKILL");
      killed.push(pid);
      continue;
    } catch {
      /* not a group leader, or already gone */
    }
    try {
      kill(pid, "SIGKILL");
      killed.push(pid);
    } catch {
      /* already gone */
    }
  }
  return killed;
}

/**
 * The previous run's residue, for a run that is only now starting (`voicebox-beads-qy8m`).
 *
 * A run SIGKILLed at its bound (`timeout --kill-after`, rc 137) runs no handler, so the fixtures it started are
 * reachable only by the NEXT run in the same worktree. Both runners therefore sweep a window that ENDS at the instant
 * they began and reaches back `windowSecs` (default four hours — the fleet janitor's threshold, so this never claims
 * anything the janitor would not). The window's upper bound is what makes it safe: a fixture this run starts is later
 * than `at`, so it can never be the victim of its own run's start sweep.
 */
export const STRAY_PREVIOUS_SECS = 4 * 3600;
export function sweepPreviousFixtures({
  root,
  at = Date.now(),
  windowSecs = Number(process.env.VOICEBOX_STRAY_PREVIOUS_SECS ?? STRAY_PREVIOUS_SECS),
  procRoot = "/proc",
  ...rest
} = {}) {
  if (!(windowSecs > 0)) return { victims: [], killed: [] };
  // `until: at` is the window's end; the START times are measured with their own clock reading inside startMsOf.
  // Handing `at` down as that clock was the 6p4u defect: it backdates every start by the sweep's own delay, so a
  // fixture that began after `at` — a concurrent lane's — looked like the previous run's and was killed.
  return sweepStrays({ root, since: at - windowSecs * 1000, until: at, procRoot, ...rest });
}

/** `strayChildren` + `killStrays`, with this process and its ancestors always excluded. */
export function sweepStrays({ root, since = 0, until = Number.POSITIVE_INFINITY, procRoot = "/proc", ...rest } = {}) {
  const ancestors = [];
  if (usePsFallback(procRoot)) {
    const ppidByPid = new Map(psListProcesses().map((p) => [p.pid, p.ppid]));
    const seen = new Set();
    for (let pid = process.pid; pid > 1 && !seen.has(pid); ) {
      seen.add(pid);
      ancestors.push(pid);
      pid = ppidByPid.get(pid) ?? 0;
    }
  } else {
    for (let pid = process.pid; pid > 1; ) {
      ancestors.push(pid);
      try {
        const stat = readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
        pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]); // field 4: ppid
      } catch {
        break;
      }
    }
  }
  const victims = strayChildren({ root, since, until, exclude: ancestors, procRoot, ...rest });
  return { victims, killed: killStrays(victims) };
}
