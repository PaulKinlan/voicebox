// tests/environment-registry.test.mjs — THE ENVIRONMENT REGISTRY: a server-owned list of hosts.
//
//   node --test tests/environment-registry.test.mjs
//
// The gap Paul named, driving the live page: the top-right answered "the local server answered" —
// ONE environment — when the ask is a LIST of them. The registry is server-owned (the same list from
// every browser), the "+" button declares a descriptor without starting anything, and a host that is
// listed but not running is REFUSED BY NAME (`environment-unreachable`), never shown as ready. An
// unreadable registry file is a different named refusal (`environment-list-unreadable`), because the
// remedy is the file, not the service.
//
// Driven against the real server as a subprocess: every assertion is an HTTP response or bytes on
// disk, never the server's account of itself.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "./lib/server.mjs";

let server;
let BASE;
let scratch;

const listEnvs = () => fetch(`${BASE}/api/environments`).then((r) => r.json());
const addEnv = (body) =>
  fetch(`${BASE}/api/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

test.before(async () => {
  scratch = mkdtempSync(path.join(os.tmpdir(), "voicebox-env-"));
  server = await startServer({ env: { VOICEBOX_WORKSPACE: path.join(scratch, "workspace") }, cwd: scratch });
  BASE = server.base;
});

test.after(async () => {
  await server.stop();
  rmSync(scratch, { recursive: true, force: true });
});

test("the local server is always a row, and it is reachable by construction", async () => {
  const { environments } = await listEnvs();
  const local = environments.find((e) => e.key === "local");
  assert.ok(local, "the local server is a row even with no registry file");
  assert.equal(local.kind, "server");
  assert.equal(local.reachable, true);
  assert.equal(local.refused, null);
});

test("declaring a server environment writes the descriptor and does NOT start it — a stopped host is named unreachable", async () => {
  const added = await addEnv({ label: "atlas box", kind: "server", origin: "http://127.0.0.1:9" });
  assert.equal(added.status, 200);
  assert.equal(added.body.ok, true);
  assert.equal(added.body.environment.label, "atlas box");
  assert.ok(added.body.environment.key, "the server issued a stable key");
  assert.notEqual(added.body.environment.key, "atlas box", "the key is not the label");

  // The descriptor is on disk, server-owned, so a second browser would read the same list.
  const file = path.join(scratch, "workspace", "environments.json");
  assert.ok(existsSync(file), "the registry is written to the server's workspace");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(stored.environments.length, 1);
  assert.equal(stored.environments[0].label, "atlas box");

  // The next read probes it: nothing is listening on that port, so it is unreachable BY NAME.
  const { environments } = await listEnvs();
  const remote = environments.find((e) => e.label === "atlas box");
  assert.ok(remote, "the declared environment is in the list");
  assert.equal(remote.reachable, false, "a stopped service is not shown as reachable");
  assert.equal(remote.refused, "environment-unreachable");
  assert.match(remote.why, /not running|did not answer/i, "the refusal names the remedy, not just the denial");
});

test("a malformed declaration is refused by name and does not touch the list", async () => {
  const before = (await listEnvs()).environments.length;
  const noLabel = await addEnv({ kind: "server", origin: "http://127.0.0.1:9" });
  assert.equal(noLabel.status, 400);
  assert.equal(noLabel.body.ok, false);
  assert.equal(noLabel.body.refused, "bad-request");
  const noOrigin = await addEnv({ label: "nowhere", kind: "server" });
  assert.equal(noOrigin.status, 400);
  assert.match(noOrigin.body.why, /origin/i);
  assert.equal((await listEnvs()).environments.length, before, "a refused declaration stores nothing");
});

test("an unreadable registry file is its own refusal, distinct from an empty list", async () => {
  // Write a torn file over the good one and confirm the read says the LIST is broken, not empty.
  const file = path.join(scratch, "workspace", "environments.json");
  writeFileSync(file, "{ not json");
  const res = await fetch(`${BASE}/api/environments`);
  const body = await res.json();
  assert.equal(res.status, 500);
  assert.equal(body.ok, false);
  assert.equal(body.refused, "environment-list-unreadable");
  assert.match(body.why, /could not be read/i);
  // Restore a good file so the suite's afterEach and any later case is clean.
  writeFileSync(file, JSON.stringify({ environments: [] }));
});

test("a hand-edited descriptor's boundary/capability claims are NOT inherited — the probe is their only writer", async () => {
  // A file that CLAIMS a measured boundary it never measured must not reach the page as one. The
  // probe is the only legitimate writer of boundary/capability, so a stored row arrives nulled.
  const file = path.join(scratch, "workspace", "environments.json");
  writeFileSync(file, JSON.stringify({
    environments: [{
      key: "env_fake", label: "a claim, not a measurement", kind: "server", origin: "http://127.0.0.1:9",
      boundary: { network: "fenced" }, capability: { tools: { node: { value: true } } },
      reach: "ambient", declaredAt: new Date().toISOString(),
    }],
  }));
  const { environments } = await listEnvs();
  const fake = environments.find((e) => e.key === "env_fake");
  assert.ok(fake, "the stored row is listed");
  assert.equal(fake.boundary, null, "a stored boundary claim is re-nulled, not echoed as a measurement");
  assert.equal(fake.capability, null, "a stored capability claim is re-nulled, not echoed as a measurement");
  writeFileSync(file, JSON.stringify({ environments: [] }));
});

// voicebox-beads-mrr7: the unconditional append filled one operator's list with ~21 copies each of
// three workers. The declare is now idempotent for an exact repeat, and the registry heals a
// polluted file on read and persists the healing on the next write.
test("declaring the same environment twice keeps ONE row and hands back the existing one", async () => {
  const file = path.join(scratch, "workspace", "environments.json");
  writeFileSync(file, JSON.stringify({ environments: [] }));
  const descriptor = { label: "Worker Alpha", kind: "server", origin: "http://127.0.0.1:9" };
  const first = await addEnv(descriptor);
  assert.equal(first.status, 200);
  assert.equal(first.body.deduped, undefined, "the first declare is a new row, not a dedupe");
  for (let i = 0; i < 3; i++) {
    const again = await addEnv(descriptor);
    assert.equal(again.status, 200);
    assert.equal(again.body.deduped, true, "an exact repeat is answered with the existing row");
    assert.equal(again.body.environment.key, first.body.environment.key, "the repeat keeps the FIRST row's key — the one a person may have paired");
  }
  const { environments } = await listEnvs();
  assert.equal(environments.filter((e) => e.label === "Worker Alpha").length, 1, "four declares, one row");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).environments.length, 1, "the file holds one row too");

  // The OTHER direction, locked (the regression that would break workers-on-two-hosts): only the
  // exact triple collapses — a different origin, a different label, or a different kind is a NEW row.
  const differentOrigin = await addEnv({ label: "Worker Alpha", kind: "server", origin: "http://127.0.0.1:10" });
  assert.equal(differentOrigin.body.deduped, undefined, "same label on another host is its own environment");
  const differentLabel = await addEnv({ label: "Worker Beta", kind: "server", origin: "http://127.0.0.1:9" });
  assert.equal(differentLabel.body.deduped, undefined, "another name for the same host is its own row");
  const after = await listEnvs();
  assert.equal(after.environments.filter((e) => e.label === "Worker Alpha").length, 2, "same name, two hosts, two rows");

  // The identity is STRUCTURED (review, mrr7): no field value can smuggle a boundary — a label
  // carrying delimiter characters must not collide with another valid row.
  const smuggleA = await addEnv({ label: "Worker|Alpha", kind: "server", origin: "http://h:1" });
  const smuggleB = await addEnv({ label: "Worker", kind: "server", origin: "http://alpha:1" });
  assert.equal(smuggleA.status, 200);
  assert.equal(smuggleB.status, 200);
  assert.notEqual(smuggleA.body.environment.key, smuggleB.body.environment?.key, "distinct rows must not share a key");
  const final = await listEnvs();
  assert.ok(final.environments.some((e) => e.label === "Worker|Alpha" && e.origin === "http://h:1"), "the first row survived the write");
  assert.ok(final.environments.some((e) => e.key === smuggleB.body.environment.key), "the second row's key survived the write — the old delimiter-join identity silently dropped it (review, mrr7)");
  writeFileSync(file, JSON.stringify({ environments: [] }));
});

test("server environment origins must be bare http(s) origins without credentials, paths, or unspecified hosts (#21)", async () => {
  const file = path.join(scratch, "workspace", "environments.json");
  writeFileSync(file, JSON.stringify({ environments: [] }));

  for (const badOrigin of [
    "serverhttp://h:1",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ftp://127.0.0.1:21",
    "http://user:pass@127.0.0.1:9",
    "http://127.0.0.1:9/extra/path",
    "http://127.0.0.1:9?query=1",
    "http://127.0.0.1:9#frag",
    "http://0.0.0.0:9",
    "http://[::]:9",
    "http://127.0.0.1:0",
  ]) {
    const res = await addEnv({ label: "bad origin", kind: "server", origin: badOrigin });
    assert.equal(res.status, 400, `expected '${badOrigin}' to be refused, got ${res.status}`);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.refused, "bad-request");
  }

  // Trailing slash is normalized to bare origin.
  const trailing = await addEnv({ label: "trailing slash", kind: "server", origin: "http://127.0.0.1:9/" });
  assert.equal(trailing.status, 200);
  assert.equal(trailing.body.environment.origin, "http://127.0.0.1:9");

  // Defense-in-depth: a hand-edited registry entry with an invalid origin is refused before host fetch.
  writeFileSync(file, JSON.stringify({
    environments: [{
      key: "env_tampered",
      label: "tampered",
      kind: "server",
      origin: "file:///etc/passwd",
      reach: "ambient",
      declaredAt: new Date().toISOString(),
    }],
  }));
  const listed = await listEnvs();
  const tampered = listed.environments.find((e) => e.key === "env_tampered");
  assert.ok(tampered);
  assert.equal(tampered.reachable, false);
  assert.equal(tampered.refused, "invalid-environment-origin");
  writeFileSync(file, JSON.stringify({ environments: [] }));
});

test("a polluted registry file reads deduplicated, and the next write persists the healed list", async () => {
  // Paul's file, in miniature: three workers, each repeated, every row indistinguishable.
  const file = path.join(scratch, "workspace", "environments.json");
  const worker = (name, n) => ({ key: `env_dup_${name}_${n}`, label: `Worker ${name}`, kind: "server", origin: "http://127.0.0.1:9", declaredAt: new Date().toISOString() });
  const polluted = [];
  for (let i = 0; i < 4; i++) for (const name of ["Alpha", "Beta", "Gamma"]) polluted.push(worker(name, i));
  writeFileSync(file, JSON.stringify({ environments: polluted }));

  const { environments } = await listEnvs();
  const workers = environments.filter((e) => e.label?.startsWith("Worker "));
  assert.equal(workers.length, 3, "twelve polluted rows render as the three they point at");
  assert.deepEqual(workers.map((e) => e.label).sort(), ["Worker Alpha", "Worker Beta", "Worker Gamma"]);
  assert.equal(workers.find((e) => e.label === "Worker Alpha").key, "env_dup_Alpha_0", "the FIRST row of each name wins — the one a person may have paired");

  // The file still holds the pollution (read heals the VIEW, not the disk) — until the next write,
  // which persists the healed list.
  assert.equal(JSON.parse(readFileSync(file, "utf8")).environments.length, 12, "a read alone does not rewrite the operator's file");
  const added = await addEnv({ label: "atlas box", kind: "server", origin: "http://127.0.0.1:9" });
  assert.equal(added.status, 200);
  const onDisk = JSON.parse(readFileSync(file, "utf8")).environments;
  assert.equal(onDisk.filter((e) => e.label?.startsWith("Worker ")).length, 3, "the next write persists the healed list");
  assert.equal(onDisk.length, 4, "the healed three plus the new declaration");
  writeFileSync(file, JSON.stringify({ environments: [] }));
});
