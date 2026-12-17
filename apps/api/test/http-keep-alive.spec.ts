/**
 * Outgoing connections are kept open between a caller's turns, name lookups
 * are remembered for a minute, and a request on a connection the server had
 * closed is asked once more (17 Dec 2026: a new connection cost 0.45–0.77 s
 * from the production server; Node's fetch closed idle ones after 4 s).
 */
import * as http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { cachedLookup, DNS_CACHE_MS, installHttpKeepAlive, KEEP_ALIVE_MS } from '../src/config/http-keep-alive';
import { isConnectionError, withReconnect } from '../src/voice-local/llm';

jest.setTimeout(20_000);

describe('cachedLookup', () => {
  it('asks the resolver once a minute per host, and answers both single and "all" lookups', () => {
    let asked = 0;
    let clock = 0;
    const resolver: any = (_h: string, _o: any, cb: any) => {
      asked++;
      cb(null, [{ address: '10.0.0.7', family: 4 }]);
    };
    const lookup = cachedLookup(() => clock, resolver);
    const got: any[] = [];
    lookup('api.example.test', {}, (err, address, family) => got.push([err, address, family]));
    lookup('api.example.test', { all: true }, (err, address) => got.push([err, address]));
    expect(asked).toBe(1);
    expect(got[0]).toEqual([null, '10.0.0.7', 4]);
    expect(got[1]).toEqual([null, [{ address: '10.0.0.7', family: 4 }]]);
    clock = DNS_CACHE_MS + 1;
    lookup('api.example.test', {}, () => undefined);
    expect(asked).toBe(2);
  });

  it('never keeps a failed lookup', () => {
    let asked = 0;
    const resolver: any = (_h: string, _o: any, cb: any) => {
      asked++;
      cb(Object.assign(new Error('no'), { code: 'EAI_AGAIN' }));
    };
    const lookup = cachedLookup(() => 0, resolver);
    const errs: any[] = [];
    lookup('down.example.test', {}, (err) => errs.push(err?.code));
    lookup('down.example.test', {}, (err) => errs.push(err?.code));
    expect(errs).toEqual(['EAI_AGAIN', 'EAI_AGAIN']);
    expect(asked).toBe(2);
  });
});

describe('keep-alive', () => {
  it('is on by default and HTTP_KEEPALIVE=off turns it off', () => {
    expect(installHttpKeepAlive({ HTTP_KEEPALIVE: 'off' } as any)).toBe(false);
    expect(KEEP_ALIVE_MS).toBeGreaterThan(4_000);
  });

  it('reuses one connection for requests 5 s apart (past the old 4 s idle limit)', async () => {
    const sockets = new Set<unknown>();
    const server = http.createServer((req, res) => {
      sockets.add(req.socket);
      res.end('ok');
    });
    server.keepAliveTimeout = 60_000; // as a real HTTPS server keeps idle connections; Node's own default is 5 s
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const dispatcher = new Agent({ keepAliveTimeout: KEEP_ALIVE_MS, keepAliveMaxTimeout: KEEP_ALIVE_MS });
    try {
      await (await undiciFetch(url, { dispatcher })).text();
      await new Promise((r) => setTimeout(r, 5_000));
      await (await undiciFetch(url, { dispatcher })).text();
      expect(sockets.size).toBe(1);
    } finally {
      await dispatcher.close();
      await new Promise((r) => server.close(r));
    }
  });
});

describe('keep-alive through the global fetch the line uses', () => {
  /** Answers as OpenAI's front end does: "Connection: keep-alive" and no Keep-Alive timeout hint. */
  // Jest runs each file in its own context, so Node's built-in fetch here does not see a dispatcher set
  // inside the test; undici's fetch does. Node's own fetch was checked outside Jest on Node 20 and 22
  // (two requests 6 s apart: 2 connections without, 1 with installHttpKeepAlive()).
  async function socketsFor(gapMs: number, doFetch: (url: string) => Promise<{ text(): Promise<string> }> = (u) => fetch(u)) {
    let sockets = 0;
    const open: net.Socket[] = [];
    const server = net.createServer((sock) => {
      sockets++;
      open.push(sock);
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString();
        while (buf.includes('\r\n\r\n')) {
          buf = buf.slice(buf.indexOf('\r\n\r\n') + 4);
          sock.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok');
        }
      });
      sock.on('error', () => undefined);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    try {
      await (await doFetch(url)).text();
      await new Promise((r) => setTimeout(r, gapMs));
      await (await doFetch(url)).text();
    } finally {
      for (const sock of open) sock.destroy();
      await new Promise((r) => server.close(() => r(undefined)));
    }
    return sockets;
  }

  it('without it, a turn 5 s later opens a new connection (Node closes idle ones after 4 s)', async () => {
    expect(await socketsFor(5_000)).toBe(2);
  });

  it('after installHttpKeepAlive(), a turn 5 s later reuses the connection', async () => {
    expect(installHttpKeepAlive({} as any)).toBe(true);
    expect(await socketsFor(5_000, (u) => undiciFetch(u))).toBe(1);
  });
});

describe('withReconnect', () => {
  const broken = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });

  it('asks once more on a fresh connection when the kept one was closed', async () => {
    let tries = 0;
    const res = await withReconnect(
      async () => {
        tries++;
        if (tries === 1) throw broken();
        return new Response('ok');
      },
      new AbortController().signal,
      'test-model',
    );
    expect(tries).toBe(2);
    expect(await res.text()).toBe('ok');
  });

  it('asks only once more, and never after the caller hung up or for other errors', async () => {
    let tries = 0;
    await expect(
      withReconnect(async () => {
        tries++;
        throw broken();
      }, new AbortController().signal, 'm'),
    ).rejects.toThrow('fetch failed');
    expect(tries).toBe(2);

    const gone = new AbortController();
    gone.abort();
    tries = 0;
    await expect(withReconnect(async () => { tries++; throw broken(); }, gone.signal, 'm')).rejects.toThrow();
    expect(tries).toBe(1);

    tries = 0;
    await expect(withReconnect(async () => { tries++; throw new Error('bad request'); }, new AbortController().signal, 'm')).rejects.toThrow('bad request');
    expect(tries).toBe(1);
    expect(isConnectionError({ cause: { code: 'ECONNRESET' } })).toBe(true);
    expect(isConnectionError({ name: 'AbortError' })).toBe(false);
  });
});
