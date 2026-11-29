// tests/environment-origin-validation.test.mjs — unit tests for environment origin validation (#21).
import test from "node:test";
import assert from "node:assert/strict";
import { parseEnvironment, validateEnvironmentOrigin } from "../core/environment.ts";

test("validateEnvironmentOrigin accepts bare http(s) origins and normalizes canonical origin", () => {
  const cases = [
    ["http://127.0.0.1:9", "http://127.0.0.1:9"],
    ["http://127.0.0.1:8787/", "http://127.0.0.1:8787"],
    ["http://localhost:8787", "http://localhost:8787"],
    ["http://[::1]:8787", "http://[::1]:8787"],
    ["https://atlas.tail123.ts.net", "https://atlas.tail123.ts.net"],
    ["https://atlas.tail123.ts.net/", "https://atlas.tail123.ts.net"],
    ["HTTP://LOCALHOST:8080/", "http://localhost:8080"],
    ["https://example.com:443", "https://example.com"],
  ];
  for (const [input, expected] of cases) {
    const res = validateEnvironmentOrigin(input);
    assert.equal(res.ok, true, `expected '${input}' to be accepted: ${JSON.stringify(res)}`);
    assert.equal(res.origin, expected);
  }
});

test("validateEnvironmentOrigin refuses non-http(s) schemes, credentials, paths, queries, fragments, and unspecified bind hosts", () => {
  const rejected = [
    "",
    "   ",
    null,
    undefined,
    "not-a-url",
    "serverhttp://h:1",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<h1>hi</h1>",
    "ftp://127.0.0.1:21",
    "ws://127.0.0.1:8787",
    "http://user:pass@127.0.0.1:8787",
    "https://token@example.com",
    "http://127.0.0.1:8787@evil.example",
    "http://127.0.0.1:8787/api/health",
    "http://127.0.0.1:8787?foo=1",
    "http://127.0.0.1:8787?",
    "http://127.0.0.1:8787#frag",
    "http://127.0.0.1:8787#",
    "http://0.0.0.0:8787",
    "http://[::]:8787",
    "http://127.0.0.1:0",
  ];
  for (const input of rejected) {
    const res = validateEnvironmentOrigin(input);
    assert.equal(res.ok, false, `expected '${String(input)}' to be refused`);
    assert.equal(res.refused, "bad-request");
    assert.ok(res.why.length > 0);
  }
});

test("parseEnvironment validates server origins while preserving browser and fence declarations", () => {
  const validServer = parseEnvironment({
    key: "env_1",
    label: "remote",
    kind: "server",
    origin: "https://remote.example:8443/",
  });
  assert.equal(validServer.ok, true);
  assert.equal(validServer.value.origin, "https://remote.example:8443");

  const badServer = parseEnvironment({
    key: "env_2",
    label: "remote",
    kind: "server",
    origin: "file:///tmp/x",
  });
  assert.equal(badServer.ok, false);
  assert.equal(badServer.refused, "bad-request");

  const fence = parseEnvironment({ key: "env_3", label: "box", kind: "fence" });
  assert.equal(fence.ok, true);
  assert.equal(fence.value.origin, "booted-by-host");

  const browser = parseEnvironment({ key: "env_4", label: "tab", kind: "browser" });
  assert.equal(browser.ok, true);
  assert.equal(browser.value.origin, "");
});
