/**
 * Keep outgoing HTTPS connections (OpenAI, Spitch, Deepgram's REST calls)
 * open between a caller's turns, and remember name lookups for a minute.
 *
 * Measured from the production server on 17 Dec 2026: a request on an open
 * connection costs one round trip (about 0.1 s to Spitch, 0.13 s to OpenAI,
 * 0.19 s to Deepgram), but a new connection costs a name lookup, a TCP
 * connect and a TLS handshake first: 0.45 to 0.77 s, of which the lookup
 * alone was 0.19 to 0.39 s. Node's fetch closes a connection after 4 s idle,
 * and a caller usually speaks for longer than that between replies, so each
 * reply's request to the model paid that cost again.
 *
 * Connections are kept 30 s (under the 60 s or more most HTTPS servers keep
 * an idle connection), and a request on a connection the server closed is
 * asked once more on a fresh one (llm.ts `withReconnect`).
 * HTTP_KEEPALIVE=off returns to Node's defaults.
 */
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { Agent, setGlobalDispatcher } from 'undici';

export const KEEP_ALIVE_MS = 30_000;
export const DNS_CACHE_MS = 60_000;

type Entry = { at: number; addresses: LookupAddress[] };

/** dns.lookup with a short memory. Only successful answers are kept, and only for DNS_CACHE_MS. */
export function cachedLookup(now: () => number = Date.now, lookup: typeof dnsLookup = dnsLookup) {
  const cache = new Map<string, Entry>();
  return (hostname: string, options: LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void) => {
    const key = `${hostname}|${options?.family ?? 0}`;
    const answer = (addresses: LookupAddress[]) => {
      if (options?.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    };
    const hit = cache.get(key);
    if (hit && now() - hit.at < DNS_CACHE_MS) return answer(hit.addresses);
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err || !addresses?.length) return callback(err ?? Object.assign(new Error(`No address for ${hostname}`), { code: 'ENOTFOUND' }), undefined);
      cache.set(key, { at: now(), addresses });
      answer(addresses);
    });
  };
}

/** Install once at start-up, before anything makes a request. Returns false when turned off. */
export function installHttpKeepAlive(env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(0|off|false|no)$/i.test(env.HTTP_KEEPALIVE?.trim() ?? '')) return false;
  setGlobalDispatcher(
    new Agent({
      keepAliveTimeout: KEEP_ALIVE_MS,
      keepAliveMaxTimeout: KEEP_ALIVE_MS,
      connect: { lookup: cachedLookup() as any },
    }),
  );
  return true;
}
