// lib/extensions.mjs — the extension system around the pure gate.
//
// WHO OWNS WHAT (bead voicebox-beads-bxx): the model's only door is a
// PROPOSAL — an ordinary tier 1 write into workspace/proposals/ (inside its
// root, reported, revertible). The HOST owns everything else: the extension
// directory (extensions/, outside the workspace root, unreachable by the
// model's containment), the admission decision, and the registry rebuild —
// which is the reload. There is no model-reachable register or reload: the
// resolver's verbs are make-tool (propose) and tool (call an admitted tool),
// and nothing else touches the loaded set.
//
// The runtime hands admitted tools INTERFACES, never ambient authority: the
// IO primitives resolve inside the project root or refuse, and the network
// primitive is a mediated fetch that refuses unlisted hosts and counts the
// budget. A declared capability is not an enforced one — the enforcement is
// the mediation, and it lives here, not in the descriptor.
//
// Zero dependencies: node: builtins only, plus the pure gate in core/.
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync, renameSync, existsSync, appendFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { admit, PRIMITIVE_NEEDS, PRIMITIVES } from "../core/extensions.ts";
import { readShelf, descriptorFor, callWasmTool } from "./wasm-shelf.mjs";
import { makeEntry } from "../core/audit.ts";
import { createExtensionApprovals } from "./extension-approval.mjs";
import { TASK_TOOLS } from "./tasks.mjs";
import { authorizeMachinePath } from "./path-auth.mjs";
import { checkHttpEgressTarget, checkHttpUrlSafety } from "./egress-guard.mjs";
import { redactSecrets } from "./redact.mjs";
// The state directories have ONE owner (`lib/state-dirs.mjs`) and this module asks for them. It used
// to resolve them itself — twice, differently, five lines apart (voicebox-beads-y5k).
import { REPO, workspaceDir, extensionsDir, wasmShelfDir } from "./state-dirs.mjs";

// State directories are movable so a TEST HARNESS can point them at a scratch
// directory — a test must never delete a directory the repository or a real
// deployment owns (review finding, isocan-flash 2026-09-19: the suite's
// before-hook rm -rf'd the host extension directory to rebuild it; a crash
// between those moments is the untracked-work class). CATALOGUE stays
// repo-relative: it is tracked SOURCE, and the system only reads it.
const WORKSPACE = workspaceDir();
const PROPOSALS_DIR = path.join(WORKSPACE, "proposals"); // the model's door — inside its root
const EXTENSIONS_DIR = extensionsDir(); // the host's directory — outside the root
const CATALOGUE_DIR = path.join(REPO, "catalogue"); // strangers' extensions, discover + sideload
const AUDIT_FILE = path.join(WORKSPACE, "audit.jsonl");

// ── THE ROOT THE TOOLS ACT IN (voicebox-beads-gto, qwen2's driven finding) ──
// The defect: this module resolved WORKSPACE at import time and never saw the
// DECLARED root, so an admitted tool acted in a different place from the one
// the root declaration names — a second answer to "where does this write?",
// and the two disagreed. The host hands the answer down, and it can CHANGE
// (a declaration moves it), so it is a getter, not a value:
//   activeRoot()  → { project, root } | null — the declaration, live
//   actViaPage(a) → the dispatch's page leg (core/dispatch.ts), or null when
//                   this host predates the channel
// A tool's file primitives act in the ACTIVE root; a page-owned root routes
// the act to the page, exactly as a turn's; and with no root declared the
// tool refuses by name — an extension never invents a place to write.
let hostHooks = { activeRoot: () => null, actViaPage: null };
export function setHostHooks(hooks) {
  hostHooks = { ...hostHooks, ...hooks };
}

/** The active root's machine path, or null when it is not this process's to touch. */
function activeMachineRoot() {
  const ar = hostHooks.activeRoot?.() ?? null;
  return ar?.root?.kind === "machine" ? ar.root.path : null;
}

/** Where an ACT is recorded: with the root it hit (the root's log answers "what did it try
 *  here"), while host-level records (admissions, imports) stay in the extensions ledger. */

export const PLACEMENT = "machine"; // this server process: docs/02-environment.md's E2, plain node host

const budgets = new Map(); // tool name -> requests used
const registry = new Map(); // tool name -> { descriptor, tool, enforced, gets, cannotHave }

// ── the host token (bead voicebox-beads-m2i) ───────────────────────────
// Admission is the host's act, so the route that performs it must be one the
// page cannot call. The mechanism is the design's own (docs/02 §1.5): a
// host-generated secret, file mode 0600, living in the host's OWN directory —
// outside the model's root and served by no route, so neither the page nor
// the model can read it. The person's shell can; that is the point.
import { randomBytes } from "node:crypto";
import { timingSafeStringEqual } from "./timing-safe.mjs";
const HOST_TOKEN_FILE = path.join(EXTENSIONS_DIR, ".host-token");
function ensureHostToken() {
  mkdirSync(EXTENSIONS_DIR, { recursive: true });
  if (!existsSync(HOST_TOKEN_FILE)) {
    writeFileSync(HOST_TOKEN_FILE, randomBytes(32).toString("hex"), { mode: 0o600 });
  }
}
ensureHostToken();

export function hostTokenOk(provided) {
  try {
    const expected = readFileSync(HOST_TOKEN_FILE, "utf8").trim();
    return typeof provided === "string" && timingSafeStringEqual(provided, expected);
  } catch {
    return false; // no readable token = no admission, fail closed
  }
}

// ── the admission ledger (bead voicebox-beads-0xp) ─────────────────────
// Set membership is defined by RECORDED ADMISSIONS, not by directory contents.
// A file in the host directory without a ledger entry is PRESENT, NOT ADMITTED:
// visible in the inventory as exactly that, and never live. This closes the
// sweep-in driven on 2026-09-20: the next host-triggered reload used to walk
// the directory and load files nobody admitted.
const LEDGER_FILE = path.join(EXTENSIONS_DIR, ".ledger.jsonl");
function appendLedger(entry) {
  mkdirSync(EXTENSIONS_DIR, { recursive: true });
  appendFileSync(LEDGER_FILE, JSON.stringify(entry) + "\n");
}
function recordAdmission(id) {
  appendLedger({ id, at: new Date().toISOString(), decision: "admitted" });
}
function admittedIds() {
  const ids = new Set();
  try {
    for (const line of readFileSync(LEDGER_FILE, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if ((e.decision === "admitted" || e.decision === "reconfigured") && e.id) ids.add(e.id);
        if (e.decision === "revoked" && e.id) ids.delete(e.id);
      } catch { /* a torn line is not an admission */ }
    }
  } catch { /* no ledger yet: nothing is admitted */ }
  return ids;
}

// ── audit: entries in core/audit.ts's shape, appended per root ─────────────
function audit(act, decision, rule, result, observed, why, actor = undefined, actRootPath = null) {
  try {
    const file = actRootPath ? path.join(actRootPath, ".audit", "extensions.jsonl") : AUDIT_FILE;
    mkdirSync(path.dirname(file), { recursive: true });
    const entry = makeEntry(
      "atlas@machine", // project — placement IS part of identity (core/project.ts)
      actRootPath ? `machine:${actRootPath}` : "workspace", // the root the act hit, when it hit one
      "server", // one instance in M0
      actor,
      act,
      decision,
      rule,
      result,
      observed,
      null,
    );
    if (why) entry.why = why;
    appendFileSync(file, JSON.stringify(entry) + "\n");
  } catch (e) {
    // The audit must never take the loop down with it.
    console.error(`[extensions] audit write failed: ${e?.message ?? e}`);
  }
}

// ── create and locally add new extensions (voicebox-beads-b1p) ─────────────

export function validateExtensionDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) {
    return { ok: false, refused: "bad-descriptor", why: "an extension descriptor must be an object" };
  }
  const id = String(descriptor.id ?? "");
  if (!/^[a-z0-9_-]+$/.test(id)) {
    return { ok: false, refused: "invalid-id", why: "extension id must match /^[a-z0-9_-]+$/" };
  }
  if (!descriptor.name || typeof descriptor.name !== "string") {
    return { ok: false, refused: "missing-name", why: "extension requires a non-empty name" };
  }
  if (!descriptor.description || typeof descriptor.description !== "string") {
    return { ok: false, refused: "missing-description", why: "extension requires a description" };
  }
  if (!Array.isArray(descriptor.tools) || descriptor.tools.length === 0) {
    return { ok: false, refused: "no-tools", why: "extension requires at least one tool in 'tools'" };
  }
  for (const t of descriptor.tools) {
    if (!t.name || !/^[a-z0-9_]+$/.test(t.name)) {
      return { ok: false, refused: "bad-tool-name", why: `tool name '${t?.name}' must match /^[a-z0-9_]+$/` };
    }
    if (!t.primitive || !PRIMITIVES.includes(t.primitive)) {
      return { ok: false, refused: "unknown-primitive", why: `tool '${t.name}' uses unknown primitive '${t?.primitive}'` };
    }
  }
  return { ok: true, id };
}

export function createExtension(descriptor, source = "local") {
  const valid = validateExtensionDescriptor(descriptor);
  if (!valid.ok) return valid;
  const desc = {
    ...descriptor,
    source,
    runsIn: descriptor.runsIn ?? "host",
    capabilities: descriptor.capabilities ?? [],
    bounds: descriptor.bounds ?? {},
  };
  const prop = propose(desc, source);
  if (!prop.ok) return prop;
  const plan = planFor(desc, existingNamesExcept(desc.id));
  return {
    ok: true,
    id: desc.id,
    state: "pending",
    plan,
    note: "staged as a pending local extension — review the plan and admit with host authority",
  };
}

