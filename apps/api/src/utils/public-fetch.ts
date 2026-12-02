/**
 * Fetch a user-supplied URL without turning the API into a proxy into our own network.
 *
 * Why this exists (security audit, 2026-10-28): `/admin/link-preview` and `/hr/preview`
 * fetched ANY URL a signed-in caller named, followed redirects, and read the body with no
 * size cap after the timeout had already been cleared. That allowed:
 *   - SSRF: `http://127.0.0.1:4000/…`, other local ports, the 169.254.169.254 metadata
 *     address, or a public URL that redirects to any of them;
 *   - memory exhaustion: a server that sends headers then streams forever grew the API
 *     process until pm2 or the kernel killed it, taking every portal down.
 *
 * Rules enforced here, on the first URL AND every redirect hop:
 *   - http or https only, default ports only (80 / 443);
 *   - the host must resolve, and EVERY address it resolves to must be public
 *     (loopback, private, link-local, CGNAT, multicast, reserved and IPv6 ULA refused);
 *   - at most `maxRedirects` hops, followed manually;
 *   - the whole exchange, body included, is bounded by `timeoutMs`, and reading stops at
 *     `maxBytes`.
 *
 * Known limit: the address is checked by our own lookup and fetch resolves again, so a
 * DNS answer that changes between the two (rebinding) is not caught. Closing that needs a
 * custom connect-time lookup; the checks here stop the direct and redirect forms.
 */
import { lookup } from "node:dns/promises";
import net from "node:net";

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function inV4(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/**
 * The eight 16-bit groups of an IPv6 address, or null when it does not parse.
 * Accepts every spelling: `::` compression, a dotted IPv4 tail (`::ffff:1.2.3.4`) and a
 * zone id (`fe80::1%eth0`). The URL parser rewrites `[::ffff:127.0.0.1]` as
 * `[::ffff:7f00:1]`, so a check that only knew the dotted form was bypassed (review,
 * 2026-12-02): every form is turned into numbers first.
 */
function ipv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (s.includes(".")) {
    const at = s.lastIndexOf(":");
    const v4 = s.slice(at + 1);
    if (at < 0 || net.isIP(v4) !== 4) return null;
    const n = ipv4ToInt(v4);
    s = `${s.slice(0, at + 1)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const parts = [...head, ...new Array<string>(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  const groups = parts.map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN));
  return groups.length === 8 && groups.every(Number.isFinite) ? groups : null;
}

function v4From(hi: number, lo: number): string {
  return `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;
}

function isPublicV6(g: number[]): boolean {
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // Forms that carry an IPv4 address are judged by that address.
  if (zeros(0, 5) && g[5] === 0xffff) return isPublicAddress(v4From(g[6], g[7])); // ::ffff:0:0/96 mapped
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return isPublicAddress(v4From(g[6], g[7])); // ::ffff:0:0:0/96 translated
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return isPublicAddress(v4From(g[6], g[7])); // 64:ff9b::/96 NAT64
  if (g[0] === 0x2002) return isPublicAddress(v4From(g[1], g[2])); // 2002::/16 6to4
  // Only global unicast (2000::/3) can be public: this refuses ::/96 (unspecified,
  // loopback, IPv4-compatible), the local NAT64 range, 100::/64, fc00::/7, fe80::/10,
  // fec0::/10 and ff00::/8 in one step.
  if ((g[0] & 0xe000) !== 0x2000) return false;
  if (g[0] === 0x2001 && g[1] === 0) return false; // 2001::/32 Teredo (the IPv4 inside is obfuscated)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // 2001:db8::/32 documentation
  if (g[0] === 0x2001 && ((g[1] & 0xfff0) === 0x10 || (g[1] & 0xfff0) === 0x20)) return false; // ORCHID
  if (g[0] === 0x2001 && g[1] === 2 && g[2] === 0) return false; // 2001:2::/48 benchmarking
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return false; // 3fff::/20 documentation
  return true;
}

/** True only for an address that is safe to connect to from the server. */
export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return !BLOCKED_V4.some(([base, bits]) => inV4(ip, base, bits));
  if (family === 6) {
    const groups = ipv6Groups(ip);
    return groups !== null && isPublicV6(groups);
  }
  return false;
}

/** Parse and check a URL; throws BlockedUrlError when it may not be fetched. */
export async function assertPublicHttpUrl(raw: string | URL): Promise<URL> {
  let url: URL;
  try {
    url = typeof raw === "string" ? new URL(raw) : raw;
  } catch {
    throw new BlockedUrlError("Not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedUrlError("Only http(s) URLs");
  if (url.port && url.port !== "80" && url.port !== "443") throw new BlockedUrlError("Only default ports");
  if (url.username || url.password) throw new BlockedUrlError("Credentials in URL");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new BlockedUrlError("Missing host");
  let addresses: string[];
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
    } catch {
      throw new BlockedUrlError("Host does not resolve");
    }
  }
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    throw new BlockedUrlError("Host is not a public address");
  }
  return url;
}

export type PublicFetchOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  /** false = a redirect is returned (with its `location`) instead of followed, so the caller can
   *  judge each hop itself (the Outreach site scan checks robots.txt for every hop). */
  followRedirects?: boolean;
};

/**
 * GET a public URL and return at most `maxBytes` of its body as text.
 * Throws BlockedUrlError for a refused URL or redirect; other errors propagate.
 */
export async function fetchPublicText(raw: string, opts: PublicFetchOptions = {}): Promise<{ url: string; status: number; text: string; location?: string }> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const maxBytes = opts.maxBytes ?? 50_000;
  const maxRedirects = opts.maxRedirects ?? 3;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let url = await assertPublicHttpUrl(raw);
    for (let hop = 0; ; hop++) {
      const res = await fetch(url, { signal: controller.signal, redirect: "manual", headers: opts.headers });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        await res.body?.cancel().catch(() => undefined);
        if (opts.followRedirects === false) return { url: url.toString(), status: res.status, text: "", location: res.headers.get("location")! };
        if (hop >= maxRedirects) throw new BlockedUrlError("Too many redirects");
        url = await assertPublicHttpUrl(new URL(res.headers.get("location")!, url));
        continue;
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (res.body) {
        const reader = res.body.getReader();
        while (size < maxBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          size += value.byteLength;
        }
        await reader.cancel().catch(() => undefined);
      }
      const buf = Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, maxBytes);
      return { url: url.toString(), status: res.status, text: buf.toString("utf8") };
    }
  } finally {
    clearTimeout(timer);
  }
}
