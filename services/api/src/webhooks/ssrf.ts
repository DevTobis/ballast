/**
 * Subscribers choose the URL we POST to, so the API must not be usable to reach its own network.
 * A URL is accepted only if it is https (http only outside production), carries no credentials,
 * and every address its host resolves to is publicly routable. In production the port must also
 * be one of a short allowlist (443 unless `WEBHOOK_ALLOWED_PORTS` says otherwise), so a URL cannot
 * be pointed at a database or cache port on a public host. This is checked when a subscription is
 * created and again right before each delivery, because DNS can change in between.
 */
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export class UnsafeWebhookUrlError extends Error {}

export type ResolveAll = (hostname: string) => Promise<string[]>;

const defaultResolve: ResolveAll = async (hostname) =>
  (await lookup(hostname, { all: true })).map((r) => r.address);

/**
 * Every IPv4 block that is not globally routable unicast: the IANA IPv4 Special-Purpose Address
 * Registry (RFC 6890 and later), plus multicast and the reserved class E space. The three
 * `Globally Reachable` entries in 192.0.0.0/8 (AS112 and AMT anycast) are listed too: they are
 * infrastructure, never a subscriber's server.
 */
const IPV4_BLOCKED: ReadonlyArray<readonly [network: string, prefix: number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private use
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. cloud metadata 169.254.169.254
  ["172.16.0.0", 12], // private use
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.31.196.0", 24], // AS112-v4
  ["192.52.193.0", 24], // AMT
  ["192.88.99.0", 24], // 6to4 relay anycast (deprecated)
  ["192.168.0.0", 16], // private use
  ["192.175.48.0", 24], // direct delegation AS112
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, incl. the 255.255.255.255 broadcast
];

const ipv4Blocklist = new BlockList();
for (const [network, prefix] of IPV4_BLOCKED) ipv4Blocklist.addSubnet(network, prefix, "ipv4");

function ipv4Private(ip: string): boolean {
  return ipv4Blocklist.check(ip, "ipv4");
}

/** The eight 16-bit groups of a valid IPv6 address, with `::` and a dotted IPv4 tail expanded. */
function ipv6Groups(ip: string): number[] {
  let text = ip.toLowerCase().replace(/%.*$/, "");
  const dotted = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [, head, a, b, c, d] = dotted;
    text = `${head}${((Number(a) << 8) | Number(b)).toString(16)}:${((Number(c) << 8) | Number(d)).toString(16)}`;
  }
  const [before, after] = text.split("::");
  const front = before ? before.split(":") : [];
  const back = after ? after.split(":") : [];
  const fill = text.includes("::") ? Array<string>(8 - front.length - back.length).fill("0") : [];
  return [...front, ...fill, ...back].map((group) => parseInt(group, 16));
}

export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return ipv4Private(ip);
  if (kind === 6) {
    const lower = ip.toLowerCase();
    // `new URL` writes `[::ffff:127.0.0.1]` as `[::ffff:7f00:1]`, so look at the groups rather than
    // the dotted text: an IPv4-mapped address is as private as the IPv4 address inside it.
    const groups = ipv6Groups(ip);
    if (groups.slice(0, 5).every((group) => group === 0)) {
      if (groups[5] === 0xffff) {
        const [high, low] = [groups[6], groups[7]];
        return ipv4Private(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
      }
      // ::/96: the unspecified address, loopback and the deprecated IPv4-compatible form.
      if (groups[5] === 0) return true;
    }
    return (
      /^f[cd]/.test(lower) || // unique local fc00::/7
      /^fe[89ab]/.test(lower) || // link-local fe80::/10
      lower.startsWith("ff") // multicast
    );
  }
  return true; // not an IP at all: refuse
}

/**
 * The ports a webhook URL may use, from `WEBHOOK_ALLOWED_PORTS` (comma-separated, for example
 * `443,8443`). Unset or empty means 443 only in production and no restriction elsewhere, so local
 * receivers on any port keep working. A value that is not a list of ports throws, so a typo stops the
 * API at start instead of silently leaving the check off.
 */
export function webhookAllowedPorts(env: NodeJS.ProcessEnv = process.env): number[] | undefined {
  const raw = env.WEBHOOK_ALLOWED_PORTS?.trim();
  if (!raw) return env.NODE_ENV === "production" ? [443] : undefined;
  return raw.split(",").map((part) => {
    const text = part.trim();
    const port = Number(text);
    if (!/^\d+$/.test(text) || port < 1 || port > 65535) {
      throw new Error(`WEBHOOK_ALLOWED_PORTS must be a comma-separated list of ports (got "${raw}")`);
    }
    return port;
  });
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa"];

export async function assertSafeWebhookUrl(
  raw: string,
  {
    allowHttp = false,
    allowedPorts,
    resolve = defaultResolve,
  }: { allowHttp?: boolean; allowedPorts?: readonly number[]; resolve?: ResolveAll } = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeWebhookUrlError("not a valid URL");
  }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new UnsafeWebhookUrlError("webhook URL must use https");
  }
  if (url.username || url.password) throw new UnsafeWebhookUrlError("webhook URL must not contain credentials");
  if (allowedPorts) {
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    if (!allowedPorts.includes(port)) {
      throw new UnsafeWebhookUrlError(`webhook URL port ${port} is not allowed (allowed: ${allowedPorts.join(", ")})`);
    }
  }

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new UnsafeWebhookUrlError("webhook URL points at a local hostname");
  }

  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => []);
  if (addresses.length === 0) throw new UnsafeWebhookUrlError("webhook host does not resolve");
  if (addresses.some(isPrivateAddress)) {
    throw new UnsafeWebhookUrlError("webhook URL resolves to a private or reserved address");
  }
  return url;
}
