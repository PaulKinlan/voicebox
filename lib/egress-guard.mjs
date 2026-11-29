/**
 * @summary Egress guard for extension `http-get` requests: enforces http(s) schemes, blocks embedded credentials, refuses link-local/metadata/unspecified addresses, and prevents DNS resolution to private/loopback networks for hostname bounds (#22).
 */
// lib/egress-guard.mjs — SSRF and private-address egress guard for mediated `http-get`.
//
// Zero dependencies: node:dns and node:net only. Pure classification helpers are exported
// so every IPv4, IPv6, IPv4-mapped IPv6, and DNS-resolution case can be unit-tested cleanly.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const ALWAYS_DENIED_CLASSES = new Set([
  "unspecified",
  "link-local",
  "multicast",
  "reserved",
]);

const NON_PUBLIC_CLASSES = new Set([
  "unspecified",
  "link-local",
  "loopback",
  "private",
  "cgnat",
  "multicast",
  "reserved",
]);

const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
]);

function stripBracketsAndZone(raw) {
  let value = String(raw ?? "").trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }
  const zoneIdx = value.indexOf("%");
  if (zoneIdx !== -1) {
    value = value.slice(0, zoneIdx);
  }
  return value;
}

function classifyIpv4Octets(a, b, c, d) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  if (a === 0) return "unspecified"; // 0.0.0.0/8
  if (a === 127) return "loopback"; // 127.0.0.0/8
  if (a === 169 && b === 254) return "link-local"; // 169.254.0.0/16 (incl. cloud IMDS 169.254.169.254)
  if (a === 10) return "private"; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return "private"; // 172.16.0.0/12
  if (a === 192 && b === 168) return "private"; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return "cgnat"; // 100.64.0.0/10 (RFC 6598 / Tailscale)
  if (a >= 224 && a <= 239) return "multicast"; // 224.0.0.0/4
  if (a >= 240) return "reserved"; // 240.0.0.0/4 (incl. 255.255.255.255)
  return "public";
}

function parseIpv6Groups(ip) {
  let working = ip;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Part = working.slice(lastColon + 1);
    const octets = v4Part.split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const parts = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (parts.length !== 8) return null;
  const groups = parts.map((part) => Number.parseInt(part, 16));
  if (groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

/**
 * Classify an IPv4 or IPv6 literal into its network scope:
 * `"public"`, `"loopback"`, `"private"`, `"link-local"`, `"cgnat"`,
 * `"unspecified"`, `"multicast"`, `"reserved"`, or `null` if not an IP literal.
 */
export function classifyIpAddress(rawIp) {
  const ip = stripBracketsAndZone(rawIp);
  const kind = isIP(ip);
  if (kind === 4) {
    const [a, b, c, d] = ip.split(".").map(Number);
    return classifyIpv4Octets(a, b, c, d);
  }
  if (kind === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return null;
    // Unspecified (::)
    if (g.every((x) => x === 0)) return "unspecified";
    // Loopback (::1)
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "loopback";
    // IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d) or NAT64 well-known prefix (64:ff9b::/96)
    const isV4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
    const isV4Compat = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if (isV4Mapped || isV4Compat || isNat64) {
      return classifyIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    if ((g[0] & 0xffc0) === 0xfe80) return "link-local"; // fe80::/10
    if ((g[0] & 0xfe00) === 0xfc00) return "private"; // fc00::/7 (ULA)
    if ((g[0] & 0xff00) === 0xff00) return "multicast"; // ff00::/8
    return "public";
  }
  return null;
}

/**
 * Validate URL scheme (`http:` / `https:`) and reject embedded credentials before host/egress checks.
 */
export function checkHttpUrlSafety(url) {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      refused: "scheme-not-allowed",
      why: `mediated fetch refuses scheme '${url.protocol}': only http: and https: are allowed`,
    };
  }
  if (url.username || url.password) {
    return {
      ok: false,
      refused: "credentials-not-allowed",
      why: "mediated fetch refuses URLs with embedded credentials (username or password)",
    };
  }
  return { ok: true };
}

async function defaultLookup(hostname) {
  return await dnsLookup(hostname, { all: true, verbatim: true });
}

/**
 * Enforce IP/private-address and DNS-resolution egress bounds for an admitted `http-get` request (#22).
 *
 * Policy:
 * - Link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`, `metadata.google.internal`, etc.),
 *   unspecified (`0.0.0.0/8`, `::`), multicast, and reserved addresses are ALWAYS refused.
 * - Explicit IP literals declared in `bounds.hosts` (e.g. `127.0.0.1` for local service tools)
 *   are permitted unless in an always-denied range.
 * - Hostnames resolve via DNS pre-flight; any non-public resolution (loopback, RFC1918/ULA private,
 *   CGNAT, link-local, unspecified) is refused unless explicitly declared (`localhost` for loopback,
 *   or `bounds.allowPrivateNetwork === true` for private/loopback/cgnat).
 */
export async function checkHttpEgressTarget(url, bounds = {}, { lookup = defaultLookup } = {}) {
  const rawHost = String(url?.hostname ?? "").trim().toLowerCase();
  if (!rawHost) {
    return {
      ok: false,
      refused: "private-address-not-allowed",
      why: "mediated fetch refuses a URL with no target hostname",
    };
  }
  if (METADATA_HOSTNAMES.has(rawHost)) {
    return {
      ok: false,
      refused: "private-address-not-allowed",
      why: `mediated fetch refuses '${rawHost}': cloud metadata endpoints are never allowed`,
    };
  }

  const literalClass = classifyIpAddress(rawHost);
  if (literalClass !== null) {
    if (ALWAYS_DENIED_CLASSES.has(literalClass)) {
      return {
        ok: false,
        refused: "private-address-not-allowed",
        why: `mediated fetch refuses '${rawHost}': ${literalClass} addresses are never allowed`,
      };
    }
    return { ok: true, resolved: [{ address: stripBracketsAndZone(rawHost), classification: literalClass }] };
  }

  let records;
  try {
    records = await lookup(rawHost);
  } catch {
    // DNS failure (NXDOMAIN / offline): let fetch() produce its standard fetch-failed refusal.
    return { ok: true, resolved: [] };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: true, resolved: [] };
  }

  const isLocalhostName = rawHost === "localhost";
  const allowPrivateNetwork = bounds?.allowPrivateNetwork === true;
  const resolved = [];

  for (const record of records) {
    const address = typeof record === "string" ? record : record?.address;
    const cls = classifyIpAddress(address);
    if (!cls || ALWAYS_DENIED_CLASSES.has(cls)) {
      return {
        ok: false,
        refused: "private-address-not-allowed",
        why: `mediated fetch refuses '${rawHost}': resolves to disallowed ${cls ?? "unknown"} address '${address}'`,
      };
    }
    if (NON_PUBLIC_CLASSES.has(cls)) {
      const allowedLoopback = isLocalhostName && cls === "loopback";
      const allowedPrivate = allowPrivateNetwork && (cls === "private" || cls === "loopback" || cls === "cgnat");
      if (!allowedLoopback && !allowedPrivate) {
        return {
          ok: false,
          refused: "private-address-not-allowed",
          why: `mediated fetch refuses '${rawHost}': resolves to ${cls} address '${address}' (private/loopback/link-local destinations are blocked for hostname bounds)`,
        };
      }
    }
    resolved.push({ address, classification: cls });
  }

  return { ok: true, resolved };
}