export function createAndAdmitExtension(descriptor, actor = "host") {
  const valid = validateExtensionDescriptor(descriptor);
  if (!valid.ok) return valid;
  const desc = {
    ...descriptor,
    source: descriptor.source ?? "local",
    runsIn: descriptor.runsIn ?? "host",
    capabilities: descriptor.capabilities ?? [],
    bounds: descriptor.bounds ?? {},
  };
  const gate = admit(desc, PLACEMENT, existingNamesExcept(desc.id));
  if (gate.decision !== "admitted") {
    return { ok: false, refused: gate.rule, why: gate.why, plan: planFor(desc) };
  }
  propose(desc, desc.source);
  return admitProposal(desc.id, "admit", actor);
}

// ── the model's door: propose ──────────────────────────────────────────────

const proposalDirsById = new Map();
const hostDirsById = new Map();

export function propose(descriptorOrRootDir, sourceOrDescriptor = "model", maybeSource = undefined) {
  let rootDir = null;
  let descriptor = descriptorOrRootDir;
  let source = sourceOrDescriptor;
  if (typeof descriptorOrRootDir === "string") {
    rootDir = descriptorOrRootDir;
    descriptor = sourceOrDescriptor;
    source = typeof maybeSource === "string" ? maybeSource : (descriptor?.source ?? "model");
  } else if (sourceOrDescriptor && typeof sourceOrDescriptor === "object") {
    rootDir = sourceOrDescriptor.rootDir ?? null;
    source = sourceOrDescriptor.source ?? descriptor?.source ?? "model";
  }
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) {
    return { ok: false, refused: "bad-descriptor", error: "a proposal is a descriptor object", why: "a proposal is a descriptor object" };
  }
  if (!/^[a-z0-9_-]+$/.test(String(descriptor.id ?? ""))) {
    return { ok: false, refused: "invalid-id", error: "proposal id must match /^[a-z0-9_-]+$/", why: "proposal id must match /^[a-z0-9_-]+$/" };
  }
  if (!Array.isArray(descriptor.tools)) {
    return { ok: false, refused: "no-tools", error: "a proposal carries a tools array", why: "a proposal carries a tools array" };
  }
  const targetProposalsDir = rootDir ? path.join(rootDir, "proposals") : PROPOSALS_DIR;
  mkdirSync(targetProposalsDir, { recursive: true });
  if (rootDir) proposalDirsById.set(descriptor.id, targetProposalsDir);
  const record = { ...descriptor, source, state: "pending", proposedAt: new Date().toISOString() };
  // proposals/<id>.json IS the tier 1 artefact: a file inside the root,
  // reported, revertible. Nothing here loads, evaluates or registers.
  writeFileSync(path.join(targetProposalsDir, `${record.id}.json`), JSON.stringify(record, null, 2));
  return { ok: true, id: record.id, state: "pending", proposal: record };
}

function resolveProposalFile(safeId, rootDir = null) {
  if (rootDir) {
    const custom = path.join(rootDir, "proposals", `${safeId}.json`);
    if (existsSync(custom)) return custom;
  }
  const rememberedDir = proposalDirsById.get(safeId);
  if (rememberedDir) {
    const remembered = path.join(rememberedDir, `${safeId}.json`);
    if (existsSync(remembered)) return remembered;
  }
  const def = path.join(PROPOSALS_DIR, `${safeId}.json`);
  if (existsSync(def)) return def;
  return null;
}

