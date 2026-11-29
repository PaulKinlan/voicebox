// tests/egress-guard.test.mjs — unit tests for extension http-get SSRF/egress guard (#22).
import test from "node:test";
import assert from "node:assert/strict";
import {
  checkHttpEgressTarget,
  checkHttpUrlSafety,
  classifyIpAddress,
} from "../lib/egress-guard.mjs";

test("classifyIpAddress classifies IPv4, IPv6, IPv4-mapped IPv6, and NAT64 literals accurately", () => {
  assert.equal(classifyIpAddress("0.0.0.0"), "unspecified");
  assert.equal(classifyIpAddress("0.1.2.3"), "unspecified");
  assert.equal(classifyIpAddress("127.0.0.1"), "loopback");
  assert.equal(classifyIpAddress("127.255.0.1"), "loopback");
  assert.equal(classifyIpAddress("169.254.169.254"), "link-local");
  assert.equal(classifyIpAddress("10.0.0.1"), "private");
  assert.equal(classifyIpAddress("172.16.0.1"), "private");
  assert.equal(classifyIpAddress("172.31.255.255"), "private");
  assert.equal(classifyIpAddress("172.32.0.1"), "public");
  assert.equal(classifyIpAddress("192.168.1.1"), "private");
  assert.equal(classifyIpAddress("100.64.0.1"), "cgnat");
  assert.equal(classifyIpAddress("100.127.255.254"), "cgnat");
  assert.equal(classifyIpAddress("224.0.0.1"), "multicast");
  assert.equal(classifyIpAddress("255.255.255.255"), "reserved");
  assert.equal(classifyIpAddress("93.184.216.34"), "public");

  assert.equal(classifyIpAddress("::"), "unspecified");
  assert.equal(classifyIpAddress("[::]"), "unspecified");
  assert.equal(classifyIpAddress("::1"), "loopback");
  assert.equal(classifyIpAddress("[::1]"), "loopback");
  assert.equal(classifyIpAddress("fe80::1"), "link-local");
  assert.equal(classifyIpAddress("[fe80::1%en0]"), "link-local");
  assert.equal(classifyIpAddress("fc00::1"), "private");
  assert.equal(classifyIpAddress("fd12:3456::1"), "private");
  assert.equal(classifyIpAddress("ff02::1"), "multicast");
  assert.equal(classifyIpAddress("2606:2800:220:1:248:1893:25c8:1946"), "public");

  // IPv4-mapped IPv6 (dotted & hex forms) and NAT64
  assert.equal(classifyIpAddress("::ffff:169.254.169.254"), "link-local");
  assert.equal(classifyIpAddress("[::ffff:a9fe:a9fe]"), "link-local");
  assert.equal(classifyIpAddress("::ffff:127.0.0.1"), "loopback");
  assert.equal(classifyIpAddress("::ffff:7f00:1"), "loopback");
  assert.equal(classifyIpAddress("::ffff:10.0.0.5"), "private");
  assert.equal(classifyIpAddress("64:ff9b::169.254.169.254"), "link-local");
  assert.equal(classifyIpAddress("64:ff9b::93.184.216.34"), "public");

  // Hostnames return null
  assert.equal(classifyIpAddress("api.example.com"), null);
  assert.equal(classifyIpAddress("localhost"), null);
});

test("checkHttpUrlSafety allows http(s) and refuses non-http schemes and embedded credentials", () => {
  assert.equal(checkHttpUrlSafety(new URL("https://api.example.com/v1?q=hi")).ok, true);
  assert.equal(checkHttpUrlSafety(new URL("http://127.0.0.1:8787/api/health")).ok, true);

  for (const badScheme of ["file:///etc/passwd", "ftp://example.com/a", "data:text/plain,hi"]) {
    const res = checkHttpUrlSafety(new URL(badScheme));
    assert.equal(res.ok, false);
    assert.equal(res.refused, "scheme-not-allowed");
  }

  for (const credUrl of ["http://user:pass@127.0.0.1:8787/", "https://token@api.example.com/"]) {
    const res = checkHttpUrlSafety(new URL(credUrl));
    assert.equal(res.ok, false);
    assert.equal(res.refused, "credentials-not-allowed");
  }
});

