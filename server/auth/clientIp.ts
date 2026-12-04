import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';

export interface ProxyOptions {
  /** Trust forwarding headers from a reverse proxy. */
  trustProxy: boolean;
  /** How many proxies in front of Almanac add to X-Forwarded-For (1 for Caddy or nginx; 2 for Cloudflare in front of one). */
  proxyHops?: number;
  /** A header the outermost proxy sets to the visitor's address, e.g. cf-connecting-ip. Only safe when nobody can reach Almanac without going through that proxy. */
  clientIpHeader?: string | null;
}

/**
 * The visitor's address. Proxies add the address they saw to the end of
 * X-Forwarded-For, and a visitor can put anything at the start, so it's read
 * from the end: the entry added by the outermost of `proxyHops` trusted proxies.
 */
export function forwardedFor(header: string | undefined | null, hops = 1): string | null {
  const parts = (header ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  return parts[Math.max(0, parts.length - Math.max(1, hops))] ?? null;
}

export function clientIp(c: Context, options: ProxyOptions): string | null {
  if (options.trustProxy) {
    if (options.clientIpHeader) {
      const value = c.req.header(options.clientIpHeader)?.trim();
      if (value) return value;
    }
    const forwarded = forwardedFor(c.req.header('x-forwarded-for'), options.proxyHops ?? 1);
    if (forwarded) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null; // not running under the Node server (tests)
  }
}

/**
 * What rate limits count against: the address, or for IPv6 its /64, since
 * one home or server is normally given a whole /64 and could otherwise use a
 * fresh address for every try.
 */
export function limitKey(ip: string | null | undefined): string {
  if (!ip) return 'unknown';
  const v4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4) return v4[1]!;
  if (!ip.includes(':')) return ip;
  const [head = '', tail = ''] = ip.toLowerCase().split('%')[0]!.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