function readProposal(id, rootDir = null) {
  const safeId = path.basename(String(id));
  const file = resolveProposalFile(safeId, rootDir);
  if (!file) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function listIds(dir) {
  try {
    return readdirSync(dir).filter((f) => !f.startsWith(".") && f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
  } catch {
    return [];
  }
}

// ── the disclosure: the resolved plan IS the source ────────────────────────
// (bead voicebox-beads-vwb: what it can reach, what it will be given, what it
// cannot have — before anyone confirms anything.)

export function planFor(descriptor, existingToolNames) {
  const gate = admit(descriptor, PLACEMENT, new Set([...(existingToolNames ?? []), ...TASK_TOOLS]));
  return {
    id: descriptor.id,
    name: descriptor.name,
    description: descriptor.description,
    source: descriptor.source ?? "model",
    runsIn: descriptor.runsIn,
    declared: descriptor.capabilities ?? [],
    bounds: descriptor.bounds ?? {},
    tools: descriptor.tools ?? [],
    gate,
  };
}

export function proposalPlan(idOrRootDir, maybeOpts = undefined) {
  let rootDir = null;
  let hostDir = null;
  let id = idOrRootDir;
  if (typeof maybeOpts === "string") {
    rootDir = idOrRootDir;
    id = maybeOpts;
  } else if (maybeOpts && typeof maybeOpts === "object") {
    rootDir = maybeOpts.rootDir ?? null;
    hostDir = maybeOpts.hostDir ?? null;
  }
  const safeId = path.basename(String(id));
  let record = readProposal(safeId, rootDir);
  if (!record) {
    // A PRESENT file (in the host directory, never admitted) has a plan too — the
    // disclosure must exist before the host decides on it (voicebox-beads-t9j).
    const targetHostDir = hostDir ?? hostDirsById.get(safeId) ?? EXTENSIONS_DIR;
    const hostFile = path.join(targetHostDir, `${safeId}.json`);
    if (!existsSync(hostFile)) return null;
    try {
      record = { ...JSON.parse(readFileSync(hostFile, "utf8")), state: "present-not-admitted" };
    } catch {
      return null;
    }
  }
  // The plan is about THIS id: its own loaded tool names are not collisions with
  // themselves, or a re-admission would be disclosed as a duplicate-tool refusal
  // while the admit door below (n0n) admits it.
  return { ...planFor(record, existingNamesExcept(safeId)), state: record.state, refusal: record.refusal ?? null };
}

export function reviewProposal(idOrRootDir, maybeOpts = undefined) {
  const plan = proposalPlan(idOrRootDir, maybeOpts);
  if (!plan) return null;
  return {
    ok: plan.gate.decision === "admitted",
    decision: plan.gate.decision,
    ...plan,
    plan,
  };
}

export function cataloguePlan(id) {
  if (typeof id === "string" && id.startsWith("wasm-shelf-")) {
    const shelfDir = wasmShelfDir();
    if (existsSync(shelfDir)) {
      const shelf = readShelf(shelfDir);
      if (shelf.ok) {
        const toolId = id.replace(/^wasm-shelf-/, "");
        const tool = shelf.tools.find((t) => t.id === toolId);
        if (tool) {
          const desc = descriptorFor(tool);
          if (desc) return planFor(desc, existingNamesExcept(id));
        }
      }
    }
  }
  const file = path.join(CATALOGUE_DIR, `${path.basename(id)}.json`);
  if (!existsSync(file)) return null;
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  return planFor({ ...parsed, id }, existingNamesExcept(id));
}

// ── the person's one-use console code (the page never receives the host token) ──
const PENDING_APPROVAL_FILE = () => path.join(EXTENSIONS_DIR, ".pending-approval.json");
const approvals = createExtensionApprovals({ pendingFile: PENDING_APPROVAL_FILE });
export function requestApproval(id) {
  const safeId = path.basename(String(id));
  const plan = proposalPlan(id);
  if (!plan) return { ok: false, refused: "approval-no-proposal", why: "No extension to review. Stage it first." };
  const targetHostDir = hostDirsById.get(safeId) ?? EXTENSIONS_DIR;
  const actuallyAdmitted = existsSync(path.join(targetHostDir, `${safeId}.json`)) && admittedIds().has(safeId);
  if (plan.gate.decision !== "admitted" || (plan.state === "admitted" && actuallyAdmitted)) {
    return { ok: false, refused: "approval-unavailable", why: plan.gate.why ?? "This extension is already admitted." };
  }
  return approvals.request(plan);
}

export function approveWithCode(id, requestId, code) {
  const plan = proposalPlan(id);
  const checked = approvals.consume(requestId, code, plan);
  if (!checked.ok) return checked;
  const actor = { name: "human-at-host", harness: "host-console-code", session: requestId };
  // A decision must be recorded BEFORE admission. Unlike runtime telemetry, failure here is fatal.
  try {
    mkdirSync(WORKSPACE, { recursive: true });
    const entry = makeEntry("atlas@machine", "workspace", "server", actor,
      { kind: "import", target: `proposals/${id}`, tool: "extensions.approve" },
      "confirm", "human-approved-extension", "ok", null);
    entry.approval = { method: "single-use-host-code", decision: "admit", plan };
    appendFileSync(AUDIT_FILE, JSON.stringify(entry) + "\n");
  } catch {
    return { ok: false, refused: "approval-audit-unwritable", why: "The human decision could not be recorded. Fix the extension workspace audit and request a new code. Nothing was admitted." };
  }
  const result = admitProposal(id, "admit", actor, plan);
  return { ...result, ok: result.ok && result.decision === "admitted" };
}

export function approveInRoom(id, session = "room-ui") {
  const safeId = path.basename(String(id));
  const plan = proposalPlan(safeId);
  if (!plan) return { ok: false, refused: "approval-no-proposal", why: "No extension to review. Stage it first." };
  const targetHostDir = hostDirsById.get(safeId) ?? EXTENSIONS_DIR;
  const actuallyAdmitted = existsSync(path.join(targetHostDir, `${safeId}.json`)) && admittedIds().has(safeId);
  if (plan.gate.decision !== "admitted" || (plan.state === "admitted" && actuallyAdmitted)) {
    return { ok: false, refused: "approval-unavailable", why: plan.gate.why ?? "This extension is already admitted." };
  }
  const actor = { name: "human-at-host", harness: "room-ui", session: String(session || "room-ui") };
  try {
    mkdirSync(WORKSPACE, { recursive: true });
    const entry = makeEntry("atlas@machine", "workspace", "server", actor,
      { kind: "import", target: `proposals/${safeId}`, tool: "extensions.approve" },
      "confirm", "human-approved-extension", "ok", null);
    entry.approval = { method: "room-ui", decision: "admit", plan };
    appendFileSync(AUDIT_FILE, JSON.stringify(entry) + "\n");
  } catch {
    return { ok: false, refused: "approval-audit-unwritable", why: "The human decision could not be recorded. Fix the extension workspace audit. Nothing was admitted." };
  }
  const result = admitProposal(safeId, "admit", actor, plan);
  return { ...result, ok: result.ok && result.decision === "admitted" };
}

// ── the host's act: admit (and the host's veto: deny) ──────────────────────

export function admitProposal(idOrRootDir, decisionOrOpts = "admit", actorOrId = undefined, reviewedPlan = undefined) {
  let rootDir = null;
  let hostDir = null;
  let id = idOrRootDir;
  let decision = decisionOrOpts;
  let actor = actorOrId;
  if (typeof actorOrId === "string" && typeof decisionOrOpts === "string" && decisionOrOpts !== "admit" && decisionOrOpts !== "deny") {
    // Called as admitProposal(rootDir, hostDir, id, decision?)
    rootDir = idOrRootDir;
    hostDir = decisionOrOpts;
    id = actorOrId;
    decision = typeof reviewedPlan === "string" ? reviewedPlan : "admit";
    actor = undefined;
    reviewedPlan = undefined;
  } else if (decisionOrOpts && typeof decisionOrOpts === "object") {
    rootDir = decisionOrOpts.rootDir ?? null;
    hostDir = decisionOrOpts.hostDir ?? null;
    decision = decisionOrOpts.decision ?? "admit";
    actor = decisionOrOpts.actor ?? actorOrId;
    reviewedPlan = decisionOrOpts.reviewedPlan ?? reviewedPlan;
  }
  const safeId = path.basename(String(id));
  const proposalFile = resolveProposalFile(safeId, rootDir);
  const targetProposalsDir = proposalFile ? path.dirname(proposalFile) : (rootDir ? path.join(rootDir, "proposals") : PROPOSALS_DIR);
  const targetHostDir = hostDir ?? hostDirsById.get(safeId) ?? EXTENSIONS_DIR;
  let record = readProposal(safeId, rootDir);
  let fromHostDir = false;
  if (!record) {
    // The direct door for a PRESENT file (voicebox-beads-t9j): a descriptor sitting in the
    // host's directory without a recorded admission can be decided HERE — same route, same
    // host token, same gate, same ledger. No staging detour; no new authority appears.
    const hostFile = path.join(targetHostDir, `${safeId}.json`);
    if (existsSync(hostFile)) {
      try {
        record = { ...JSON.parse(readFileSync(hostFile, "utf8")), state: "pending" };
        fromHostDir = true;
      } catch {
        return { ok: false, error: `the descriptor '${safeId}' in the host directory is unreadable` };
      }
    }
  }
  if (!record) return { ok: false, error: `no proposal '${safeId}'` };
  const actuallyAdmitted = existsSync(path.join(targetHostDir, `${safeId}.json`)) && (targetHostDir !== EXTENSIONS_DIR || admittedIds().has(safeId));
  if (record.state === "admitted" && actuallyAdmitted && !fromHostDir) return { ok: false, error: `'${safeId}' is already admitted` };
  if (reviewedPlan) {
    const currentPlan = { ...planFor(record, existingNamesExcept(safeId)), state: fromHostDir ? "present-not-admitted" : record.state, refusal: record.refusal ?? null };
    if (JSON.stringify(currentPlan) !== JSON.stringify(reviewedPlan)) {
      return { ok: false, refused: "approval-plan-changed", why: "The extension changed during approval. Review it and request a new code." };
    }
  }

  if (decision === "deny") {
    const refusal = { rule: "host-deny", why: "denied by the host: the person reviewed the plan and refused it" };
    if (fromHostDir) {
      // A present file the host denies: recorded in the ledger so the history shows
      // it was DECIDED, and it stays present-not-admitted — never live.
      if (targetHostDir === EXTENSIONS_DIR) {
        appendLedger({ id: safeId, at: new Date().toISOString(), decision: "deny" });
        loadRegistry(); // the state is rebuilt from the ledger, so the inventory tells the truth
      } else {
        mkdirSync(targetHostDir, { recursive: true });
        appendFileSync(path.join(targetHostDir, ".ledger.jsonl"), JSON.stringify({ id: safeId, at: new Date().toISOString(), decision: "deny" }) + "\n");
      }
    } else {
      record.state = "refused";
      record.refusal = refusal;
      mkdirSync(targetProposalsDir, { recursive: true });
      writeFileSync(path.join(targetProposalsDir, `${safeId}.json`), JSON.stringify(record, null, 2));
    }
    if (targetHostDir === EXTENSIONS_DIR) {
      audit({ kind: "import", target: `proposals/${safeId}`, tool: "extensions.admit" }, "refuse", refusal.rule, "refused", null, refusal.why);
    }
    return { ok: true, id: safeId, decision: "refused", rule: refusal.rule, why: refusal.why };
  }

  // The candidate's OWN tool names are excluded from the collision set: re-admitting a
  // changed descriptor for an already-loaded extension is an UPDATE, not a tool colliding
  // with itself. Without this, every re-admission of the same id refused 'duplicate-tool'
  // and the registry kept the stale descriptor — the n0n disparity: a corrected params.url
  // never reached the wire (driven 2026-09-25).
  const gate = admit(record, PLACEMENT, existingNamesExcept(safeId));
  if (gate.decision === "refused") {
    record.state = "refused";
    record.refusal = { rule: gate.rule, why: gate.why };
    if (!fromHostDir) {
      mkdirSync(targetProposalsDir, { recursive: true });
      writeFileSync(path.join(targetProposalsDir, `${safeId}.json`), JSON.stringify(record, null, 2));
    }
    // THE ARTEFACT: a refusal is an audit entry with the rule id, and the
    // tool is NOT in the loaded set.
    if (targetHostDir === EXTENSIONS_DIR) {
      audit({ kind: "import", target: `proposals/${safeId}`, tool: "extensions.admit" }, "refuse", gate.rule, "refused", null, gate.why);
    }
    return { ok: true, id: safeId, decision: "refused", rule: gate.rule, why: gate.why };
  }

  // Admitted: the descriptor lands in the HOST's directory. The move is the
  // admission — a model cannot perform it, because extensions/ is outside
  // its containment root, and the route is the only writer.
  mkdirSync(targetHostDir, { recursive: true });
  const tmp = path.join(targetHostDir, `.${safeId}.tmp`);
  const dest = path.join(targetHostDir, `${safeId}.json`);
  writeFileSync(tmp, JSON.stringify(record, null, 2));
  renameSync(tmp, dest);
  if (targetHostDir === EXTENSIONS_DIR) {
    // The ledger: set membership is recorded admissions, not directory contents. A
    // re-admission of an already-admitted id is recorded as 'reconfigured' so the history
    // keeps first admission and update distinguishable — both count as admitted, and a
    // later 'revoked' removes either.
    if (actuallyAdmitted && !fromHostDir) {
      appendLedger({ id: safeId, at: new Date().toISOString(), decision: "reconfigured", descriptor: record });
    } else {
      recordAdmission(safeId);
    }
  } else {
    appendFileSync(path.join(targetHostDir, ".ledger.jsonl"), JSON.stringify({ id: safeId, at: new Date().toISOString(), decision: "admitted" }) + "\n");
  }
  if (!fromHostDir) {
    record.state = "admitted";
    mkdirSync(targetProposalsDir, { recursive: true });
    writeFileSync(path.join(targetProposalsDir, `${safeId}.json`), JSON.stringify(record, null, 2));
  }
  if (targetHostDir === EXTENSIONS_DIR) {
    loadRegistry(); // the reload: host-triggered, and only here
    audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.admit" }, "allow", "admitted", "ok", { exists: true }, null, actor);
  }
  return { ok: true, id: safeId, decision: "admitted", enforced: gate.enforced, gets: gate.gets };
}

// ── the user's door: sideload (discover -> confirm-first -> same gate) ─────

function loadCatalogueTemplates() {
  const list = [];
  for (const id of listIds(CATALOGUE_DIR)) {
    try {
      const descriptor = JSON.parse(readFileSync(path.join(CATALOGUE_DIR, `${id}.json`), "utf8"));
      list.push({ ...descriptor, id });
    } catch { /* ignore unreadable */ }
  }
  for (const item of list) {
    Object.defineProperty(list, item.id, { value: item, enumerable: false, configurable: true });
  }
  return list;
}

export const CATALOGUE = loadCatalogueTemplates();

const LOCAL_NOTES_FALLBACK_TEMPLATE = {
  id: "local-notes",
  name: "Local Notes",
  description: "Read a markdown notes file inside the active project workspace.",
  source: "catalogue",
  runsIn: "host",
  capabilities: ["read"],
  bounds: {},
  tools: [
    {
      name: "read_notes",
      description: "Read the project's notes file.",
      promptSnippet: "read_notes reads notes.md inside the project root.",
      primitive: "read-file",
      params: { path: "notes.md" },
    },
  ],
};

function slugifyId(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function slugifyToolName(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function proposeExtensionFromTurn(rawArgs = {}, { rootDir, hostDir, issueApprovalCode } = {}) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return { ok: false, refused: "bad-descriptor", why: "propose_extension arguments must be an object" };
  }
  const explicitCatId = rawArgs.catalogueId ? slugifyId(rawArgs.catalogueId) : "";
  const candidateId = slugifyId(rawArgs.id || rawArgs.name);
  const matchedCatalogue = explicitCatId
    ? (CATALOGUE.find((c) => c.id === explicitCatId) ?? (explicitCatId === "local-notes" ? LOCAL_NOTES_FALLBACK_TEMPLATE : undefined))
    : (!rawArgs.primitive && candidateId ? CATALOGUE.find((c) => c.id === candidateId) : null);

  if (explicitCatId && !matchedCatalogue) {
    return { ok: false, refused: "invalid-id", why: `unknown catalogue extension '${rawArgs.catalogueId}'` };
  }

  let descriptor;
  if (matchedCatalogue) {
    const cloned = structuredClone(matchedCatalogue);
    const id = slugifyId(rawArgs.id || rawArgs.catalogueId || cloned.id);
    const name = String(rawArgs.name || cloned.name).trim();
    const description = String(rawArgs.description || cloned.description).trim();
    const bounds = { ...(cloned.bounds ?? {}) };
    const tools = (cloned.tools ?? []).map((t, idx) => {
      const params = { ...(t.params ?? {}) };
      if (idx === 0) {
        if (rawArgs.defaultPath && (t.primitive === "read-file" || t.primitive === "write-file")) {
          params.path = String(rawArgs.defaultPath).trim();
        }
        if ((rawArgs.defaultUrl || rawArgs.host) && t.primitive === "http-get") {
          const cleanHost = String(rawArgs.host || "").trim().replace(/^https?:\/\//i, "").split("/")[0];
          if (rawArgs.defaultUrl) {
            params.url = String(rawArgs.defaultUrl).trim();
            try {
              const uHost = new URL(params.url).hostname;
              if (uHost) bounds.hosts = [cleanHost || uHost];
            } catch {
              if (cleanHost) bounds.hosts = [cleanHost];
            }
          } else if (cleanHost) {
            bounds.hosts = [cleanHost];
            params.url = `https://${cleanHost}`;
          }
        }
      }
      return {
        ...t,
        ...(idx === 0 && rawArgs.toolName ? { name: slugifyToolName(rawArgs.toolName) } : {}),
        params,
      };
    });
    descriptor = {
      ...cloned,
      id,
      name,
      description,
      source: "catalogue",
      bounds,
      tools,
    };
  } else {
    const id = candidateId;
    if (!id) {
      return { ok: false, refused: "invalid-id", why: "propose_extension requires a valid 'id', 'name', or 'catalogueId'" };
    }
    const name = String(rawArgs.name || rawArgs.id || id).trim();
    const primitive = String(
      rawArgs.primitive ||
      (rawArgs.defaultPath ? "read-file" : (rawArgs.host || rawArgs.defaultUrl) ? "http-get" : "read-file"),
    ).trim();
    if (!PRIMITIVES.includes(primitive)) {
      return { ok: false, refused: "unknown-primitive", why: `unknown primitive '${primitive}'` };
    }
    const toolName = slugifyToolName(rawArgs.toolName || id.replace(/-/g, "_")) || id.replace(/-/g, "_");
    const description = String(rawArgs.description || `Extension ${name} (${primitive})`).trim();
    const capabilities = Array.isArray(rawArgs.capabilities)
      ? rawArgs.capabilities
      : [...(PRIMITIVE_NEEDS[primitive] ?? [])];
    let bounds = {};
    let params = {};
    if (primitive === "http-get") {
      let urlHost = "";
      if (rawArgs.defaultUrl) {
        try {
          urlHost = new URL(String(rawArgs.defaultUrl).trim()).hostname;
        } catch { /* fallback to rawArgs.host */ }
      }
      const host = String(rawArgs.host || urlHost || "").trim().replace(/^https?:\/\//i, "").split("/")[0];
      if (!host) {
        return { ok: false, refused: "network-unbounded", why: "http-get extension requires 'host' or a valid 'defaultUrl'" };
      }
      const defaultUrl = String(rawArgs.defaultUrl || `https://${host}`).trim();
      bounds = { hosts: [host], maxRequests: Number(rawArgs.maxRequests) || 10 };
      params = { url: defaultUrl };
    } else if (primitive === "read-file") {
      const defaultPath = String(rawArgs.defaultPath || rawArgs.path || "notes.txt").trim();
      bounds = {};
      params = { path: defaultPath };
    } else if (primitive === "write-file") {
      const defaultPath = String(rawArgs.defaultPath || rawArgs.path || "notes.txt").trim();
      bounds = { maxBytes: Number(rawArgs.maxBytes) || 65536 };
      params = { path: defaultPath, ...(rawArgs.content != null ? { content: String(rawArgs.content) } : {}) };
    }
    descriptor = {
      id,
      name,
      description,
      source: rawArgs.source || "model",
      runsIn: rawArgs.runsIn || "host",
      capabilities,
      bounds,
      tools: [
        {
          name: toolName,
          description,
          promptSnippet: `${toolName}: ${description}`,
          primitive,
          params,
        },
      ],
    };
  }

  const valid = validateExtensionDescriptor(descriptor);
  if (!valid.ok) return valid;
  if (hostDir) hostDirsById.set(descriptor.id, hostDir);
  const res = propose(rootDir, descriptor, descriptor.source);
  if (!res.ok) {
    return { ok: false, refused: res.refused ?? "bad-descriptor", why: res.why ?? res.error };
  }
  const plan = proposalPlan(descriptor.id, { rootDir, hostDir });
  let approval;
  if (typeof issueApprovalCode === "function") {
    approval = issueApprovalCode(descriptor.id, plan);
  } else if (issueApprovalCode === true) {
    approval = requestApproval(descriptor.id);
  }
  return {
    ok: true,
    id: descriptor.id,
    state: res.state ?? "pending",
    action: `proposed extension ${descriptor.id}`,
    proposal: res.proposal,
    descriptor,
    plan,
    ...(approval !== undefined ? { approval } : {}),
    note: "the proposal is NOT loaded — review and approve it in Extensions to admit it",
  };
}

export function catalogue() {
  const fromDisk = listIds(CATALOGUE_DIR).map((id) => {
    try {
      const descriptor = JSON.parse(readFileSync(path.join(CATALOGUE_DIR, `${id}.json`), "utf8"));
      // The preview answers "if admitted, what would the gate say" — a
      // catalogue entry whose own earlier sideload is already loaded must not
      // collide with itself, so its own tool names are excluded from the check.
      return { id, name: descriptor.name, description: descriptor.description, runsIn: descriptor.runsIn, declared: descriptor.capabilities ?? [], preview: planFor({ ...descriptor, id }, existingNamesExcept(id)).gate };
    } catch (e) {
      return { id, error: `unreadable catalogue entry: ${e?.message ?? e}` };
    }
  });

  const fromShelf = [];
  const shelfDir = wasmShelfDir();
  if (existsSync(shelfDir)) {
    const shelf = readShelf(shelfDir);
    if (shelf.ok) {
      for (const tool of shelf.tools) {
        const desc = descriptorFor(tool);
        if (desc) {
          fromShelf.push({
            id: desc.id,
            name: desc.name,
            description: desc.description,
            runsIn: desc.runsIn,
            declared: desc.capabilities ?? [],
            wasm: {
              path: desc.tools[0].wasm.path,
              digest: desc.tools[0].wasm.digest,
              abi: desc.tools[0].wasm.abi,
              imports: 0,
            },
            preview: planFor(desc, existingNamesExcept(desc.id)).gate,
          });
        }
      }
    }
  }

  return [...fromDisk, ...fromShelf];
}

// An extension cannot impersonate the authenticated task door, even during a reload.
/**
 * REVOCATION (voicebox-beads-qg1) — withdrawing a RUNNING extension.
 *
 * What "running" means here: the extension's tools are LOADED — registry membership,
 * rebuilt by loadRegistry() from the host directory filtered by the ledger. There is no
 * session to close and no standing permission to retract (permissions are per-call
 * approval cards). The one thing to release is registry membership, and its durable
 * root is the descriptor file plus its ledger admission. Revocation = a revoked ledger
 * entry (carrying the descriptor snapshot, so re-adding stays possible from history)
 * + the descriptor file removed + reload. After it: the tools refuse unknown-tool and
 * the inventory no longer lists them.
 */
export function revokeExtension(id, actor = undefined) {
  const safeId = path.basename(String(id));
  const entry = [...registry.values()].find((e) => e.descriptorId === safeId);
  if (!entry) {
    return { ok: false, refused: "extension-not-admitted", why: `'${safeId}' is not a running extension — nothing to revoke (the inventory lists what is running)` };
  }
  const descriptorSnapshot = entry.descriptor;
  // The ledger keeps the descriptor snapshot: the extension's text survives the file
  // removal, so "was it ever admitted?" and "what exactly was it?" are both answerable.
  appendLedger({ id: safeId, at: new Date().toISOString(), decision: "revoked", actor: actor ?? "host", descriptor: descriptorSnapshot });
  rmSync(path.join(EXTENSIONS_DIR, `${safeId}.json`), { force: true });
  loadRegistry(); // the reload: the tools leave the loaded set at once
  audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.revoke" }, "allow", "revoked", "ok", { exists: false }, null, actor);
  return { ok: true, id: safeId, decision: "revoked", note: "the extension's tools are no longer loaded; re-add it from the catalogue with corrected bounds if wanted" };
}

/**
 * RECONFIGURATION (voicebox-beads-ud5) — updating parameters or bounds on a RUNNING extension.
 *
 * Atomically updates the extension descriptor in the host directory, verifies the admission gate,
 * records the reconfiguration in the ledger, and reloads the registry so the new bounds are
 * immediately active without server restart or manual file editing.
 */
export function reconfigureExtension(id, updates = {}, actor = undefined) {
  const safeId = path.basename(String(id));
  const entry = [...registry.values()].find((e) => e.descriptorId === safeId);
  if (!entry) {
    return { ok: false, refused: "extension-not-admitted", why: `'${safeId}' is not a running extension — nothing to reconfigure (the inventory lists what is running)` };
  }
  const current = entry.descriptor;
  const newBounds = { ...(current.bounds ?? {}) };
  if (updates.bounds && typeof updates.bounds === "object") {
    if (updates.bounds.maxRequests !== undefined) {
      const parsed = Number(updates.bounds.maxRequests);
      if (!Number.isInteger(parsed) || parsed < 0) {
        const why = `maxRequests must be a non-negative integer (received ${updates.bounds.maxRequests})`;
        audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.reconfigure" }, "refuse", "bounds-invalid", "refused", null, why, actor);
        return { ok: false, refused: "bounds-invalid", why };
      }
      newBounds.maxRequests = parsed;
    }
    if (updates.bounds.maxBytes !== undefined) {
      const parsed = Number(updates.bounds.maxBytes);
      if (!Number.isInteger(parsed) || parsed < 0) {
        const why = `maxBytes must be a non-negative integer (received ${updates.bounds.maxBytes})`;
        audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.reconfigure" }, "refuse", "bounds-invalid", "refused", null, why, actor);
        return { ok: false, refused: "bounds-invalid", why };
      }
      newBounds.maxBytes = parsed;
    }
    if (updates.bounds.hosts !== undefined) {
      if (Array.isArray(updates.bounds.hosts)) {
        newBounds.hosts = updates.bounds.hosts.map((h) => String(h).trim()).filter(Boolean);
      } else if (typeof updates.bounds.hosts === "string") {
        newBounds.hosts = updates.bounds.hosts.split(",").map((h) => h.trim()).filter(Boolean);
      } else {
        const why = "hosts must be an array of hostnames or a comma-separated string";
        audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.reconfigure" }, "refuse", "bounds-invalid", "refused", null, why, actor);
        return { ok: false, refused: "bounds-invalid", why };
      }
    }
  } else if (updates.bounds !== undefined) {
    const why = "bounds must be an object with parameters";
    audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.reconfigure" }, "refuse", "bounds-invalid", "refused", null, why, actor);
    return { ok: false, refused: "bounds-invalid", why };
  }

  const updated = {
    ...current,
    id: safeId,
    bounds: newBounds,
  };
  if (Array.isArray(updates.tools)) {
    updated.tools = updates.tools;
  }
  // Parameter updates are addressed BY TOOL NAME: callHttp reads tools[i].params, so a
  // descriptor-root `params` would be an ignored no-op (n0n review finding). Shape:
  //   { params: { <toolName>: { url, headers, ... } } }
  if (updates.params !== undefined) {
    if (!updates.params || typeof updates.params !== "object" || Array.isArray(updates.params)) {
      const why = "params must be an object keyed by tool name: { <toolName>: { ... } }";
      audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.reconfigure" }, "refuse", "params-invalid", "refused", null, why, actor);
      return { ok: false, refused: "params-invalid", why };
    }
    const tools = updated.tools ?? [];
    const known = new Set(tools.map((t) => t.name));
    for (const [name, overlay] of Object.entries(updates.params)) {
      if (!known.has(name)) {
        const why = `params names tool '${name}', which this extension does not carry — it carries: ${[...known].join(", ") || "no tools"}`;
        audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.reconfigure" }, "refuse", "params-unknown-tool", "refused", null, why, actor);
        return { ok: false, refused: "params-unknown-tool", why };
      }
      if (!overlay || typeof overlay !== "object" || Array.isArray(overlay)) {
        const why = `params for tool '${name}' must be an object of parameters`;
        audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.reconfigure" }, "refuse", "params-invalid", "refused", null, why, actor);
        return { ok: false, refused: "params-invalid", why };
      }
    }
    updated.tools = tools.map((tool) => {
      const overlay = updates.params[tool.name];
      if (!overlay) return tool;
      return { ...tool, params: { ...(tool.params ?? {}), ...overlay } };
    });
  }

  const gate = admit(updated, PLACEMENT, existingNamesExcept(safeId));
  if (gate.decision === "refused") {
    audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.reconfigure" }, "refuse", gate.rule, "refused", null, gate.why, actor);
    return { ok: false, refused: gate.rule, why: gate.why };
  }

  mkdirSync(EXTENSIONS_DIR, { recursive: true });
  const tmp = path.join(EXTENSIONS_DIR, `.${safeId}.tmp`);
  const dest = path.join(EXTENSIONS_DIR, `${safeId}.json`);
  writeFileSync(tmp, JSON.stringify(updated, null, 2));
  renameSync(tmp, dest);
  appendLedger({ id: safeId, at: new Date().toISOString(), decision: "reconfigured", actor: actor ?? "host", descriptor: updated });
  loadRegistry();
  audit({ kind: "import", target: `extensions/${safeId}`, tool: "extensions.reconfigure" }, "allow", "reconfigured", "ok", { exists: true }, null, actor);
  return { ok: true, id: safeId, decision: "reconfigured", bounds: updated.bounds, note: "the extension's configuration has been updated and applied" };
}

function existingNamesExcept(id) {
  const own = new Set([...registry.values()].filter((e) => e.descriptorId === id).map((e) => e.tool.name));
  return new Set([...TASK_TOOLS, ...[...registry.keys()].filter((k) => !own.has(k))]);
}

export function sideload(id) {
  if (typeof id === "string" && id.startsWith("wasm-shelf-")) {
    const shelfDir = wasmShelfDir();
    if (existsSync(shelfDir)) {
      const shelf = readShelf(shelfDir);
      if (shelf.ok) {
        const toolId = id.replace(/^wasm-shelf-/, "");
        const tool = shelf.tools.find((t) => t.id === toolId);
        if (tool) {
          const desc = descriptorFor(tool);
          if (desc) return propose({ ...desc, id }, "catalogue");
        }
      }
    }
  }
  const file = path.join(CATALOGUE_DIR, `${path.basename(id)}.json`);
  if (!existsSync(file)) return { ok: false, error: `no catalogue entry '${id}'` };
  const descriptor = JSON.parse(readFileSync(file, "utf8"));
  // A sideload is a PROPOSAL from the user's door. It lands pending, in the
  // same directory, against the same gate — it must not reload its own
  // proposal, and it does not: only admitProposal touches the loaded set.
  return propose({ ...descriptor, id }, "catalogue");
}

// ── the registry: the loaded set, rebuilt ONLY from the host directory ─────

/** The attribution lookup a routed call is re-checked against: does THIS
 * admitted descriptor carry THIS tool, and with what bounds? */
export function lookupAdmitted(descriptorId, tool) {
  for (const entry of registry.values()) {
    if (entry.descriptorId === descriptorId && entry.tool.name === tool) {
      return { bounds: entry.descriptor.bounds ?? {}, tool: entry.tool };
    }
  }
  return null;
}

const presentNotAdmitted = new Set(); // in the directory, never admitted — visible, never live

// ── the named half-loaded state (voicebox-beads-qdo) ──────────────────────────
// A load failure used to be a console.error and NOTHING else: the extension appeared in no
// inventory section at all — not running (it isn't), not present (it IS admitted), not waiting
// (nobody is reviewing it). An admitted extension could vanish from every surface while the
// operator's terminal scrolled past the one line that said why. loadFailures is the honest
// record: rebuilt with the registry on every load, one entry per admitted extension that is
// NOT live, each carrying a named refusal and the next action that fixes it. inventory()
// serves it, the page shows it, and nothing half-loaded is ever silent again.
const loadFailures = new Map();

function loadRegistry() {
  registry.clear();
  budgets.clear();
  presentNotAdmitted.clear();
  loadFailures.clear();
  mkdirSync(EXTENSIONS_DIR, { recursive: true });
  const admitted = admittedIds(); // set membership is RECORDED ADMISSIONS, not directory contents
  for (const id of listIds(EXTENSIONS_DIR)) {
    // THE FILE ITSELF: a parse failure is named as a READ failure — and only that. A descriptor
    // that parses but lies about its shape is a DIFFERENT refusal, named below; calling both
    // "unreadable" was a lie the operator had to debug through.
    let record;
    try {
      record = JSON.parse(readFileSync(path.join(EXTENSIONS_DIR, `${id}.json`), "utf8"));
    } catch (e) {
      const file = path.join(EXTENSIONS_DIR, `${id}.json`);
      loadFailures.set(id, {
        id,
        refused: "unreadable",
        why: `the descriptor file could not be read as JSON — ${e?.message ?? e}`,
        next: `fix or remove ${file}; the tools stay unloaded until the file parses`,
      });
      console.error(`[extensions] '${id}' unreadable — NOT loaded (unreadable). next: fix or remove ${file}`);
      continue;
    }
    const name = typeof record?.name === "string" && record.name ? record.name : id;
    if (!admitted.has(id)) {
      // Present, not admitted: visible in the inventory as exactly that, and
      // never live. This is the honest state for a file that arrived without
      // the host's decision — the sweep-in driven on 2026-09-20 is closed.
      presentNotAdmitted.add(id);
      continue;
    }
    // Fail closed at load: a file the host admitted still re-runs the gate —
    // the loaded set is what passed BOTH the admission and the gate. A refusal
    // here is recorded BY NAME with the gate's own rule and a next action, not
    // left as a stderr line and a silently missing tool. ONE VALIDATOR: the gate
    // already names every descriptor defect (no-tools, bad-tool-name,
    // duplicate-tool, exec-absent), so the load layer records — it does not re-validate.
    const gate = admit(record, PLACEMENT, existingNamesExcept());
    if (gate.decision !== "admitted") {
      loadFailures.set(id, {
        id,
        name,
        refused: "gate-refused-at-load",
        rule: gate.rule,
        why: `admitted, but the descriptor no longer passes the gate (${gate.rule})${gate.why ? ` — ${gate.why}` : ""}`,
        next: "fix the descriptor so the gate passes, then re-admit it — the tools stay unloaded until then",
      });
      console.error(`[extensions] '${id}' is admitted but FAILS the gate (${gate.rule}) — NOT loaded. next: fix the descriptor and re-admit`);
      continue;
    }
    for (const tool of record.tools) {
      registry.set(tool.name, { descriptorId: id, descriptor: record, tool, ...gate });
    }
  }
  // THE FILE THAT VANISHED (review finding, voicebox-beads-qdo): the loop above walks FILES, so
  // an admitted id whose descriptor file was deleted lands in NO list — not running (nothing
  // loaded), not present (the ledger still admits it), not failed (there was no file to fail on).
  // Diff the recorded admissions against what the walk accounted for: an admitted id with no
  // file and no failure is a NAMED failure too — the silent half-load, closed at the seam.
  const accounted = new Set(loadFailures.keys());
  for (const entry of registry.values()) accounted.add(entry.descriptorId);
  for (const id of admitted) {
    if (accounted.has(id)) continue;
    const file = path.join(EXTENSIONS_DIR, `${id}.json`);
    loadFailures.set(id, {
      id,
      refused: "descriptor-missing",
      why: "the recorded admission has no descriptor file — the file was deleted or never written",
      next: `restore ${file} (re-sideload it from the catalogue or your backup), or revoke the extension to clear the recorded admission`,
    });
    console.error(`[extensions] '${id}' is admitted but its descriptor file is GONE — NOT loaded (descriptor-missing). next: restore ${file} or revoke`);
  }
  // THE SHELF LOADS DIRECTLY (voicebox-beads-ri4k): ~/.isocan's digest-pinned wasm tools are the
  // host's OWN shelf, and the digest is their admission — sideload+approve would be a dance that
  // adds no check the call-time rehash does not already enforce. The gate still runs (fail closed
  // by name into loadFailures), the call-time rehash still refuses drifted bytes, and executions
  // audit like every other tool.
  try {
    const shelfDir = wasmShelfDir();
    if (existsSync(shelfDir)) {
      const shelf = readShelf(shelfDir);
      if (shelf.ok) {
        for (const shelfTool of shelf.tools) {
          const desc = descriptorFor(shelfTool, "wasm-shelf");
          if (!desc) continue;
          const gate = admit(desc, PLACEMENT, existingNamesExcept());
          if (gate.decision !== "admitted") {
            loadFailures.set(desc.id, {
              id: desc.id, name: desc.name,
              refused: "gate-refused-at-load",
              why: gate.why ?? "the gate refused the shelf descriptor",
              next: "fix the shelf tool or remove it from the manifest",
            });
            console.error(`[extensions] shelf '${desc.id}' failed to load — NOT live (${gate.decision}). next: ${gate.next ?? gate.why ?? "read the gate's verdict"}`);
            continue;
          }
          for (const tool of desc.tools) {
            registry.set(tool.name, { descriptorId: desc.id, descriptor: desc, tool, ...gate });
          }
        }
      }
    }
  } catch (err) {
    console.error(`[extensions] the wasm shelf could not be loaded: ${err?.message ?? err} — every other tool stays loaded`);
  }
}

// ── the inventory: declared against enforced, per extension (vwb) ──────────

export function inventory() {
  const extensions = [...new Set([...registry.values()].map((e) => e.descriptorId))].map((id) => {
    const entry = registry.get([...registry.keys()].find((k) => registry.get(k).descriptorId === id));
    return {
      id,
      name: entry.descriptor.name,
      source: entry.descriptor.source,
      runsIn: entry.descriptor.runsIn,
      declared: entry.descriptor.capabilities ?? [],
      enforced: entry.enforced, // capability -> mechanism — declared is NOT enforced; this is the difference, shown
      bounds: entry.descriptor.bounds ?? {},
      tools: entry.descriptor.tools.map((t) => t.name),
      // Invocation metadata, not descriptor params (which may contain private defaults).
      toolDetails: entry.descriptor.tools.map((t) => ({
        name: t.name,
        description: t.description ?? "",
        primitive: t.primitive,
        arguments: t.primitive === "http-get" ? ["url"] : t.primitive === "write-file" ? ["path", "content"] : t.primitive === "read-file" ? ["path"] : [],
      })),
      gets: entry.gets,
      cannotHave: entry.cannotHave,
    };
  });
  const proposals = listIds(PROPOSALS_DIR).map((id) => {
    const r = readProposal(id);
    return r ? { id, name: r.name, state: r.state, source: r.source, declared: r.capabilities ?? [], refusal: r.refusal ?? null } : { id, state: "unreadable" };
  });
  // The inventory reads the DIRECTORY TRUTH at call time, not the last reload: a file
  // dropped mid-session is visible as present-not-admitted immediately (voicebox-beads-t9j).
  const admittedNow = admittedIds();
  const present = listIds(EXTENSIONS_DIR)
    .filter((id) => !admittedNow.has(id))
    .map((id) => {
      try {
        const r = JSON.parse(readFileSync(path.join(EXTENSIONS_DIR, `${id}.json`), "utf8"));
        return { id, name: r.name, state: "present-not-admitted", note: "in the host directory without a recorded admission — visible, never live" };
      } catch {
        return { id, state: "present-not-admitted", note: "unreadable, never admitted" };
      }
    });
  // ADMITTED BUT NOT LIVE (voicebox-beads-qdo): every way loadRegistry declined to load an
  // admitted extension, by name, with the next action — the silent half-loaded state is closed.
  const failedLoads = [...loadFailures.values()];
  return { placement: PLACEMENT, extensions, proposals, present, failedLoads, catalogueCount: catalogue().length };
}

// ── the runtime: mediated interfaces, bounds enforced per call ─────────────
// PATH AUTHORIZATION IS NOT HERE ANYMORE: the local `contained()` copy this file carried (and the
// realpath re-checks below it) moved to the one owner, `lib/path-auth.mjs` (voicebox-beads-q0a3) —
// the tool path now asks `authorizeMachinePath` and gets the verbs' OWN line: lexical → realpath →
// audit → dotfile. Two things that were silent gaps close with it: an admitted tool could touch a
// dotfile inside the root (`.env`, `.host-token`) because only the turn path denied them, and a
// write to a NEW file under a symlinked directory skipped the realpath pass (ENOENT was swallowed
// and the unresolved path written). The base is the ACTIVE root (gto), handed per call — never
// the boot-time WORKSPACE.

// A redirect never leaves the mediated fetch's sight: every hop is checked
// against bounds.hosts and charged against the budget, and the audit records
// the URL that actually SERVED the bytes, not only the one requested.
// (Review finding, isocan-flash 2026-09-19: plain fetch follows redirects by
// default, so a declared host answering 302 reached an undeclared origin
// while the report named the declared host — the reachable set was not the
// reviewed set.)
const MAX_REDIRECT_HOPS = 5; // ponytail: a constant; promote to bounds.maxRedirects if a tool ever needs more
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

async function callHttp(tool, entry, args, act) {
  const bounds = entry.descriptor.bounds ?? {};
  const raw = String(args?.url ?? tool.params?.url ?? "");
  let url;
  try {
    url = new URL(raw);
  } catch {
    const refused = "bad-url";
    const why = `'${redactSecrets(raw.slice(0, 80))}' is not a URL the mediated fetch will consider`;
    console.error(`[extension:refused] ${refused}: ${why}`);
    return { ok: false, refused, why };
  }
  const urlSafety = checkHttpUrlSafety(url);
  if (!urlSafety.ok) {
    console.error(`[extension:refused] ${urlSafety.refused}: ${urlSafety.why}`);
    audit(act, "refuse", urlSafety.refused, "refused", { requested: redactSecrets(url.href) }, urlSafety.why);
    if (urlSafety.refused === "scheme-not-allowed") {
      return { ok: false, refused: "scheme-not-allowed", why: urlSafety.why };
    }
    return { ok: false, refused: "credentials-not-allowed", why: urlSafety.why };
  }
  // A QUERY argument rides the declared URL's search params: the tool's params.url is the
  // endpoint, the caller's query is the variable part. Only applied when the endpoint has no
  // query of its own already — an args.url that carries its own params is authoritative.
  const query = String(args?.query ?? args?.q ?? "").trim();
  if (query && !url.searchParams.has("q")) url.searchParams.set("q", query);

  // Extension-defined headers with environment-variable interpolation: a header value
  // starting with `$` is resolved from the host's environment (e.g. "$BRAVE_API_KEY" →
  // process.env.BRAVE_API_KEY). Unresolvable refs are dropped, never sent as the literal
  // "$NAME" — that would leak the variable's NAME to the target host without its value.
  // Secrets are NEVER logged; the log names the header, not the value, and the logged
  // URL is scrubbed through redactSecrets (voicebox-beads-l9i3).
  const declaredHeaders = tool.params?.headers ?? {};
  const resolvedHeaders = {};
  const headerNames = [];
  for (const [hKey, hVal] of Object.entries(declaredHeaders)) {
    if (typeof hVal !== "string" || !hVal.startsWith("$")) continue;
    const envKey = hVal.slice(1);
    const envVal = process.env[envKey];
    if (envVal) {
      resolvedHeaders[hKey] = envVal;
      headerNames.push(hKey);
    } else {
      console.error(`[extension:network] header ${hKey}: env ${envKey} is not set — skipping; the API may refuse the request`);
    }
  }
  if (!(bounds.hosts ?? []).includes(url.hostname)) {
    // The named refusal: the bound is the declaration made true.
    const refused = "host-not-allowed";
    const why = `mediated fetch refuses '${url.hostname}': bounds.hosts is [${(bounds.hosts ?? []).join(", ")}]`;
    console.error(`[extension:refused] ${refused}: ${why}`);
    return { ok: false, refused, why };
  }
  const egress = await checkHttpEgressTarget(url, bounds);
  if (!egress.ok) {
    console.error(`[extension:refused] private-address-not-allowed: ${egress.why}`);
    audit(act, "refuse", "private-address-not-allowed", "refused", { requested: redactSecrets(url.href) }, egress.why);
    return { ok: false, refused: "private-address-not-allowed", why: egress.why };
  }
  const chain = [url.href];
  console.log(`[extension:network] fetch ${redactSecrets(url.href)}`);
  for (;;) {
    // The budget counts REQUESTS, not calls — a redirect is a request the
    // declared host did not have to serve, and it is charged like one.
    const used = budgets.get(tool.name) ?? 0;
    if (used >= (bounds.maxRequests ?? 0)) {
      const refused = "budget-exhausted";
      const why = `budget exhausted for '${tool.name}': ${used} of ${bounds.maxRequests} requests used — raise bounds.maxRequests and re-admit`;
      console.error(`[extension:refused] ${refused}: ${why}`);
      return { ok: false, refused, why };
    }
    budgets.set(tool.name, used + 1);
    const fetchStart = performance.now();
    if (headerNames.length) console.error(`[extension:network] fetch ${redactSecrets(url.href)} (auth: ${headerNames.join(", ")})`);
    let r;
    try {
      r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000), headers: resolvedHeaders });
    } catch (e) {
      const why = e?.message ?? String(e);
      console.error(`[extension:refused] fetch-failed: ${redactSecrets(why)}`);
      audit(act, "refuse", "fetch-failed", "refused", { requested: url.href }, why);
      return { ok: false, refused: "fetch-failed", why };
    }
    const fetchMs = Math.round(performance.now() - fetchStart);
    if (REDIRECT_STATUS.has(r.status)) {
      const loc = r.headers.get("location");
      try { await r.arrayBuffer(); } catch { /* drain the socket; the body is not ours to read */ }
      if (!loc) {
        const why = `${r.status} from '${url.hostname}' carried no Location`;
        console.error(`[extension:refused] redirect-without-location: ${why}`);
        audit(act, "refuse", "redirect-without-location", "refused", { requested: url.href }, why);
        return { ok: false, refused: "redirect-without-location", why, chain };
      }
      let next;
      try {
        next = new URL(loc, url); // relative Locations resolve against the redirecting URL
      } catch {
        const why = `Location '${redactSecrets(loc.slice(0, 80))}' does not resolve`;
        console.error(`[extension:refused] bad-redirect: ${why}`);
        audit(act, "refuse", "bad-redirect", "refused", { requested: url.href }, why);
        return { ok: false, refused: "bad-redirect", why, chain };
      }
      chain.push(next.href);
      console.log(`[extension:network] redirect (${r.status}) -> ${redactSecrets(next.href)}`);
      const nextSafety = checkHttpUrlSafety(next);
      if (!nextSafety.ok) {
        const cleanChain = chain.map((c) => redactSecrets(c)).join(" → ");
        const why = `${nextSafety.why} (chain: ${cleanChain})`;
        console.error(`[extension:refused] ${nextSafety.refused}: ${why}`);
        audit(act, "refuse", nextSafety.refused, "refused", { requested: redactSecrets(chain[0]) }, why);
        if (nextSafety.refused === "scheme-not-allowed") {
          return { ok: false, refused: "scheme-not-allowed", why, chain };
        }
        return { ok: false, refused: "credentials-not-allowed", why, chain };
      }
      if (!(bounds.hosts ?? []).includes(next.hostname)) {
        // The bound holds across the redirect, BY NAME — the hop is named
        // exactly like a first call to it would be.
        const cleanChain = chain.map((c) => redactSecrets(c)).join(" → ");
        const why = `redirect to '${next.hostname}' refuses: not in bounds.hosts [${(bounds.hosts ?? []).join(", ")}] (chain: ${cleanChain})`;
        console.error(`[extension:refused] redirect-host-not-allowed: ${why}`);
        audit(act, "refuse", "redirect-host-not-allowed", "refused", { requested: chain[0] }, why);
        return { ok: false, refused: "redirect-host-not-allowed", why, chain };
      }
      const nextEgress = await checkHttpEgressTarget(next, bounds);
      if (!nextEgress.ok) {
        const cleanChain = chain.map((c) => redactSecrets(c)).join(" → ");
        const why = `${nextEgress.why} (chain: ${cleanChain})`;
        console.error(`[extension:refused] private-address-not-allowed: ${why}`);
        audit(act, "refuse", "private-address-not-allowed", "refused", { requested: redactSecrets(chain[0]) }, why);
        return { ok: false, refused: "private-address-not-allowed", why, chain };
      }
      if (chain.length > MAX_REDIRECT_HOPS) {
        const cleanChain = chain.map((c) => redactSecrets(c)).join(" → ");
        const why = `more than ${MAX_REDIRECT_HOPS} redirects (chain: ${cleanChain})`;
        console.error(`[extension:refused] too-many-redirects: ${why}`);
        audit(act, "refuse", "too-many-redirects", "refused", { requested: chain[0] }, why);
        return { ok: false, refused: "too-many-redirects", why, chain };
      }
      url = next;
      continue;
    }
    const body = await r.text();
    console.log(`[extension:network] ${r.status} ${r.statusText || "OK"} (${body.length} bytes, ${fetchMs}ms)`);
    let answerText = "";
    if (r.headers.get("content-type")?.includes("json") || body.trim().startsWith("{")) {
      try {
        const data = JSON.parse(body);
        if (data.Answer) answerText = String(data.Answer);
        else if (data.AbstractText) answerText = `${data.Heading ? data.Heading + " " : ""}${data.AbstractText}`;
        else if (Array.isArray(data.RelatedTopics) && data.RelatedTopics[0]?.Text) answerText = String(data.RelatedTopics[0].Text);
        // Brave Search (b83/81w): web.results array with title, description, url
        else if (Array.isArray(data.web?.results)) {
          answerText = data.web.results.map(r => `${r.title}: ${r.description}\n${r.url}`).join("\n\n");
        }
      } catch { /* raw body remains */ }
    }
    // observed carries the OUTCOME: the URL that actually served the bytes.
    audit(act, "allow", entry.descriptorId, "ok", { bytes: body.length, servedBy: url.href, via: chain }, null);
    return {
      ok: true,
      status: r.status,
      host: url.hostname,
      servedBy: url.href,
      via: chain,
      request: `${used + 1}/${bounds.maxRequests}`,
      body: body.slice(0, 2000),
      ...(answerText ? { answer: answerText } : {}),
    };
  }
}

/**
 * callTool(name, args) — the ONLY way an admitted tool runs.
 * Resolves to { ok, ... } or { ok: false, refused, why }.
 */
export async function callTool(name, args = {}) {
  const started = performance.now();
  const wanted = String(name);
  console.log(`[extension] calling '${wanted}' args=${redactSecrets(JSON.stringify(args))}`);
  const entry = registry.get(wanted);
  if (!entry) {
    // Name the state, not just the miss: a caller should learn WHY the tool
    // it remembers is not here — pending, refused (with the rule), or unknown.
    const proposal = listIds(PROPOSALS_DIR)
      .map((id) => readProposal(id))
      .find((r) => r?.tools?.some((t) => t.name === wanted));
    if (proposal?.state === "pending") {
      const refused = "not-admitted";
      const why = `'${wanted}' is a pending proposal — the host has not admitted it`;
      console.error(`[extension:refused] ${refused}: ${why}`);
      return { ok: false, refused, why };
    }
    if (proposal?.state === "refused") {
      const refused = "admission-refused";
      const why = `'${wanted}' was refused at admission (${proposal.refusal?.rule}): ${proposal.refusal?.why}`;
      console.error(`[extension:refused] ${refused}: ${why}`);
      return { ok: false, refused, why };
    }
    const refused = "unknown-tool";
    const why = `no tool '${wanted}' in the loaded set`;
    console.error(`[extension:refused] ${refused}: ${why}`);
    return { ok: false, refused, why };
  }

  const { tool } = entry;
  const act = { kind: PRIMITIVE_NEEDS[tool.primitive].includes("network") ? "network" : PRIMITIVE_NEEDS[tool.primitive][0] ?? "read", target: String(args?.path ?? tool.params?.path ?? tool.params?.url ?? tool.name), tool: tool.name };

  if (tool.primitive === "wasm") {
    // The wasm branch: a pure module inside its own containment. The CALL-TIME rehash lives in
    // callWasmTool — the only path a tool runs, so the check cannot be walked around. No file
    // scope, no network: the act is the compute itself, and the audit records which digest ran.
    const t0 = performance.now();
    const result = await callWasmTool(tool, args);
    const ms = Math.round(performance.now() - t0);
    if (!result.ok) {
      console.error(`[extension:refused] ${result.refused ?? "wasm-error"}: ${result.why}`);
    } else {
      console.log(`[extension:wasm] ${tool.name} executed in ${ms}ms (${result.inputBytes ?? 0} bytes in -> ${result.returned ?? 0} bytes out, digest: ${result.digest?.slice(0, 16)}...)`);
    }
    audit(act, result.ok ? "allow" : "refuse", entry.descriptorId, result.ok ? "ok" : (result.refused ?? "error"), result.ok ? { digest: result.digest, inputBytes: result.inputBytes, returned: result.returned } : null, result.ok ? null : result.why);
    return result;
  }
  if (tool.primitive === "now") {
    const result = { ok: true, action: "now", content: new Date().toString() };
    console.log(`[extension] ${tool.name} executed in ${Math.round(performance.now() - started)}ms`);
    audit(act, "allow", entry.descriptorId, "ok", { exists: true }, null);
    return result;
  }
  if (tool.primitive === "list-files") {
    // The ACTIVE root's files (gto) — never the boot-time WORKSPACE's. A page-owned root is
    // listed by the page, through the same dispatch a turn uses.
    const ar = hostHooks.activeRoot?.() ?? null;
    if (!ar) {
      const refused = "root-not-declared";
      const why = "no project root is declared, so there is nothing to list — the environment declares one (POST /api/root) when it opens a project";
      console.error(`[extension:refused] ${refused}: ${why}`);
      return { ok: false, refused, why };
    }
    if (!ar.root || ar.root.kind !== "machine") {
      if (hostHooks.actViaPage) {
        const routed = await hostHooks.actViaPage({ verb: "list", name: "", turn: `tool:${tool.name}` });
        audit(act, routed.ok ? "allow" : "refuse", entry.descriptorId, routed.ok ? "ok" : "refused", { via: "page" }, routed.ok ? null : routed.error ?? routed.why);
        if (!routed.ok) {
          console.error(`[extension:refused] ${routed.refused ?? "page-refused"}: ${routed.why ?? routed.error}`);
        } else {
          console.log(`[extension] ${tool.name} listed files via page in ${Math.round(performance.now() - started)}ms`);
        }
        return routed.ok ? { ok: true, action: "list", files: routed.files ?? [], via: "page" } : { ok: false, refused: routed.refused ?? "page-refused", why: routed.why ?? routed.error, via: "page" };
      }
      const refused = "root-not-reachable-from-here";
      const why = "the active root belongs to the page, and this host has no channel to it — the act belongs to that side";
      console.error(`[extension:refused] ${refused}: ${why}`);
      return { ok: false, refused, why };
    }
    const files = readdirSync(ar.root.path).filter((f) => f !== "proposals" && !f.startsWith("."));
    console.log(`[extension] ${tool.name} listed ${files.length} files in ${Math.round(performance.now() - started)}ms`);
    audit(act, "allow", entry.descriptorId, "ok", { exists: true }, null, undefined, ar.root.path);
    return { ok: true, action: "list", files };
  }
  if (tool.primitive === "http-get") {
    // Network tools take a URL, not a path — the generic file-scope logic
    // below does not apply to them.
    return callHttp(tool, entry, args, act);
  }
  // The file primitives (read-file, write-file) resolve against the ACTIVE root.
  const activeRoot = hostHooks.activeRoot?.() ?? null;
  if (!activeRoot) {
    const refused = "root-not-declared";
    const why = "no project root is declared, so there is nowhere to act — the environment declares one (POST /api/root) when it opens a project";
    console.error(`[extension:refused] ${refused}: ${why}`);
    return { ok: false, refused, why };
  }
  if (activeRoot.root?.kind !== "machine") {
    // The root is the page's: the act routes through the same dispatch a turn takes
    // (core/dispatch.ts), and the page's own audit records the act.
    if (!hostHooks.actViaPage) {
      const refused = "root-not-reachable-from-here";
      const why = "the active root belongs to the page, and this host has no channel to it — the act belongs to that side";
      console.error(`[extension:refused] ${refused}: ${why}`);
      return { ok: false, refused, why };
    }
    const verb = tool.primitive === "read-file" ? "read" : "write";
    const rel0 = String(args?.path ?? tool.params?.path ?? "");
    const routed = await hostHooks.actViaPage({ verb, name: rel0, ...(verb === "write" ? { content: String(args?.content ?? tool.params?.content ?? "") } : {}), turn: `tool:${tool.name}` });
    audit(act, routed.ok ? "allow" : "refuse", entry.descriptorId, routed.ok ? "ok" : "refused", { via: "page" }, routed.ok ? null : routed.error ?? routed.why);
    if (!routed.ok) {
      console.error(`[extension:refused] ${routed.refused ?? "page-refused"}: ${routed.why ?? routed.error}`);
      return { ok: false, refused: routed.refused ?? "page-refused", why: routed.why ?? routed.error, via: "page" };
    }
    console.log(`[extension] ${tool.name} ${verb} via page in ${Math.round(performance.now() - started)}ms`);
    if (verb === "read") return { ok: true, action: rel0, content: routed.content ?? "", via: "page" };
    return { ok: true, action: routed.action ?? `wrote ${rel0}`, via: "page" };
  }
  const rel = String(args?.path ?? tool.params?.path ?? "");
  // ONE ASK, the verbs' own line (lib/path-auth.mjs, voicebox-beads-q0a3): lexical → realpath →
  // audit → dotfile, against the ACTIVE root. This replaces the file-private `contained()` copy and
  // the per-primitive realpath re-checks, and closes two silent gaps with them: a dotfile inside the
  // root (.env, .host-token) is refused like every verb refuses it, and a NEW file under a symlinked
  // directory is checked by the symlink it would be created through (the walk-up realpath) instead
  // of the swallowed-ENOENT write that never checked anything.
  const verdict = authorizeMachinePath(activeRoot.root, rel);
  if (!verdict.ok) {
    const why = verdict.refused === "outside-root"
      ? `'${rel}' escapes the project root — the scope the tool was admitted under (${verdict.why})`
      : verdict.why;
    console.error(`[extension:refused] ${verdict.refused}: ${why}`);
    audit(act, "refuse", verdict.refused, "refused", null, why, undefined, activeRoot.root.path);
    return { ok: false, refused: verdict.refused, why };
  }
  const candidate = verdict.path;
  if (tool.primitive === "read-file") {
    try {
      const content = readFileSync(candidate, "utf8");
      console.log(`[extension] ${tool.name} read ${rel} (${content.length} bytes, ${Math.round(performance.now() - started)}ms)`);
      audit(act, "allow", entry.descriptorId, "ok", { exists: true, bytes: content.length }, null, undefined, activeRoot.root.path);
      return { ok: true, action: rel, content };
    } catch (e) {
      const why = e.code === "ENOENT" ? `no file '${rel}'` : `'${rel}' escapes the project root`;
      const code = e.code === "ENOENT" ? "missing" : "outside-root";
      console.error(`[extension:refused] ${code}: ${why}`);
      audit(act, "refuse", code, "refused", null, why, undefined, activeRoot.root.path);
      return { ok: false, refused: code, why };
    }
  }
  if (tool.primitive === "write-file") {
    const maxBytes = entry.descriptor.bounds?.maxBytes ?? 65536;
    const content = String(args?.content ?? tool.params?.content ?? "");
    if (content.length > maxBytes) {
      const why = `write of ${content.length} bytes exceeds bounds.maxBytes (${maxBytes})`;
      console.error(`[extension:refused] over-budget: ${why}`);
      const refused = { ok: false, refused: "over-budget", why };
      audit(act, "refuse", "over-budget", "refused", null, refused.why);
      return refused;
    }
    writeFileSync(candidate, content);
    console.log(`[extension] ${tool.name} wrote ${rel} (${content.length} bytes, ${Math.round(performance.now() - started)}ms)`);
    audit(act, "allow", entry.descriptorId, "ok", { exists: true, bytes: content.length }, null, undefined, activeRoot.root.path);
    return { ok: true, action: `wrote ${rel} (${content.length} bytes)` };
  }
  const refused = "unknown-primitive";
  const why = `primitive '${tool.primitive}' has no runtime — the gate should never have admitted this`;
  console.error(`[extension:refused] ${refused}: ${why}`);
  return { ok: false, refused, why };
}

// Boot = the host's load. Every later load happens only through admitProposal.
loadRegistry();