test("checkHttpEgressTarget always refuses cloud metadata, link-local, and unspecified targets", async () => {
  for (const target of [
    "http://169.254.169.254/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
    "http://[fe80::1]/",
    "http://0.0.0.0:8080/",
    "http://[::]:8080/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://metadata.goog/",
  ]) {
    const res = await checkHttpEgressTarget(new URL(target), { allowPrivateNetwork: true });
    assert.equal(res.ok, false, `expected '${target}' to be refused even with allowPrivateNetwork`);
    assert.equal(res.refused, "private-address-not-allowed");
  }
});

test("checkHttpEgressTarget preserves explicit loopback/IP literals and blocks DNS rebinding to private networks", async () => {
  // Explicit IP literals declared in bounds.hosts (e.g. selfprobe / local test fixtures) stay allowed
  assert.equal((await checkHttpEgressTarget(new URL("http://127.0.0.1:8787/api/health"), { hosts: ["127.0.0.1"] })).ok, true);
  assert.equal((await checkHttpEgressTarget(new URL("http://[::1]:8787/api/health"), { hosts: ["[::1]"] })).ok, true);

  // Public hostname resolving to public IP -> allowed
  const okPublic = await checkHttpEgressTarget(
    new URL("https://api.example.com/data"),
    { hosts: ["api.example.com"] },
    { lookup: async () => [{ address: "93.184.216.34", family: 4 }] },
  );
  assert.equal(okPublic.ok, true);

  // Public hostname resolving (or rebinding) to loopback/private/CGNAT/link-local -> refused
  for (const poisonedIp of [
    "127.0.0.1",
    "::1",
    "10.0.0.8",
    "172.16.4.2",
    "192.168.0.1",
    "100.64.1.2",
    "fc00::1",
    "169.254.169.254",
    "::ffff:127.0.0.1",
  ]) {
    const res = await checkHttpEgressTarget(
      new URL("https://rebind.example.com/secret"),
      { hosts: ["rebind.example.com"] },
      { lookup: async () => [{ address: poisonedIp }] },
    );
    assert.equal(res.ok, false, `expected DNS resolution to ${poisonedIp} to be refused`);
    assert.equal(res.refused, "private-address-not-allowed");
  }

  // Multi-record DNS answer with one public and one loopback IP -> still refused
  const mixed = await checkHttpEgressTarget(
    new URL("https://dual.example.com/"),
    { hosts: ["dual.example.com"] },
    { lookup: async () => [{ address: "93.184.216.34" }, { address: "127.0.0.1" }] },
  );
  assert.equal(mixed.ok, false);
  assert.equal(mixed.refused, "private-address-not-allowed");

  // Explicit localhost hostname allows loopback, still blocks private/metadata
  const localhostOk = await checkHttpEgressTarget(
    new URL("http://localhost:8787/health"),
    { hosts: ["localhost"] },
    { lookup: async () => [{ address: "127.0.0.1" }, { address: "::1" }] },
  );
  assert.equal(localhostOk.ok, true);

  const localhostMetadata = await checkHttpEgressTarget(
    new URL("http://localhost:8787/health"),
    { hosts: ["localhost"] },
    { lookup: async () => [{ address: "169.254.169.254" }] },
  );
  assert.equal(localhostMetadata.ok, false);
  assert.equal(localhostMetadata.refused, "private-address-not-allowed");

  // Opt-in allowPrivateNetwork allows RFC1918/loopback hostname resolution, still denies metadata
  const optInPrivate = await checkHttpEgressTarget(
    new URL("http://internal.corp.local/api"),
    { hosts: ["internal.corp.local"], allowPrivateNetwork: true },
    { lookup: async () => [{ address: "10.0.0.42" }] },
  );
  assert.equal(optInPrivate.ok, true);

  const optInMetadata = await checkHttpEgressTarget(
    new URL("http://internal.corp.local/api"),
    { hosts: ["internal.corp.local"], allowPrivateNetwork: true },
    { lookup: async () => [{ address: "169.254.169.254" }] },
  );
  assert.equal(optInMetadata.ok, false);
  assert.equal(optInMetadata.refused, "private-address-not-allowed");
});
