/** Extracts the rightmost trusted X-Forwarded-For IP when behind one proxy hop, or falls back to socket remoteAddress. */
export function forwardedClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustProxy: boolean,
): string {
  if (trustProxy && forwardedFor !== undefined) {
    const raw = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor;
    const hops = raw.split(',').map(part => part.trim()).filter(Boolean);
    const client = hops.at(-1);
    if (client) return client;
  }
  return remoteAddress || 'unknown';
}

/** Normalizes IPv4-mapped addresses and groups IPv6 clients by /64 prefix. */
export function rateLimitKey(raw: string): string {
  const ip = (raw.startsWith('::ffff:') ? raw.slice(7) : raw).split('%')[0];
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  return full.slice(0, 4).map(part => part.padStart(4, '0')).join(':');
}

/** Fixed-window per-key limiter with O(1) LRU/expired bucket eviction so full tables never lock out new clients. */
export function allowRequests(limit: number, windowMs: number, maxBuckets = 2048) {
  const buckets = new Map<string, { until: number; hits: number }>();
  return (key: string, now = Date.now()): boolean => {
    let bucket = buckets.get(key);
    if (!bucket || bucket.until <= now) {
      if (bucket) buckets.delete(key);
      if (buckets.size >= maxBuckets) {
        for (const [candidate, entry] of buckets) {
          if (entry.until <= now || buckets.size >= maxBuckets) buckets.delete(candidate);
          if (buckets.size < maxBuckets && entry.until > now) break;
        }
      }
      bucket = { until: now + windowMs, hits: 0 };
      buckets.set(key, bucket);
    } else if (buckets.size >= maxBuckets) {
      buckets.delete(key);
      buckets.set(key, bucket);
    }
    return ++bucket.hits <= limit;
  };
}

